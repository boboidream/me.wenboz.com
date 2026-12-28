import { Redis } from '@upstash/redis';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const redis = Redis.fromEnv();
const ROOM_TTL = 7 * 24 * 60 * 60;
const MAX_PASSWORD_ATTEMPTS = 8;
const ATTEMPT_WINDOW = 10 * 60;
const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;

const metaKey = (room) => `chat:room:${room}:meta`;
const msgKey = (room) => `chat:room:${room}`;

function parseRoom(raw) {
  const room = String(raw ?? '').trim();
  if (!room) return { error: '请输入你的昵称' };
  if (room.length > 20) return { error: '昵称不能超过 20 个字符' };
  if (!ROOM_NAME_RE.test(room)) return { error: '昵称仅支持中英文、数字、下划线和短横线' };
  return { room };
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 32).toString('hex');
}

function checkPassword(password, meta) {
  if (!meta?.salt || !meta?.hash) return false;
  const actual = Buffer.from(hashPassword(String(password), meta.salt), 'hex');
  const expected = Buffer.from(meta.hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded) ? forwarded[0] : String(forwarded || '').split(',')[0];
  return (ip || req.socket?.remoteAddress || 'unknown').trim();
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  // 查询房间是否存在、是否需要密码
  if (req.method === 'GET') {
    const parsed = parseRoom(req.query.roomId);
    if (parsed.error) {
      return res.status(400).json({ error: 'INVALID_ROOM', message: parsed.error });
    }
    try {
      const meta = await redis.get(metaKey(parsed.room));
      if (meta) {
        return res.status(200).json({ exists: true, hasPassword: Boolean(meta.hash) });
      }
      // 兼容引入房间密码机制之前就存在的房间：有历史消息但没有 meta 记录，视为公开房间
      const legacy = await redis.llen(msgKey(parsed.room));
      return res.status(200).json({ exists: legacy > 0, hasPassword: false });
    } catch (error) {
      console.error('Room check error:', error);
      return res.status(500).json({ error: 'ROOM_CHECK_FAILED', message: '空间状态查询失败，请稍后重试' });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, action, password } = req.body || {};
  const parsed = parseRoom(roomId);
  if (parsed.error) {
    return res.status(400).json({ error: 'INVALID_ROOM', message: parsed.error });
  }
  const room = parsed.room;
  const key = metaKey(room);
  const pwd = password == null ? '' : String(password);

  try {
    if (action === 'create') {
      if (pwd && (pwd.length < 4 || pwd.length > 32)) {
        return res.status(400).json({ error: 'INVALID_PASSWORD', message: '空间密码需为 4-32 位' });
      }
      const salt = pwd ? randomBytes(16).toString('hex') : '';
      const meta = {
        salt,
        hash: pwd ? hashPassword(pwd, salt) : '',
        createdAt: Date.now()
      };
      // NX 保证并发创建同名房间时只有一个成功
      const created = await redis.set(key, meta, { nx: true, ex: ROOM_TTL });
      if (!created) {
        const existing = await redis.get(key);
        return res.status(200).json({
          ok: false,
          code: 'ROOM_EXISTS',
          hasPassword: Boolean(existing && existing.hash)
        });
      }
      return res.status(200).json({ ok: true, created: true });
    }

    if (action === 'join') {
      const meta = await redis.get(key);
      if (!meta) {
        // 老房间（有消息、无 meta）没有密码，直接放行
        const legacy = await redis.llen(msgKey(room));
        if (legacy > 0) return res.status(200).json({ ok: true });
        return res.status(200).json({ ok: false, code: 'ROOM_NOT_FOUND', message: '该昵称还没有创建空间' });
      }

      if (meta.hash) {
        const attemptKey = `chat:room:${room}:fail:${clientIp(req)}`;
        const fails = Number(await redis.get(attemptKey)) || 0;
        if (fails >= MAX_PASSWORD_ATTEMPTS) {
          return res.status(429).json({ error: 'TOO_MANY_ATTEMPTS', message: '密码尝试次数过多，请 10 分钟后再试' });
        }
        if (!checkPassword(pwd, meta)) {
          const count = await redis.incr(attemptKey);
          if (count === 1) await redis.expire(attemptKey, ATTEMPT_WINDOW);
          return res.status(401).json({ error: 'WRONG_PASSWORD', message: '密码错误，请重新输入' });
        }
        if (fails > 0) await redis.del(attemptKey);
      }

      await redis.expire(key, ROOM_TTL);
      // 进入空间也算活动：头像与本空间同寿命并随活动滚动续期
      await redis.expire(`chat:room:${room}:avatars`, ROOM_TTL);
      await redis.expire(`chat:room:${room}:names`, ROOM_TTL);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'INVALID_ACTION', message: '未知操作' });
  } catch (error) {
    console.error('Room action error:', error);
    return res.status(500).json({ error: 'ROOM_ACTION_FAILED', message: '操作失败，请稍后重试' });
  }
}
