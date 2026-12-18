import { nowIso, truncate } from './util.js';

/** 本地诊断环形缓冲：只留最近记录，绝不写 LCU token / AI API Key / 密码 */
export interface TimingRecord {
  name: string;
  ms: number;
  at: string;
}

export interface ErrorRecord {
  source: string;
  message: string;
  at: string;
}

export interface ClientFrameRecord {
  rev: number | null;
  at: string;
  frameAt: string;
  reason: string;
  applyMs: number;
  ok: boolean;
  error: string;
}

const MAX_TIMINGS = 60;
const MAX_CLIENT_FRAMES = 50;

const timings: TimingRecord[] = [];
const clientFrames: ClientFrameRecord[] = [];
let clientFrameCount = 0;
let lastError: ErrorRecord | undefined;
let snapshotRev = 0;
let lastSnapshotAt = '';
let lastSnapshotReason = '';
let pendingReason: string | undefined;

/** 日志脱敏：命中常见密钥字段时只保留字段名 */
const SECRET_PATTERN = /(token|password|passwd|api[_-]?key|authorization)\s*[:=]\s*\S+/gi;

export function redact(text: string): string {
  return truncate(text.replace(SECRET_PATTERN, '$1=***'), 300);
}

export function recordTiming(name: string, ms: number): void {
  if (!Number.isFinite(ms)) return;
  timings.push({ name, ms: Math.round(ms * 10) / 10, at: nowIso() });
  if (timings.length > MAX_TIMINGS) timings.shift();
}

export function recordError(source: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  lastError = { source, message: redact(message), at: nowIso() };
}

/** 手动刷新等场景临时覆盖下一次快照的 reason，消费一次即清空 */
export function noteReason(reason: string): void {
  pendingReason = reason;
}

export function consumeReason(fallback: string): string {
  const reason = pendingReason ?? fallback;
  pendingReason = undefined;
  return reason;
}

export interface SnapshotMeta {
  rev: number;
  at: string;
  reason: string;
}

export function noteSnapshot(reason: string): SnapshotMeta {
  snapshotRev += 1;
  lastSnapshotAt = nowIso();
  lastSnapshotReason = reason;
  return { rev: snapshotRev, at: lastSnapshotAt, reason };
}

export function recordClientFrame(input: Record<string, unknown>): void {
  const rev = typeof input.rev === 'number' && Number.isInteger(input.rev) ? input.rev : null;
  const applyMs =
    typeof input.applyMs === 'number' && Number.isFinite(input.applyMs)
      ? Math.round(input.applyMs * 10) / 10
      : 0;
  clientFrameCount += 1;
  clientFrames.push({
    rev,
    at: nowIso(),
    frameAt: typeof input.frameAt === 'string' ? truncate(input.frameAt, 40) : '',
    reason: typeof input.reason === 'string' ? truncate(input.reason, 40) : '',
    applyMs,
    ok: input.ok === true,
    error: typeof input.error === 'string' ? redact(input.error) : '',
  });
  if (clientFrames.length > MAX_CLIENT_FRAMES) clientFrames.shift();
}

/** `/api/health` 用的紧凑摘要：每项计时只取最近一次 */
export function getHealthDiagnostics(): Record<string, unknown> {
  const latest = new Map<string, TimingRecord>();
  for (const item of timings) latest.set(item.name, item);
  const lastClient = clientFrames[clientFrames.length - 1];
  return {
    snapshotRev,
    lastSnapshotAt,
    lastSnapshotReason,
    timings: [...latest.values()],
    lastError,
    client: {
      received: clientFrameCount,
      lastRev: lastClient?.rev ?? null,
      lastAt: lastClient?.at ?? '',
      lastApplyMs: lastClient?.applyMs ?? null,
      lastOk: lastClient?.ok ?? null,
      lastError: lastClient?.error ?? '',
    },
  };
}

/** `/api/diag` 用的完整记录，方便对照后端推送和前端回执 */
export function getDiagnostics(): Record<string, unknown> {
  return {
    ...getHealthDiagnostics(),
    timingHistory: [...timings],
    clientFrames: [...clientFrames],
  };
}
