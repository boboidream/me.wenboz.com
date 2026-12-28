import crypto from 'node:crypto';
import { S3Client, GetObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// ---------------- Cloudflare R2（S3 兼容）配置与工具 ----------------
// 环境变量：R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_PUBLIC_URL
export const R2_BUCKET = process.env.R2_BUCKET_NAME || 'chat-pic';
export const MAX_IMAGE_BYTES = 30 * 1024 * 1024; // 单张图片 30MB
export const MAX_FILE_BYTES = 50 * 1024 * 1024; // 单个文件走 R2 的上限 50MB（更大的走 P2P）
export const P2P_FILE_THRESHOLD = 50 * 1024 * 1024; // 超过 50MB 的文件采用 P2P 传输
export const MAX_P2P_FILE_BYTES = 2 * 1024 * 1024 * 1024; // P2P 单文件上限 2GB
export const MAX_ATTACHMENTS = 9; // 单条消息最多 9 个附件（九宫格）
export const PUT_URL_TTL = 15 * 60; // 直传预签名 15 分钟有效
export const GET_URL_TTL = 7 * 24 * 60 * 60; // 读取预签名 7 天有效（与消息留存期一致）

const RAW_PUBLIC_URL = String(process.env.R2_PUBLIC_URL || '')
  .trim()
  .replace(/\/+$/, '');

function parseUrl(value) {
  try {
    return new URL(value);
  } catch (_) {
    return null;
  }
}

const publicUrlObj = parseUrl(RAW_PUBLIC_URL);
// R2_PUBLIC_URL 若是 S3 API 端点（*.r2.cloudflarestorage.com），对象不是匿名公开的，需要签名 GET；
// 若是 r2.dev 子域或自定义域名，则直接拼公开地址。
const isS3EndpointBase = Boolean(
  publicUrlObj && /\.r2\.cloudflarestorage\.com$/i.test(publicUrlObj.hostname)
);
export const PUBLIC_BASE_URL = publicUrlObj && !isS3EndpointBase ? RAW_PUBLIC_URL : '';

function resolveEndpoint() {
  if (isS3EndpointBase) return publicUrlObj.origin;
  const accountId = String(process.env.R2_ACCOUNT_ID || '').trim();
  return accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '';
}

export function isR2Configured() {
  return Boolean(
    resolveEndpoint() &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      R2_BUCKET
  );
}

let s3Client = null;

export function getS3Client() {
  if (!isR2Configured()) return null;
  if (!s3Client) {
    s3Client = new S3Client({
      region: 'auto',
      endpoint: resolveEndpoint(),
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
      },
      // 避免新版 SDK 自动附带校验和参数，R2 预签名直传更稳妥
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    });
  }
  return s3Client;
}

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif'
};

const IMAGE_EXT_TO_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif'
};

const ALLOWED_IMAGE_MIMES = new Set(Object.keys(MIME_TO_EXT));

export function fileExtension(name) {
  const m = String(name || '').toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : '';
}

export function sanitizeFileName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned || '未命名文件');
  return chars.slice(0, 120).join('');
}

// 统一 MIME；只有常见可展示的栅格图片类型会被视为图片
export function normalizeMime(rawMime, kind, name) {
  let m = String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m)) m = '';
  if (kind === 'image') {
    if (m && ALLOWED_IMAGE_MIMES.has(m)) return m;
    const ext = fileExtension(name);
    return IMAGE_EXT_TO_MIME[ext] || '';
  }
  return m || 'application/octet-stream';
}

export function makeObjectKey(room, kind, name, mime) {
  let ext;
  if (kind === 'image') {
    const mapped = MIME_TO_EXT[String(mime || '').toLowerCase()] || fileExtension(name);
    ext = /^[a-z0-9]{1,8}$/.test(String(mapped || '')) ? mapped : 'jpg';
  } else if (kind === 'thumb') {
    // 缩略图统一由浏览器 canvas 生成 JPEG，文件名加 -t 区分原图
    ext = 'jpg';
  } else {
    const mapped = fileExtension(name);
    ext = /^[a-z0-9]{1,8}$/.test(String(mapped || '')) ? mapped : 'bin';
  }
  const rand = crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : crypto.randomBytes(16).toString('hex');
  const now = new Date();
  const day = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  return `chat/${room}/${day}/${rand}${kind === 'thumb' ? '-t' : ''}.${ext}`;
}

function buildContentDisposition(name) {
  const ascii = String(name || 'download')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 80) || 'download';
  const encoded = encodeURIComponent(name || 'download').replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// 生成浏览器可直接读取的地址：公开域名直拼；S3 端点则签名 GET（7 天，与消息留存期一致）
export async function buildReadUrl(key, opts = {}) {
  const encodedKey = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  if (PUBLIC_BASE_URL) return `${PUBLIC_BASE_URL}/${encodedKey}`;

  const client = getS3Client();
  if (!client) throw new Error('R2_NOT_CONFIGURED');
  // 普通文件默认带 attachment 头；opts.download 用于让图片/缩略图也能强制下载成原图文件
  const wantsAttachment = Boolean(opts.name && (opts.download || opts.kind === 'file'));
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    ...(wantsAttachment ? { ResponseContentDisposition: buildContentDisposition(opts.name) } : {})
  });
  return getSignedUrl(client, command, { expiresIn: GET_URL_TTL });
}

// 删除消息时顺带清理它在 R2 里的原图 / 缩略图 / 文件（尽力而为，失败不影响删除消息本身）
export async function deleteR2Objects(keys) {
  const list = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : [];
  if (!list.length || !isR2Configured()) return 0;
  const client = getS3Client();
  let deleted = 0;
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    try {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: R2_BUCKET,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true }
        })
      );
      deleted += chunk.length;
    } catch (error) {
      console.warn('R2 delete objects failed:', error?.message || error);
    }
  }
  return deleted;
}

// 注销空间：分页列出并删除该空间前缀下的全部 R2 对象（原图 / 缩略图 / 附件）
export async function deleteR2Prefix(prefix) {
  if (!prefix || typeof prefix !== 'string' || !isR2Configured()) return 0;
  const client = getS3Client();
  let token;
  let deleted = 0;
  for (let page = 0; page < 100; page += 1) {
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: R2_BUCKET,
        Prefix: prefix,
        MaxKeys: 500,
        ...(token ? { ContinuationToken: token } : {})
      })
    );
    const keys = (res.Contents || []).map((item) => item.Key).filter(Boolean);
    if (keys.length) deleted += await deleteR2Objects(keys);
    if (!res.IsTruncated) break;
    token = res.NextContinuationToken;
    if (!token) break;
  }
  return deleted;
}

export function isValidObjectKey(room, key) {
  return Boolean(
    key &&
      typeof key === 'string' &&
      key.length <= 300 &&
      key.startsWith(`chat/${room}/`) &&
      !key.includes('..') &&
      /^[A-Za-z0-9_\-./\u4e00-\u9fa5]+$/.test(key)
  );
}
