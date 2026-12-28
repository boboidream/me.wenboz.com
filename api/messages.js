import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();
const SEVEN_DAYS = 7 * 24 * 60 * 60;

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rawRoom = String(req.query.roomId || 'lobby').trim().slice(0, 32);
  const roomId = rawRoom.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '') || 'lobby';
  const key = `chat:room:${roomId}`;

  try {
    const messages = await redis.lrange(key, -200, -1);
    res.setHeader('Cache-Control', 'no-store');
    // 空间仍被查看/展示时，滚动续期头像与空间元数据
    await Promise.allSettled([
      redis.expire(`chat:room:${roomId}:meta`, SEVEN_DAYS),
      redis.expire(`chat:room:${roomId}:avatars`, SEVEN_DAYS),
      redis.expire(`chat:room:${roomId}:names`, SEVEN_DAYS)
    ]);
    // 房间一直活跃时整个 key 的 TTL 会被续期，这里再按消息时间戳过滤掉超过 7 天的历史
    const cutoff = Date.now() - SEVEN_DAYS * 1000;
    const fresh = Array.isArray(messages)
      ? messages.filter((m) => !m?.timestamp || m.timestamp >= cutoff)
      : [];
    return res.status(200).json(fresh);
  } catch (error) {
    console.error('Fetch messages error:', error);
    return res.status(500).json({
      error: 'Failed to load messages',
      detail: String(error?.message || error).slice(0, 200)
    });
  }
}
