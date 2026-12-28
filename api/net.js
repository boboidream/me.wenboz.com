import crypto from 'node:crypto';

// 返回当前请求的网络指纹：同一出口 IP（IPv6 取 /64 前缀）视为同一局域网候选，
// 供前端判断是否需要尝试 WebRTC 本地网络直连（只返回不可逆哈希，不下发原始 IP）
function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  ip = ip.split(',')[0].trim();
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 0) ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.split(':')[0];
  }
  ip = ip.replace(/^::ffff:/i, '');
  if (ip.includes(':')) {
    // IPv6 同一局域网多设备通常共享 /64 前缀
    const parts = ip.toLowerCase().split('::');
    let head = parts[0] ? parts[0].split(':').filter(Boolean) : [];
    const tail = parts.length > 1 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
    if (parts.length > 1) {
      const missing = Math.max(0, 8 - head.length - tail.length);
      head = head.concat(new Array(missing).fill('0'), tail);
    }
    return head
      .slice(0, 4)
      .map((h) => (h || '0').padStart(4, '0'))
      .join(':');
  }
  return ip;
}

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const forwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '';
  const fallback = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
  const ip = normalizeIp(forwarded || fallback);
  if (!ip) {
    return res.status(200).json({ net: '' });
  }

  const net = crypto
    .createHash('sha256')
    .update(`wx-hig-lan-v1:${ip}`)
    .digest('hex')
    .slice(0, 16);
  return res.status(200).json({ net });
}
