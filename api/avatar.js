import { Redis } from '@upstash/redis';
import { createHttpClient } from '@ably/pubsub-server';

const redis = Redis.fromEnv();
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const SEVEN_DAYS = 7 * 24 * 60 * 60;
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_\-]{1,80}$/;
const DATA_URL_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_AVATAR_CHARS = 420 * 1024; // 压缩后的 256×256 头像通常 10~40KB，这里留足富余
const MAX_AVATAR_BYTES = 240 * 1024;
const MAX_NAME_CHARS = 20;

const roomKey = (room) => `chat:room:${room}`;
const metaKey = (room) => `chat:room:${room}:meta`;
const avatarKey = (room) => `chat:room:${room}:avatars`;
const nameKey = (room) => `chat:room:${room}:names`;

function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const chars = Array.from(clean);
  if (!chars.length || chars.length > MAX_NAME_CHARS) return '';
  return chars.join('');
}

function parseRoom(raw) {
  const room = String(raw ?? '').trim();
  if (!room || room.length > 20 || !ROOM_NAME_RE.test(room)) return '';
  return room;
}

// 头像存储期限与空间一致（7 天）；空间仍在活动（进入、展示、发消息）时滚动续期
async function renewRoomKeys(room) {
  await Promise.allSettled([
    redis.expire(roomKey(room), SEVEN_DAYS),
    redis.expire(metaKey(room), SEVEN_DAYS),
    redis.expire(avatarKey(room), SEVEN_DAYS),
    redis.expire(nameKey(room), SEVEN_DAYS)
  ]);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET') {
    const room = parseRoom(req.query.roomId);
    if (!room) {
      return res.status(400).json({ error: 'INVALID_ROOM', message: '空间标识无效' });
    }
    try {
      const [raw, rawNames] = await Promise.all([
        redis.hgetall(avatarKey(room)),
        redis.hgetall(nameKey(room))
      ]);
      const avatars = {};
      if (raw && typeof raw === 'object') {
        for (const [deviceId, value] of Object.entries(raw)) {
          if (!DEVICE_ID_RE.test(deviceId)) continue;
          if (typeof value !== 'string' || value.length > MAX_AVATAR_CHARS || !DATA_URL_RE.test(value)) continue;
          avatars[deviceId] = value;
        }
      }
      const names = {};
      if (rawNames && typeof rawNames === 'object') {
        for (const [deviceId, value] of Object.entries(rawNames)) {
          if (!DEVICE_ID_RE.test(deviceId)) continue;
          const name = sanitizeName(value);
          if (name) names[deviceId] = name;
        }
      }
      await renewRoomKeys(room);
      return res.status(200).json({ ok: true, avatars, names });
    } catch (error) {
      console.error('Avatar load error:', error);
      return res.status(500).json({ error: 'AVATAR_LOAD_FAILED', message: '头像加载失败，请稍后重试' });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, deviceId: rawDeviceId, dataUrl, action, name: rawName } = req.body || {};
  const room = parseRoom(roomId);
  if (!room) {
    return res.status(400).json({ error: 'INVALID_ROOM', message: '空间标识无效' });
  }
  const deviceId = String(rawDeviceId ?? '').trim();
  if (!DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ error: 'INVALID_DEVICE', message: '设备标识无效' });
  }

  const removing = action === 'remove';
  const renaming = action === 'rename';
  const clearingName = action === 'clear-name';

  let cleanName = '';
  if (renaming) {
    cleanName = sanitizeName(rawName);
    if (!cleanName) {
      return res.status(400).json({ error: 'INVALID_NAME', message: '昵称需为 1-20 个字' });
    }
  } else if (!clearingName && !removing) {
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_AVATAR_CHARS || !DATA_URL_RE.test(dataUrl)) {
      return res.status(400).json({ error: 'INVALID_AVATAR', message: '头像图片格式无效，请重新选择' });
    }
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const bytes = Math.floor((base64.length * 3) / 4);
    if (bytes > MAX_AVATAR_BYTES) {
      return res.status(413).json({ error: 'AVATAR_TOO_LARGE', message: '头像文件过大，请重新裁剪' });
    }
  }

  try {
    if (renaming || clearingName) {
      const key = nameKey(room);
      if (renaming) await redis.hset(key, { [deviceId]: cleanName });
      else await redis.hdel(key, deviceId);
      await redis.expire(key, SEVEN_DAYS);
    } else {
      const key = avatarKey(room);
      if (removing) await redis.hdel(key, deviceId);
      else await redis.hset(key, { [deviceId]: dataUrl });
      await redis.expire(key, SEVEN_DAYS);
    }
    await renewRoomKeys(room);

    // 仅广播变更信号（不携带大体积图片），其他客户端收到后重新拉取头像与昵称映射
    try {
      const channel = ably.channels.get(`room-${room}`);
      await channel.publish('avatar-updated', {
        deviceId,
        removed: removing,
        renamed: renaming || clearingName,
        timestamp: Date.now()
      });
    } catch (error) {
      console.warn('Avatar broadcast failed:', error?.message || error);
    }

    if (renaming) return res.status(200).json({ ok: true, deviceId, name: cleanName, renamed: true });
    if (clearingName) return res.status(200).json({ ok: true, deviceId, renamed: true });
    return res.status(200).json({ ok: true, deviceId, removed: removing });
  } catch (error) {
    console.error('Avatar save error:', error);
    return res.status(500).json({ error: 'AVATAR_SAVE_FAILED', message: '头像保存失败，请稍后重试' });
  }
}
