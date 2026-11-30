import '../env.js';
import process from 'node:process';
import type { RowDataPacket } from 'mysql2/promise';

import {
  canStoreBinaryTimelinePayload,
  closeDb,
  getDb,
} from '../stats/store.js';
import {
  decodeTimelinePayload,
  encodeTimelinePayload,
  encodeTimelinePayloadAsText,
  isCompressedTimelinePayload,
} from '../stats/timeline-codec.js';
import { dim, fail, logTag, ok, warn } from '../util.js';

/**
 * 把历史时间线从明文 JSON 压成 gzip。
 *
 * 用法：
 *   npm run db:compress-timelines
 *   npm run db:compress-timelines -- --limit 500
 *   npm run db:compress-timelines -- --dry-run
 *   npm run db:compress-timelines -- --optimize
 *
 * 时间线平均 146 KB/场，压缩后约 15 KB；压缩只改存储形态，不改缓存内容，
 * 因此不会让已有的 `MATCH_TIMELINE_CACHE_VERSION` 失效。
 */

/** 每批读多少行：时间线单行上百 KB，批次太大容易把内存顶上去 */
const BATCH_SIZE = 200;

function numberArg(name: string): number | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) ? value : undefined;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function printHelp(): void {
  console.log(`
压缩历史对局时间线（明文 JSON → gzip）

用法：
  npm run db:compress-timelines [参数]

参数：
  --limit <n>   最多处理多少场，默认 0 表示全部
  --dry-run     只统计能省多少，不写库
  --optimize    压缩完成后重建 match_timelines，把磁盘空间真正收回来
  --help        显示帮助

说明：
  · 已经压缩过的时间线会自动跳过，可以重复执行
  · 压缩不改写缓存版本，旧存档仍然可读
  · --optimize 会重建整张表，几百 MB 的表需要几十秒，期间尽量避免同时写入
`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const db = await getDb();
  if (!db) {
    console.error(fail('没有配置 MySQL，无法压缩时间线'));
    return;
  }

  const limit = Math.max(0, Math.trunc(numberArg('--limit') ?? 0));
  const dryRun = process.argv.includes('--dry-run');
  const optimize = process.argv.includes('--optimize');
  const binary = await canStoreBinaryTimelinePayload();
  if (!binary) {
    console.log(warn('match_timelines.payload 还不是 LONGBLOB，本次会退化成 base64 文本存储'));
  }

  let cursor = 0;
  let scanned = 0;
  let compressed = 0;
  let skipped = 0;
  let failed = 0;
  let beforeBytes = 0;
  let afterBytes = 0;
  const started = Date.now();

  for (;;) {
    const size = limit > 0 ? Math.min(BATCH_SIZE, limit - scanned) : BATCH_SIZE;
    if (size <= 0) break;

    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT game_id, payload FROM match_timelines
        WHERE game_id > ?
        ORDER BY game_id
        LIMIT ?`,
      [cursor, size],
    );
    if (!rows.length) break;

    for (const row of rows) {
      cursor = Number(row.game_id) || cursor;
      scanned += 1;
      const raw = row.payload;
      const rawBytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw?.length ?? 0;
      if (isCompressedTimelinePayload(raw)) {
        skipped += 1;
        beforeBytes += rawBytes;
        afterBytes += rawBytes;
        continue;
      }

      let json: string;
      try {
        json = decodeTimelinePayload(raw);
        JSON.parse(json);
      } catch {
        // 内容坏了就原样留着，交给缓存版本失配时自动重新拉取
        failed += 1;
        beforeBytes += rawBytes;
        afterBytes += rawBytes;
        continue;
      }

      const packed = binary
        ? encodeTimelinePayload(json)
        : encodeTimelinePayloadAsText(json);
      beforeBytes += rawBytes;
      afterBytes +=
        typeof packed === 'string' ? Buffer.byteLength(packed, 'utf8') : packed.length;

      if (dryRun) {
        compressed += 1;
        continue;
      }

      try {
        await db.query('UPDATE match_timelines SET payload = ? WHERE game_id = ?', [
          packed,
          Number(row.game_id),
        ]);
        compressed += 1;
      } catch {
        failed += 1;
      }
    }

    const seconds = Math.round((Date.now() - started) / 1000);
    logTag(
      'timeline',
      `进度 ${scanned} 场 · 压缩 ${compressed} · 跳过 ${skipped} · 失败 ${failed} · ${formatBytes(beforeBytes)} → ${formatBytes(afterBytes)} · ${seconds}s`,
    );

    if (rows.length < size) break;
  }

  if (!scanned) {
    console.log(ok('没有需要压缩的时间线'));
    await closeDb();
    return;
  }

  const savedBytes = Math.max(0, beforeBytes - afterBytes);
  const summary = `${dryRun ? '预计' : '已'}压缩 ${compressed} 场，跳过 ${skipped} 场，${formatBytes(beforeBytes)} → ${formatBytes(afterBytes)}（省 ${formatBytes(savedBytes)}）`;
  console.log(dryRun ? dim(summary) : ok(summary));
  if (failed) console.log(warn(`有 ${failed} 场读取或写入失败，可以稍后重试`));

  if (optimize && !dryRun && compressed > 0) {
    logTag('timeline', '正在重建 match_timelines 回收磁盘空间，大表需要一段时间…');
    try {
      await db.query('OPTIMIZE TABLE match_timelines');
      console.log(ok('已重建 match_timelines，磁盘空间已回收'));
    } catch (error) {
      console.log(
        warn(`重建失败：${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  await closeDb();
}

await main();
