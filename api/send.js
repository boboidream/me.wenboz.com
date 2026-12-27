import { Redis } from '@upstash/redis';
import Ably from 'ably';

const redis = Redis.fromEnv();
const ably = new Ably.Rest(process.env.ABLY_API_KEY);
const SEVEN_DAYS = 7 * 24 * 60 * 60;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, sender, text, avatarColor } = req.body || {};

  if (!roomId || !sender || !text || !String(text).trim()) {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  const rawRoom = String(roomId).trim().slice(0, 32);
  const cleanRoom = rawRoom.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '') || 'lobby';

  const message = {
    id: crypto.randomUUID(),
    sender: String(sender).trim().slice(0, 20),
    text: String(text).trim().slice(0, 1000),
    avatarColor: String(avatarColor || '#07C160').slice(0, 20),
    timestamp: Date.now(),
  };

  const key = `chat:room:${cleanRoom}`;

  try {
    await redis.rpush(key, JSON.stringify(message));
    await redis.expire(key, SEVEN_DAYS);

    const channel = ably.channels.get(`room-${cleanRoom}`);
    await channel.publish('new-message', message);

    return res.status(200).json({ success: true, message });
  } catch (error) {
    console.error('Send message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }
}
