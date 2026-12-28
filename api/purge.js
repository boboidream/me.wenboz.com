import { Redis } from '@upstash/redis';
import { createHttpClient } from '@ably/pubsub-server';
import { deleteR2Prefix } from '../lib/r2.js';

const redis = Redis.fromEnv();
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;

// 注销本空间：清空 Redis 中的全部空间记录、头像、占位/限流键，以及 R2 中该空间前缀下的所有对象
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId } = req.body || {};
  const room = String(roomId ?? '').trim();
  if (!room || room.length > 20 || !ROOM_NAME_RE.test(room)) {
    return res.status(400).json({ error: 'INVALID_ROOM', message: '空间标识无效' });
  }

  try {
    const keys = new Set([
      `chat:room:${room}`,
      `chat:room:${room}:meta`,
      `chat:room:${room}:avatars`
    ]);
    try {
      const found = await redis.keys(`chat:room:${room}:*`);
      if (Array.isArray(found)) {
        found.forEach((key) => {
          if (typeof key === 'string' && key.startsWith(`chat:room:${room}:`)) keys.add(key);
        });
      }
    } catch (error) {
      console.warn('Purge list extra keys failed:', error?.message || error);
    }

    if (keys.size) {
      await redis.del(...Array.from(keys));
    }

    let deletedObjects = 0;
    try {
      deletedObjects = await deleteR2Prefix(`chat/${room}/`);
    } catch (error) {
      console.warn('Purge R2 objects failed:', error?.message || error);
    }

    // 通知仍在线的其他设备退出空间并清理本地缓存
    try {
      const channel = ably.channels.get(`room-${room}`);
      await channel.publish('room-purged', { roomId: room, timestamp: Date.now() });
    } catch (error) {
      console.warn('Purge broadcast failed:', error?.message || error);
    }

    return res.status(200).json({
      ok: true,
      roomId: room,
      clearedKeys: keys.size,
      deletedObjects
    });
  } catch (error) {
    console.error('Purge room error:', error);
    return res.status(500).json({ error: 'PURGE_FAILED', message: '注销空间失败，请稍后重试' });
  }
}
