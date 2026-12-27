import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  R2_BUCKET,
  MAX_IMAGE_BYTES,
  MAX_FILE_BYTES,
  MAX_ATTACHMENTS,
  PUT_URL_TTL,
  isR2Configured,
  getS3Client,
  sanitizeFileName,
  normalizeMime,
  makeObjectKey,
  buildReadUrl
} from '../lib/r2.js';

const ROOM_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/;

function missingEnv() {
  const required = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
  if (!process.env.R2_PUBLIC_URL?.includes('.r2.cloudflarestorage.com')) required.push('R2_ACCOUNT_ID');
  return required.filter((k) => !process.env[k]);
}

// 预签名直传：浏览器拿 uploadUrl 直接 PUT 到 R2，绕过 Vercel 4.5MB 请求体限制
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { roomId, files } = req.body || {};
  const room = String(roomId ?? '').trim();
  if (!room || room.length > 20 || !ROOM_NAME_RE.test(room)) {
    return res.status(400).json({ error: 'INVALID_ROOM', message: '空间标识无效' });
  }

  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'EMPTY_FILES', message: '请选择要上传的图片或文件' });
  }
  if (files.length > MAX_ATTACHMENTS) {
    return res.status(400).json({ error: 'TOO_MANY_FILES', message: `一次最多上传 ${MAX_ATTACHMENTS} 个文件` });
  }

  if (!isR2Configured()) {
    console.error('R2 env missing:', missingEnv().join(', '));
    return res.status(503).json({
      error: 'R2_NOT_CONFIGURED',
      message: '图片存储服务尚未配置，请检查 Vercel 环境变量',
      missing: missingEnv()
    });
  }

  const client = getS3Client();

  try {
    const results = [];
    for (const raw of files) {
      const kind = raw?.kind === 'image' ? 'image' : raw?.kind === 'file' ? 'file' : null;
      if (!kind) {
        return res.status(400).json({ error: 'INVALID_KIND', message: '仅支持图片或文件' });
      }

      const size = Number(raw.size);
      if (!Number.isFinite(size) || size <= 0) {
        return res.status(400).json({ error: 'INVALID_SIZE', message: '文件大小无效' });
      }

      const name = sanitizeFileName(raw.name);

      if (kind === 'image') {
        if (size > MAX_IMAGE_BYTES) {
          return res.status(400).json({ error: 'IMAGE_TOO_LARGE', message: '单张图片不能超过 30MB' });
        }
        const mime = normalizeMime(raw.type, 'image', name);
        if (!mime) {
          return res.status(400).json({
            error: 'UNSUPPORTED_IMAGE',
            message: '仅支持 JPG / PNG / GIF / WEBP / AVIF / HEIC 等常见图片格式'
          });
        }
        const key = makeObjectKey(room, 'image', name, mime);
        const uploadUrl = await getSignedUrl(
          client,
          new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: mime }),
          { expiresIn: PUT_URL_TTL, signableHeaders: new Set(['content-type']) }
        );
        const url = await buildReadUrl(key, { name, kind });
        // 预签名缩略图（浏览器生成 JPEG 后直传），用于聊天区预览节省流量
        const thumbKey = makeObjectKey(room, 'thumb', name, 'image/jpeg');
        const thumbUploadUrl = await getSignedUrl(
          client,
          new PutObjectCommand({ Bucket: R2_BUCKET, Key: thumbKey, ContentType: 'image/jpeg' }),
          { expiresIn: PUT_URL_TTL, signableHeaders: new Set(['content-type']) }
        );
        const thumbUrl = await buildReadUrl(thumbKey, { kind: 'image' });
        results.push({
          kind,
          key,
          name,
          size: Math.round(size),
          mime,
          uploadUrl,
          url,
          thumbKey,
          thumbMime: 'image/jpeg',
          thumbUploadUrl,
          thumbUrl
        });
      } else {
        if (size > MAX_FILE_BYTES) {
          return res.status(400).json({ error: 'FILE_TOO_LARGE', message: '单个文件不能超过 100MB' });
        }
        const mime = normalizeMime(raw.type, 'file', name);
        const key = makeObjectKey(room, 'file', name, mime);
        const uploadUrl = await getSignedUrl(
          client,
          new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: mime }),
          { expiresIn: PUT_URL_TTL, signableHeaders: new Set(['content-type']) }
        );
        const url = await buildReadUrl(key, { name, kind });
        results.push({ kind, key, name, size: Math.round(size), mime, uploadUrl, url });
      }
    }

    return res.status(200).json({ ok: true, files: results });
  } catch (error) {
    console.error('R2 presign error:', error);
    return res.status(500).json({
      error: 'PRESIGN_FAILED',
      message: '上传地址生成失败，请稍后重试'
    });
  }
}
