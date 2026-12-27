import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rawRoom = String(req.query.roomId || 'lobby').trim().slice(0, 32);
  const roomId = rawRoom.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '') || 'lobby';
  const key = `chat:room:${roomId}`;

  try {
    const messages = await redis.lrange(key, -100, -1);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(messages || []);
  } catch (error) {
    console.error('Fetch messages error:', error);
    return res.status(500).json({
      error: 'Failed to load messages',
      detail: String(error?.message || error).slice(0, 200)
    });
  }
}
