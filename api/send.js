import { Redis } from '@upstash/redis';
import { createHttpClient } from '@ably/pubsub-server';
import {
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_P2P_FILE_BYTES,
  isValidObjectKey,
  sanitizeFileName,
  normalizeMime,
  buildReadUrl
} from '../lib/r2.js';

const redis = Redis.fromEnv();
// MAU 计费账号下，服务端必须使用 @ably/pubsub-server（声明为 server 端，不计入 MAU）
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const SEVEN_DAYS = 7 * 24 * 60 * 60;
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 仅信任对象 key，由服务端重新生成读取地址（公开域名直链或 7 天签名 GET）；
// mode === 'p2p' 的附件不落 R2，只保存传输元数据（p2pId 用于双方浏览器 P2P 传输与断点续传）
async function sanitizeAttachments(rawList, room) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const seen = new Set();
  const seenP2P = new Set();
  for (const raw of rawList.slice(0, MAX_ATTACHMENTS)) {
    const kind = raw?.kind === 'image' ? 'image' : raw?.kind === 'file' ? 'file' : '';
    if (!kind) continue;

    if (raw?.mode === 'p2p') {
      const p2pId = String(raw?.p2pId || '').trim();
      if (!UUID_RE.test(p2pId) || seenP2P.has(p2pId)) continue;
      const name = sanitizeFileName(raw.name);
      const mime = normalizeMime(raw.mime, kind, name);
      if (kind === 'image' && !mime) continue;
      const size = Number(raw.size);
      if (!Number.isFinite(size) || size <= 0) continue;
      if (size > MAX_P2P_FILE_BYTES) continue;
      if (kind === 'image' && size > MAX_IMAGE_BYTES) continue;
      seenP2P.add(p2pId);
      const lan = raw?.lan === true;
      const lanNetRaw = typeof raw?.lanNet === 'string' ? raw.lanNet.trim().toLowerCase() : '';
      const lanNet = /^[0-9a-f]{16}$/.test(lanNetRaw) ? lanNetRaw : '';
      out.push({
        kind,
        mode: 'p2p',
        p2pId,
        name,
        size: Math.round(size),
        mime: mime || 'application/octet-stream',
        ...(lan ? { lan: true } : {}),
        ...(lan && lanNet ? { lanNet } : {})
      });
      continue;
    }

    const key = String(raw?.key || '');
    if (seen.has(key) || !isValidObjectKey(room, key)) continue;
    const name = sanitizeFileName(raw.name);
    const mime = normalizeMime(raw.mime, kind, name);
    if (kind === 'image' && !mime) continue;
    let size = Number(raw.size);
    if (!Number.isFinite(size) || size < 0) size = 0;
    const url = await buildReadUrl(key, { name, kind });
    // 原图下载地址：签名带 attachment 头，浏览器直接存成文件而不是打开预览
    const downloadUrl = await buildReadUrl(key, { name, kind, download: true });
    const attachment = {
      kind,
      key,
      name,
      size: Math.round(size),
      mime: mime || 'application/octet-stream',
      url,
      downloadUrl
    };
    if (kind === 'image') {
      const thumbKey = String(raw.thumbKey || '');
      if (thumbKey && thumbKey !== key && isValidObjectKey(room, thumbKey)) {
        attachment.thumbKey = thumbKey;
        attachment.thumbUrl = await buildReadUrl(thumbKey, { kind: 'image' });
      }
    }
    seen.add(key);
    out.push(attachment);
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const {
    roomId,
    sender,
    text,
    avatarColor,
    avatar,
    deviceId,
    attachments: rawAttachments,
    pendingId
  } = req.body || {};

  if (!roomId || !sender) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  const cleanRoom = String(roomId).trim();
  if (!cleanRoom || cleanRoom.length > 20 || !ROOM_NAME_RE.test(cleanRoom)) {
    return res.status(400).json({
      error: 'INVALID_ROOM',
      message: '昵称仅支持中英文、数字、下划线和短横线（1-20 个字符）'
    });
  }

  let attachments = [];
  try {
    attachments = await sanitizeAttachments(rawAttachments, cleanRoom);
  } catch (error) {
    console.error('Attachment build error:', error);
    if (String(error?.message || '') === 'R2_NOT_CONFIGURED') {
      return res.status(503).json({ error: 'R2_NOT_CONFIGURED', message: '图片存储服务尚未配置' });
    }
    return res.status(500).json({ error: 'ATTACHMENT_FAILED', message: '附件处理失败，请稍后重试' });
  }

  const cleanText = String(text ?? '').trim().slice(0, 1000);
  if (!cleanText && attachments.length === 0) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  const cleanAvatar = String(avatar || '').toLowerCase();

  // 与占位消息共用同一个 id：接收端收到正式消息时原地替换占位，不改变信息流顺序
  const PENDING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const requestedId = String(pendingId || '').trim();
  const message = {
    id: PENDING_ID_RE.test(requestedId) ? requestedId : crypto.randomUUID(),
    // 昵称后可能带设备后缀（如“bobo的 Chrome浏览器”），预留更长长度
    sender: String(sender).trim().slice(0, 40),
    deviceId: String(deviceId || '').slice(0, 64),
    text: cleanText,
    ...(attachments.length ? { attachments } : {}),
    avatarColor: String(avatarColor || '#07C160').slice(0, 20),
    avatar: /^[a-z]{2,12}$/.test(cleanAvatar) ? cleanAvatar : '',
    timestamp: Date.now(),
  };

  const key = `chat:room:${cleanRoom}`;
  const metaKey = `chat:room:${cleanRoom}:meta`;

  try {
    await redis.rpush(key, JSON.stringify(message));
    await redis.expire(key, SEVEN_DAYS);
    // 房间仍在使用时，同步续期房间元数据（密码信息）与自定义头像，避免消息还在房间却过期
    await redis.expire(metaKey, SEVEN_DAYS);
    await redis.expire(`chat:room:${cleanRoom}:avatars`, SEVEN_DAYS);
    await redis.expire(`chat:room:${cleanRoom}:names`, SEVEN_DAYS);

    const channel = ably.channels.get(`room-${cleanRoom}`);
    await channel.publish('new-message', message);

    return res.status(200).json({ success: true, message });
  } catch (error) {
    console.error('Send message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }
}
