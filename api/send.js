import { Redis } from '@upstash/redis';
import { createHttpClient } from '@ably/pubsub-server';

const redis = Redis.fromEnv();
// MAU 计费账号下，服务端必须使用 @ably/pubsub-server（声明为 server 端，不计入 MAU）
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const SEVEN_DAYS = 7 * 24 * 60 * 60;
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, sender, text, avatarColor, avatar, deviceId } = req.body || {};

  if (!roomId || !sender || !text || !String(text).trim()) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  const cleanRoom = String(roomId).trim();
  if (!cleanRoom || cleanRoom.length > 20 || !ROOM_NAME_RE.test(cleanRoom)) {
    return res.status(400).json({
      error: 'INVALID_ROOM',
      message: '昵称仅支持中英文、数字、下划线和短横线（1-20 个字符）'
    });
  }

  const cleanAvatar = String(avatar || '').toLowerCase();

  const message = {
    id: crypto.randomUUID(),
    // 昵称后可能带设备后缀（如“bobo的 Chrome浏览器”），预留更长长度
    sender: String(sender).trim().slice(0, 40),
    deviceId: String(deviceId || '').slice(0, 64),
    text: String(text).trim().slice(0, 1000),
    avatarColor: String(avatarColor || '#07C160').slice(0, 20),
    avatar: /^[a-z]{2,12}$/.test(cleanAvatar) ? cleanAvatar : '',
    timestamp: Date.now(),
  };

  const key = `chat:room:${cleanRoom}`;
  const metaKey = `chat:room:${cleanRoom}:meta`;

  try {
    await redis.rpush(key, JSON.stringify(message));
    await redis.expire(key, SEVEN_DAYS);
    // 房间仍在使用时，同步续期房间元数据（密码信息），避免消息还在房间却过期
    await redis.expire(metaKey, SEVEN_DAYS);

    const channel = ably.channels.get(`room-${cleanRoom}`);
    await channel.publish('new-message', message);

    return res.status(200).json({ success: true, message });
  } catch (error) {
    console.error('Send message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }
}
