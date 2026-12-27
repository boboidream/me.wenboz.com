import { createHttpClient } from '@ably/pubsub-server';

// 仅负责把「上传中占位 / 发送失败」实时广播给房间内其他客户端，不落库；
// 正式消息仍由 /api/send 写入 Redis 并用同一个 id 广播 new-message。
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = req.body || {};
  const {
    roomId,
    action,
    id: rawId,
    kind,
    count,
    name,
    size,
    sender,
    deviceId,
    avatarColor,
    avatar,
    label
  } = body;

  const cleanRoom = String(roomId ?? '').trim();
  if (!cleanRoom || cleanRoom.length > 20 || !ROOM_NAME_RE.test(cleanRoom)) {
    return res.status(400).json({ error: 'INVALID_ROOM' });
  }
  const id = String(rawId || '').trim();
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: 'INVALID_ID' });
  }

  try {
    const channel = ably.channels.get(`room-${cleanRoom}`);

    if (action === 'fail') {
      const cleanLabel = String(label || '发送失败').trim().slice(0, 40) || '发送失败';
      await channel.publish('pending-failed', { id, label: cleanLabel });
      return res.status(200).json({ ok: true });
    }

    const cleanKind = kind === 'file' ? 'file' : 'image';
    const cleanSender = String(sender || '').trim().slice(0, 40);
    if (!cleanSender) {
      return res.status(400).json({ error: 'INVALID_SENDER' });
    }
    const cleanAvatar = String(avatar || '').toLowerCase();
    const data = {
      id,
      pending: true,
      kind: cleanKind,
      count: Math.max(1, Math.min(9, Math.round(Number(count) || 1))),
      name: String(name || '').slice(0, 120),
      size: Math.max(0, Math.round(Number(size) || 0)),
      sender: cleanSender,
      deviceId: String(deviceId || '').slice(0, 64),
      avatarColor: String(avatarColor || '#07C160').slice(0, 20),
      avatar: /^[a-z]{2,12}$/.test(cleanAvatar) ? cleanAvatar : '',
      timestamp: Date.now()
    };
    await channel.publish('pending-message', data);
    return res.status(200).json({ ok: true, id });
  } catch (error) {
    console.error('Pending publish error:', error);
    return res.status(500).json({ error: 'PUBLISH_FAILED' });
  }
}
