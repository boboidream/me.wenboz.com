import { createHttpClient } from '@ably/pubsub-server';

// WebRTC 信令中转：浏览器端只订阅，由服务端把 offer/answer/ice/want 广播给房间内指定设备
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_\-]{1,80}$/;
const ALLOWED_TYPES = new Set(['offer', 'answer', 'ice', 'want']);
const MAX_DATA_CHARS = 120000; // SDP / ICE 数据体积上限，避免被滥用

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, from, to, type, data } = req.body || {};
  const cleanRoom = String(roomId ?? '').trim();
  if (!cleanRoom || cleanRoom.length > 20 || !ROOM_NAME_RE.test(cleanRoom)) {
    return res.status(400).json({ error: 'INVALID_ROOM' });
  }
  const fromId = String(from ?? '').trim();
  const toId = String(to ?? '').trim();
  if (!DEVICE_ID_RE.test(fromId) || !DEVICE_ID_RE.test(toId) || fromId === toId) {
    return res.status(400).json({ error: 'INVALID_PEER' });
  }
  if (!ALLOWED_TYPES.has(type)) {
    return res.status(400).json({ error: 'INVALID_TYPE' });
  }
  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: 'INVALID_DATA' });
  }

  let serialized;
  try {
    serialized = JSON.stringify(data);
  } catch (_) {
    return res.status(400).json({ error: 'INVALID_DATA' });
  }
  if (typeof serialized !== 'string' || serialized.length > MAX_DATA_CHARS) {
    return res.status(413).json({ error: 'DATA_TOO_LARGE' });
  }

  try {
    const channel = ably.channels.get(`room-${cleanRoom}`);
    await channel.publish('rtc-signal', {
      to: toId,
      from: fromId,
      type,
      data,
      timestamp: Date.now()
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Signal publish error:', error);
    return res.status(500).json({ error: 'SIGNAL_FAILED' });
  }
}
