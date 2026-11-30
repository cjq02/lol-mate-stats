import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * 对局时间线的存储编码。
 *
 * 时间线是一大段 JSON，字段名和结构在每条命、每名玩家之间高度重复，
 * gzip 之后通常只有原来的 1/10 左右（单场 146 KB → 约 15 KB），
 * 而 `match_timelines` 是本项目占用最大的表，压缩收益直接体现在库体积上。
 *
 * 读取时三种历史形态都要兼容：
 * 1. 新版：`LONGBLOB` 里的 gzip 二进制；
 * 2. 旧库还没迁移成 `LONGBLOB` 时：`LONGTEXT` 里的 base64 文本，带 `gz:` 前缀；
 * 3. 最老的明文 JSON。
 */

/** gzip 文件头魔数，用来区分“压缩过的二进制”和“还没压缩的明文” */
const GZIP_MAGIC = [0x1f, 0x8b] as const;

/** 退化到文本列时使用的前缀，避免把二进制直接写进 utf8mb4 字段 */
export const TEXT_PAYLOAD_PREFIX = 'gz:';

/** 时间线只在保存时压一次，用最高压缩级别换体积 */
const GZIP_LEVEL = 9;

function isBinaryPayload(raw: unknown): raw is Uint8Array {
  return raw instanceof Uint8Array;
}

function hasGzipMagic(raw: Uint8Array): boolean {
  return raw.length >= 2 && raw[0] === GZIP_MAGIC[0] && raw[1] === GZIP_MAGIC[1];
}

/** 把时间线 JSON 压成可直接写进 `LONGBLOB` 的二进制 */
export function encodeTimelinePayload(json: string): Buffer {
  return gzipSync(Buffer.from(json, 'utf8'), { level: GZIP_LEVEL });
}

/** 文本列（还没迁移成 `LONGBLOB`）用的 base64 形态 */
export function encodeTimelinePayloadAsText(json: string): string {
  return `${TEXT_PAYLOAD_PREFIX}${encodeTimelinePayload(json).toString('base64')}`;
}

/** 是否已经是压缩过的内容，回填工具用它跳过重复压缩 */
export function isCompressedTimelinePayload(raw: unknown): boolean {
  if (isBinaryPayload(raw)) return hasGzipMagic(raw);
  return typeof raw === 'string' && raw.startsWith(TEXT_PAYLOAD_PREFIX);
}

/** 把数据库里取出的时间线还原成 JSON 文本，无法识别时按原样返回 */
export function decodeTimelinePayload(raw: unknown): string {
  if (isBinaryPayload(raw)) {
    return hasGzipMagic(raw) ? gunzipSync(raw).toString('utf8') : Buffer.from(raw).toString('utf8');
  }
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (text.startsWith(TEXT_PAYLOAD_PREFIX)) {
    return gunzipSync(Buffer.from(text.slice(TEXT_PAYLOAD_PREFIX.length), 'base64')).toString(
      'utf8',
    );
  }
  return text;
}
