import { Redis } from '@upstash/redis';
import { createHttpClient } from '@ably/pubsub-server';
import { deleteR2Objects } from '../lib/r2.js';

const redis = Redis.fromEnv();
const ably = createHttpClient({ key: process.env.ABLY_API_KEY });
const SEVEN_DAYS = 7 * 24 * 60 * 60;
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DELETE = 50;

// 原子地按消息 id 过滤列表：保持剩余消息顺序，重建列表并续期 7 天
const REMOVE_LUA = `
local key = KEYS[1]
local ids = cjson.decode(ARGV[1])
local set = {}
for _, id in ipairs(ids) do set[id] = true end
local items = redis.call('LRANGE', key, 0, -1)
local kept = {}
local removed = 0
for _, raw in ipairs(items) do
  local ok, msg = pcall(cjson.decode, raw)
  if ok and type(msg) == 'table' and msg.id and set[msg.id] then
    removed = removed + 1
  else
    kept[#kept + 1] = raw
  end
end
if removed > 0 then
  redis.call('DEL', key)
  for i = 1, #kept do
    redis.call('RPUSH', key, kept[i])
  end
  redis.call('EXPIRE', key, tonumber(ARGV[2]))
end
return removed
`;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, ids } = req.body || {};
  const cleanRoom = String(roomId ?? '').trim();
  if (!cleanRoom || cleanRoom.length > 20 || !ROOM_NAME_RE.test(cleanRoom)) {
    return res.status(400).json({
      error: 'INVALID_ROOM',
      message: '空间名称仅支持中英文、数字、下划线和短横线（1-20 个字符）'
    });
  }

  const rawIds = Array.isArray(ids) ? ids : [];
  const list = Array.from(
    new Set(rawIds.map((id) => String(id || '').trim()).filter((id) => UUID_RE.test(id)))
  ).slice(0, MAX_DELETE);
  if (!list.length) {
    return res.status(400).json({ error: 'INVALID_IDS', message: '没有可删除的消息' });
  }

  const key = `chat:room:${cleanRoom}`;

  try {
    // 先读出待删消息，收集其附件对象 key（用于随后顺手清理 R2 对象）
    const idSet = new Set(list);
    const removedIds = [];
    const objectKeys = new Set();
    try {
      const messages = await redis.lrange(key, -200, -1);
      if (Array.isArray(messages)) {
        for (const msg of messages) {
          if (!msg || !idSet.has(msg.id)) continue;
          removedIds.push(msg.id);
          if (Array.isArray(msg.attachments)) {
            for (const att of msg.attachments) {
              if (!att) continue;
              const k = typeof att.key === 'string' ? att.key : '';
              const thumbKey = typeof att.thumbKey === 'string' ? att.thumbKey : '';
              if (k.startsWith(`chat/${cleanRoom}/`)) objectKeys.add(k);
              if (thumbKey.startsWith(`chat/${cleanRoom}/`)) objectKeys.add(thumbKey);
            }
          }
        }
      }
    } catch (error) {
      console.warn('Read messages before delete failed:', error?.message || error);
    }

    const targets = removedIds.length ? removedIds : list;
    const removedCount =
      Number(await redis.eval(REMOVE_LUA, [key], [JSON.stringify(targets), String(SEVEN_DAYS)])) || 0;

    if (removedCount > 0) {
      // 广播给房间内所有客户端，各自移除对应消息（包括发送者的其他设备）
      try {
        const channel = ably.channels.get(`room-${cleanRoom}`);
        await channel.publish('delete-message', { ids: targets, timestamp: Date.now() });
      } catch (error) {
        console.warn('Delete broadcast failed:', error?.message || error);
      }
      // 尽力清理 R2 对象，不阻塞也不影响接口结果
      deleteR2Objects(Array.from(objectKeys)).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      removedIds: targets,
      removed: removedCount
    });
  } catch (error) {
    console.error('Delete message error:', error);
    return res.status(500).json({
      error: 'DELETE_FAILED',
      message: '删除失败，请稍后重试'
    });
  }
}
