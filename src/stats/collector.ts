import type { RowDataPacket } from 'mysql2/promise';
import type {
  AnalyzedGame,
  ChampSelectMember,
  ChampSelectSession,
  ChampionUsage,
  GameContext,
  GameModeKey,
  LiveGamePlayer,
  LiveMember,
  LiveStats,
  PlayerReport,
  RankInfo,
  RawGame,
  SummonerInfo,
} from '../types.js';
import { logTag, mapLimit, round, toNumber, truncate } from '../util.js';
import { recordTiming } from '../diag.js';
import type { ChampionSummary, LcuApi } from '../lcu/api.js';
import { LcuError } from '../lcu/http.js';
import { liveItemIds } from '../lcu/live.js';
import { analyzeGame, computeMatchScores, matchBestTags } from './analyze.js';
import {
  archiveGames,
  findArchivedPlayerIdentity,
  getChampionOverallForCards,
  getPlayerBaselines,
  getPlayerChampionUsages,
  getPlayerRecentAnalyzedGames,
  getPlayerMatchRanksBatch,
  getPlayerRelations,
  type PlayerHistorySample,
} from './archive.js';
import { currentQueueGroup, gameQueueGroup, modeFromQueue, queueGroupName } from './constants.js';
import { gameFlagTags, gameFlags, isRemakeGame } from './flags.js';
import { premadeSizesFromGames } from './premade.js';
import { averageGameRank, compareBaseline, summarize } from './rating.js';
import { getDb, withTransaction } from './store.js';

export interface CollectorOptions {
  /** 拉取最近多少场对局，默认 10 */
  recent: number;
  /** 对局详情缓存时长，默认 24 小时（对局数据不会变） */
  gameTtlMs: number;
  /** 同时拉取多少名玩家；选人阶段通常正好 5 名队友 */
  concurrency: number;
}

const DEFAULT_OPTIONS: CollectorOptions = {
  recent: 10,
  gameTtlMs: 24 * 60 * 60_000,
  concurrency: 5,
};

interface CachedReport {
  at: number;
  /** 生成缓存时该玩家最新一场对局的 ID（任意模式）；0 表示当时没有可用对局 */
  latestGameId: number;
  report: PlayerReport;
}

const DAY_MS = 24 * 60 * 60_000;
const CACHE_VERSION = 6;
const CACHE_SAVE_DELAY = 2_000;
/** 报告缓存保留时长：只用于清理长期不用的数据，是否过期由“最新对局 ID”决定 */
const REPORT_RETENTION_MS = 30 * DAY_MS;
/** 缓存版本：标签口径变化时递增，让旧报告自动失效 */
const REPORT_CACHE_VERSION = 'v8';
/** 两次“检查有没有新对局”的最小间隔，避免对局中每轮都请求 LCU */
const REPORT_RECHECK_MS = 5 * 60_000;
/** 单类缓存最多落盘多少条，避免数据库无限增长 */
const MAX_PERSISTED = 500;

interface PersistedCache {
  version: number;
  savedAt: number;
  reports: Array<[string, CachedReport]>;
  summoners: Array<[number, { at: number; info: SummonerInfo | null }]>;
  summonersByName: Array<[string, { at: number; info: SummonerInfo | null }]>;
  ranks: Array<[string, { at: number; rank: RankInfo | null }]>;
  championMap?: { at: number; entries: Array<[number, ChampionSummary]> };
}

/**
 * 根据选人阶段成员，读取召唤师信息 + 最近战绩 + 段位，产出评分报告。
 * 所有数据都来自本地客户端的 LCU 接口，不需要 Riot API Key。
 */
export class ReportCollector {
  private readonly options: CollectorOptions;
  private readonly summonerCache = new Map<number, { at: number; info: SummonerInfo | null }>();
  private readonly summonerByNameCache = new Map<
    string,
    { at: number; info: SummonerInfo | null }
  >();
  private readonly reportCache = new Map<string, CachedReport>();
  private readonly gameCache = new Map<
    number,
    { at: number; game: RawGame | null; ttlMs?: number }
  >();
  private readonly rankCache = new Map<string, { at: number; rank: RankInfo | null }>();
  /** 补算近期对局平均排名的尝试时间，避免无法补齐时每 3 秒重复查库 */
  private readonly recentRankAt = new Map<string, number>();
  /** 个人历史基线（每 5 分钟最多查一次） */
  private readonly baselineCache = new Map<
    string,
    { at: number; sample?: PlayerHistorySample }
  >();
  /** 当前英雄的历史熟练度，按 puuid + championId 缓存 */
  private readonly championUsageCache = new Map<
    string,
    { at: number; usage?: ChampionUsage }
  >();
  /** 和本人同队 / 交手的场次，按「本人 puuid:对方 puuid」缓存 */
  private readonly relationCache = new Map<
    string,
    { at: number; withMeGames: number; againstMeGames: number }
  >();
  private championMap: Map<number, ChampionSummary> | null = null;
  private championMapAt = 0;
  private itemPrices?: Map<number, number>;
  private itemPricesAt = 0;
  private itemPriceRetryAt = 0;
  /** 战绩服务 5xx 时的退避截止时间（指数增长），避免每 3 秒重复轰炸 */
  private historyRetryAt = 0;
  private historyBackoffMs = 0;
  /** 当前登录账号的 puuid：命中时不读报告缓存，保证自己的战绩实时 */
  private selfPuuid?: string;
  private selfRetryAt = 0;
  /** 磁盘缓存写盘防抖，避免采集过程中频繁写库 */
  private saveTimer?: NodeJS.Timeout;
  /** 串行写库，避免多个缓存同时更新时互相覆盖 */
  private saveQueue: Promise<void> = Promise.resolve();
  /** 只把本轮变化过的缓存写库，避免每次都重写全部报告 */
  private readonly dirtyReports = new Set<string>();
  private readonly dirtySummoners = new Set<number>();
  private readonly dirtySummonersByName = new Set<string>();
  private readonly dirtyRanks = new Set<string>();
  private championMapDirty = false;
  /** 数据库缓存恢复完成的信号；客户端离线时先等它恢复再生成报告 */
  private readonly cacheReady: Promise<void>;

  constructor(
    private readonly api: LcuApi | undefined,
    options: Partial<CollectorOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.cacheReady = this.restoreCache();
  }

  clearCache(): void {
    this.reportCache.clear();
    this.summonerCache.clear();
    this.summonerByNameCache.clear();
    this.rankCache.clear();
    this.baselineCache.clear();
    this.championUsageCache.clear();
    this.gameCache.clear();
    this.championMap = null;
    this.championMapAt = 0;
    this.itemPrices = undefined;
    this.itemPricesAt = 0;
    this.itemPriceRetryAt = 0;
    this.historyRetryAt = 0;
    this.historyBackoffMs = 0;
    this.dirtyReports.clear();
    this.dirtySummoners.clear();
    this.dirtySummonersByName.clear();
    this.dirtyRanks.clear();
    this.championMapDirty = false;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    void (async () => {
      // 等正在进行的写盘结束后再清库，避免旧数据被写回来
      await this.saveQueue.catch(() => undefined);
      const db = await getDb();
      if (!db) return;
      try {
        for (const table of [
          'reports',
          'summoners',
          'summoners_by_name',
          'ranks',
          'champion_map',
        ]) {
          await db.query(`DELETE FROM ${table}`);
        }
        await db.query("DELETE FROM meta WHERE k IN ('version', 'savedAt')");
      } catch {
        /* 清缓存失败不影响主流程 */
      }
    })();
  }

  /**
   * 只让某个玩家的报告缓存失效（内存 + SQLite），其它玩家不受影响。
   * 下次读取该玩家时会重新拉取战绩；未过期时仍会复用其它缓存。
   */
  invalidateReport(summonerId: number): void {
    const prefix = `${REPORT_CACHE_VERSION}:${summonerId}:`;
    for (const key of [...this.reportCache.keys()]) {
      if (key.startsWith(prefix)) {
        this.reportCache.delete(key);
        this.dirtyReports.delete(key);
      }
    }
    void (async () => {
      await this.saveQueue.catch(() => undefined);
      const db = await getDb();
      if (!db) return;
      try {
        await db.query('DELETE FROM reports WHERE cache_key LIKE ?', [`${prefix}%`]);
      } catch {
        /* 删除失败时内存缓存仍然已失效，下次读取会重新拉取 */
      }
    })();
  }

  /** 立即把缓存写盘；退出前调用，避免防抖计时器被 unref 后丢失最后一次写入 */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    await this.queueSave();
  }

  /** 启动时恢复报告/召唤师/段位/英雄缓存；对局原始详情不落盘，避免数据库过大 */
  private async restoreCache(): Promise<void> {
    const db = await getDb();
    if (!db) return;

    const now = Date.now();
    const fresh = (at: number, ttl: number): boolean =>
      Number.isFinite(at) && now - at >= 0 && now - at < ttl;

    try {
      const [versionRows] = await db.query<RowDataPacket[]>(
        'SELECT v FROM meta WHERE k = ?',
        ['version'],
      );
      if (versionRows[0]?.v !== String(CACHE_VERSION)) return;

      const [reports] = await db.query<RowDataPacket[]>(
        'SELECT cache_key, at, payload FROM reports',
      );
      for (const row of reports) {
        const at = Number(row.at);
        if (!fresh(at, REPORT_RETENTION_MS)) continue;
        try {
          const parsed = JSON.parse(row.payload as string) as {
            latestGameId?: number;
            report?: PlayerReport;
          };
          const report = parsed?.report;
          if (report) {
            this.reportCache.set(String(row.cache_key), {
              at,
              latestGameId: Number(parsed.latestGameId) || 0,
              report,
            });
          }
        } catch {
          /* 单条损坏不影响其它缓存 */
        }
      }

      const [summoners] = await db.query<RowDataPacket[]>(
        'SELECT summoner_id, at, payload FROM summoners',
      );
      for (const row of summoners) {
        const at = Number(row.at);
        if (!fresh(at, DAY_MS)) continue;
        try {
          this.summonerCache.set(Number(row.summoner_id), {
            at,
            info: JSON.parse(row.payload as string) as SummonerInfo | null,
          });
        } catch {
          /* 忽略损坏行 */
        }
      }

      const [summonersByName] = await db.query<RowDataPacket[]>(
        'SELECT name, at, payload FROM summoners_by_name',
      );
      for (const row of summonersByName) {
        const at = Number(row.at);
        if (!fresh(at, DAY_MS)) continue;
        try {
          this.summonerByNameCache.set(String(row.name), {
            at,
            info: JSON.parse(row.payload as string) as SummonerInfo | null,
          });
        } catch {
          /* 忽略损坏行 */
        }
      }

      const [ranks] = await db.query<RowDataPacket[]>('SELECT puuid, at, payload FROM ranks');
      for (const row of ranks) {
        const at = Number(row.at);
        if (!fresh(at, DAY_MS)) continue;
        try {
          this.rankCache.set(String(row.puuid), {
            at,
            rank: JSON.parse(row.payload as string) as RankInfo | null,
          });
        } catch {
          /* 忽略损坏行 */
        }
      }

      const [championRows] = await db.query<RowDataPacket[]>(
        'SELECT at, payload FROM champion_map WHERE id = 1',
      );
      const champion = championRows[0];
      if (champion && fresh(Number(champion.at), DAY_MS)) {
        const entries = JSON.parse(champion.payload as string) as unknown;
        if (Array.isArray(entries) && entries.length) {
          this.championMap = new Map(entries as Array<[number, ChampionSummary]>);
          this.championMapAt = Number(champion.at);
        }
      }
    } catch {
      /* 缓存读取失败不影响主流程 */
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.queueSave();
    }, CACHE_SAVE_DELAY);
    this.saveTimer.unref?.();
  }

  private queueSave(): Promise<void> {
    this.saveQueue = this.saveQueue
      .then(() => this.writeCache())
      .catch(() => undefined);
    return this.saveQueue;
  }

  private rememberReport(cacheKey: string, entry: CachedReport): void {
    this.reportCache.set(cacheKey, entry);
    this.dirtyReports.add(cacheKey);
    this.scheduleSave();
  }

  /** 只更新访问时间时标记脏，但不额外触发写盘 */
  private touchReport(cacheKey: string): void {
    this.dirtyReports.add(cacheKey);
  }

  private rememberSummoner(
    summonerId: number,
    entry: { at: number; info: SummonerInfo | null },
  ): void {
    this.summonerCache.set(summonerId, entry);
    this.dirtySummoners.add(summonerId);
    this.scheduleSave();
  }

  private rememberSummonerByName(
    name: string,
    entry: { at: number; info: SummonerInfo | null },
  ): void {
    this.summonerByNameCache.set(name, entry);
    this.dirtySummonersByName.add(name);
    this.scheduleSave();
  }

  private rememberRank(puuid: string, entry: { at: number; rank: RankInfo | null }): void {
    this.rankCache.set(puuid, entry);
    this.dirtyRanks.add(puuid);
    this.scheduleSave();
  }

  private hasDirtyCache(): boolean {
    return (
      this.dirtyReports.size > 0 ||
      this.dirtySummoners.size > 0 ||
      this.dirtySummonersByName.size > 0 ||
      this.dirtyRanks.size > 0 ||
      this.championMapDirty
    );
  }

  /** 只序列化本轮变化过的缓存；过期或已删除的键直接移出脏集合 */
  private serializeCache(): PersistedCache {
    const now = Date.now();
    const fresh = (at: number, ttl: number): boolean => now - at >= 0 && now - at < ttl;
    const collect = <K, T extends { at: number }>(
      keys: Set<K>,
      map: Map<K, T>,
      ttl: number,
    ): Array<[K, T]> => {
      const entries: Array<[K, T]> = [];
      for (const key of [...keys]) {
        const entry = map.get(key);
        if (!entry || !fresh(entry.at, ttl)) {
          keys.delete(key);
          continue;
        }
        entries.push([key, entry]);
      }
      return entries;
    };

    const championMap =
      this.championMapDirty && this.championMap && fresh(this.championMapAt, DAY_MS)
        ? { at: this.championMapAt, entries: [...this.championMap.entries()] }
        : undefined;

    return {
      version: CACHE_VERSION,
      savedAt: now,
      reports: collect(this.dirtyReports, this.reportCache, REPORT_RETENTION_MS),
      summoners: collect(this.dirtySummoners, this.summonerCache, DAY_MS),
      summonersByName: collect(this.dirtySummonersByName, this.summonerByNameCache, DAY_MS),
      ranks: collect(this.dirtyRanks, this.rankCache, DAY_MS),
      championMap,
    };
  }

  private async writeCache(): Promise<void> {
    const db = await getDb();
    if (!db) return;
    if (!this.hasDirtyCache()) return;

    // 写盘开始时先记下引用和时间戳，期间又有更新的话保留脏标记等下一轮
    const championMapDirty = this.championMapDirty;
    const championMapRef = this.championMap;
    const data = this.serializeCache();
    const reportAts = new Map(data.reports.map(([key, entry]) => [key, entry.at]));
    if (
      !data.reports.length &&
      !data.summoners.length &&
      !data.summonersByName.length &&
      !data.ranks.length &&
      !championMapDirty
    ) {
      return;
    }
    const cutoff = Date.now() - DAY_MS;
    const reportCutoff = Date.now() - REPORT_RETENTION_MS;

    try {
      await withTransaction(async (connection) => {
        await connection.query('DELETE FROM reports WHERE at < ?', [reportCutoff]);
        if (data.reports.length) {
          await connection.query(
            `INSERT INTO reports (cache_key, at, payload) VALUES ?
             ON DUPLICATE KEY UPDATE at = VALUES(at), payload = VALUES(payload)`,
            [
              data.reports.map(([key, entry]) => [
                key,
                entry.at,
                JSON.stringify({
                  latestGameId: entry.latestGameId,
                  report: entry.report,
                }),
              ]),
            ],
          );
        }
        await connection.query(
          `DELETE FROM reports WHERE cache_key NOT IN
             (SELECT cache_key FROM
                (SELECT cache_key FROM reports ORDER BY at DESC LIMIT ?) AS keep)`,
          [MAX_PERSISTED],
        );

        await connection.query('DELETE FROM summoners WHERE at < ?', [cutoff]);
        if (data.summoners.length) {
          await connection.query(
            `INSERT INTO summoners (summoner_id, at, payload) VALUES ?
             ON DUPLICATE KEY UPDATE at = VALUES(at), payload = VALUES(payload)`,
            [
              data.summoners.map(([summonerId, entry]) => [
                summonerId,
                entry.at,
                JSON.stringify(entry.info),
              ]),
            ],
          );
        }
        await connection.query(
          `DELETE FROM summoners WHERE summoner_id NOT IN
             (SELECT summoner_id FROM
                (SELECT summoner_id FROM summoners ORDER BY at DESC LIMIT ?) AS keep)`,
          [MAX_PERSISTED],
        );

        await connection.query('DELETE FROM summoners_by_name WHERE at < ?', [cutoff]);
        if (data.summonersByName.length) {
          await connection.query(
            `INSERT INTO summoners_by_name (name, at, payload) VALUES ?
             ON DUPLICATE KEY UPDATE at = VALUES(at), payload = VALUES(payload)`,
            [
              data.summonersByName.map(([name, entry]) => [
                name,
                entry.at,
                JSON.stringify(entry.info),
              ]),
            ],
          );
        }
        await connection.query(
          `DELETE FROM summoners_by_name WHERE name NOT IN
             (SELECT name FROM
                (SELECT name FROM summoners_by_name ORDER BY at DESC LIMIT ?) AS keep)`,
          [MAX_PERSISTED],
        );

        await connection.query('DELETE FROM ranks WHERE at < ?', [cutoff]);
        if (data.ranks.length) {
          await connection.query(
            `INSERT INTO ranks (puuid, at, payload) VALUES ?
             ON DUPLICATE KEY UPDATE at = VALUES(at), payload = VALUES(payload)`,
            [
              data.ranks.map(([puuid, entry]) => [
                puuid,
                entry.at,
                JSON.stringify(entry.rank),
              ]),
            ],
          );
        }
        await connection.query(
          `DELETE FROM ranks WHERE puuid NOT IN
             (SELECT puuid FROM
                (SELECT puuid FROM ranks ORDER BY at DESC LIMIT ?) AS keep)`,
          [MAX_PERSISTED],
        );

        if (championMapDirty) {
          if (data.championMap) {
            await connection.query(
              `INSERT INTO champion_map (id, at, payload) VALUES (1, ?, ?)
               ON DUPLICATE KEY UPDATE at = VALUES(at), payload = VALUES(payload)`,
              [data.championMap.at, JSON.stringify(data.championMap.entries)],
            );
          } else {
            await connection.query('DELETE FROM champion_map WHERE id = 1');
          }
        }

        const setMeta =
          'INSERT INTO meta (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)';
        await connection.query(setMeta, ['version', String(CACHE_VERSION)]);
        await connection.query(setMeta, ['savedAt', String(Date.now())]);
      });

      // 只清理已经写入且期间没有再次变化的部分，期间的新更新留到下一轮
      for (const [key, entry] of data.reports) {
        if (
          this.reportCache.get(key) === entry &&
          this.reportCache.get(key)?.at === reportAts.get(key)
        ) {
          this.dirtyReports.delete(key);
        }
      }
      for (const [summonerId, entry] of data.summoners) {
        if (this.summonerCache.get(summonerId) === entry) {
          this.dirtySummoners.delete(summonerId);
        }
      }
      for (const [name, entry] of data.summonersByName) {
        if (this.summonerByNameCache.get(name) === entry) {
          this.dirtySummonersByName.delete(name);
        }
      }
      for (const [puuid, entry] of data.ranks) {
        if (this.rankCache.get(puuid) === entry) {
          this.dirtyRanks.delete(puuid);
        }
      }
      if (championMapDirty && this.championMap === championMapRef) {
        this.championMapDirty = false;
      }
    } catch {
      /* 写盘失败时保留内存缓存，下次防抖会重试 */
    }
  }

  /** 记录当前登录账号的 puuid；自己的报告不读缓存，保证实时 */
  setSelfPuuid(puuid?: string): void {
    if (!puuid) return;
    this.selfPuuid = puuid;
    this.selfRetryAt = 0;
  }

  /** 判断是否当前登录账号；未知时按需读一次 LCU */
  private async isSelf(puuid?: string): Promise<boolean> {
    if (!puuid) return false;
    if (this.selfPuuid) return puuid === this.selfPuuid;
    if (Date.now() < this.selfRetryAt) return false;
    if (!this.api) {
      this.selfRetryAt = Date.now() + 60_000;
      return false;
    }
    try {
      const summoner = await this.api.getCurrentSummoner();
      this.selfPuuid = summoner?.puuid;
    } catch {
      this.selfPuuid = undefined;
    }
    if (!this.selfPuuid) {
      this.selfRetryAt = Date.now() + 60_000;
      return false;
    }
    return puuid === this.selfPuuid;
  }

  private isKnownSelf(puuid?: string): boolean {
    return Boolean(puuid && this.selfPuuid && puuid === this.selfPuuid);
  }

  championName(championId: number | undefined): string | undefined {
    if (!championId) return undefined;
    return this.championMap?.get(championId)?.name;
  }

  /** 用 Live Client Data 的英雄名反查 championId（图标用） */
  championIdFor(rawChampionName?: string, championName?: string): number | undefined {
    const map = this.championMap;
    if (!map) return undefined;
    const alias = rawChampionName?.split('_').pop()?.toLowerCase();
    if (alias) {
      for (const [id, champion] of map) {
        if (champion.alias.toLowerCase() === alias) return id;
      }
    }
    if (championName) {
      for (const [id, champion] of map) {
        if (champion.name === championName) return id;
      }
    }
    return undefined;
  }

  async collect(
    session: ChampSelectSession,
    onProgress?: (players: PlayerReport[]) => void,
    context?: GameContext,
    options: { force?: boolean } = {},
  ): Promise<PlayerReport[]> {
    const startedAt = Date.now();
    try {
      const members = [...(session.myTeam ?? [])].sort((a, b) => a.cellId - b.cellId);
      if (!members.length) return [];

      const championMap = await this.getChampionMap(options.force);

      // 第一步：先把名字等基础信息填上，界面可以立即显示占位卡片
      const bases = await mapLimit(members, 5, async (member) => {
        const info = await this.getSummoner(member.summonerId, options.force);
        return this.buildBaseReport(member, info, championMap, context);
      });
      onProgress?.(bases);

      // 第二步：并发拉取战绩；每完成一个就推送一次，避免长时间空白
      const reports = [...bases];
      await mapLimit(members, this.options.concurrency, async (member, index) => {
        const base = bases[index] as PlayerReport;
        const report = await this.buildFullReport(
          member,
          base,
          championMap,
          context,
          options.force,
        );
        reports[index] = report;
        onProgress?.([...reports]);
      });

      await this.attachHistoryInsights(reports, context?.mode);
      await this.attachPlayerRelations(reports);
      return reports;
    } finally {
      recordTiming('collect', Date.now() - startedAt);
    }
  }

  /**
   * 某场历史对局：把 10 名参与者都转成选人阶段一样的报告。
   * 用于首页“我的战绩”里点开某场比赛查看双方卡片。
   */
  async collectMatch(
    game: RawGame,
    selfPuuid: string,
    context?: GameContext,
    onProgress?: (done: number, total: number, name: string) => void,
    options: { force?: boolean } = {},
  ): Promise<PlayerReport[]> {
    const participants = game.participants ?? [];
    const identities = game.participantIdentities ?? [];
    if (!participants.length) return [];

    const championMap = await this.getChampionMap(options.force);
    await archiveGames([game], championMap);
    // 本局详情已经拿到，赛后增量更新可直接复用，避免 10 名玩家各拉一次
    const matchGameId = toNumber(game.gameId);
    if (matchGameId) this.gameCache.set(matchGameId, { at: Date.now(), game });
    const entries = participants
      .map((participant, index) => {
        const identity = identities.find(
          (item) => toNumber(item.participantId) === toNumber(participant.participantId),
        );
        const player = identity?.player;
        const lane = String(participant.timeline?.lane ?? '').toUpperCase();
        const role = String(participant.timeline?.role ?? '').toUpperCase();
        const validLane = lane && lane !== 'NONE' ? lane : '';
        const position =
          validLane === 'BOTTOM'
            ? role === 'DUO_SUPPORT'
              ? 'utility'
              : 'bottom'
            : validLane === 'MIDDLE'
              ? 'middle'
              : validLane
                ? validLane.toLowerCase()
                : undefined;
        const name = player?.gameName
          ? `${player.gameName}${player.tagLine ? `#${player.tagLine}` : ''}`
          : String(player?.summonerName ?? '');
        return {
          participant,
          summonerId: toNumber(player?.summonerId),
          puuid: typeof player?.puuid === 'string' ? player.puuid : undefined,
          name,
          position,
          championId: toNumber(participant.championId),
          team: toNumber(participant.teamId),
          cellId: index,
        };
      })
      .filter((entry) => entry.summonerId > 0 || entry.puuid);

    const self = entries.find((entry) => selfPuuid && entry.puuid === selfPuuid) ?? entries[0];
    const selfTeam = self?.team;

    const prepared = await mapLimit(entries, 5, async (entry) => {
      const isBot =
        !entry.summonerId ||
        /(^|\s)bot$/i.test(entry.name) ||
        /^0{32}$/.test((entry.puuid ?? '').replace(/-/g, ''));

      let info: SummonerInfo | null = null;
      if (!isBot && entry.summonerId) info = await this.getSummoner(entry.summonerId, options.force);
      if (!isBot && !info && entry.name) {
        info = await this.getSummonerByName(entry.name, options.force);
      }

      const member: ChampSelectMember = {
        cellId: entry.cellId,
        summonerId: info?.summonerId ?? entry.summonerId,
        puuid: info?.puuid ?? entry.puuid,
        championId: entry.championId,
        championPickIntent: 0,
        assignedPosition: entry.position,
        team: entry.team,
      };
      const base = this.buildBaseReport(member, info, championMap, context);
      if (isBot) {
        base.displayName = entry.name || '人机';
        base.isBot = true;
        base.labels = ['人机'];
        base.loading = false;
        base.error = undefined;
      }
      return { member, base, isEnemy: entry.team !== selfTeam, isBot };
    });

    let done = 0;
    const reports = await mapLimit(prepared, 3, async ({ member, base, isEnemy, isBot }) => {
      const report = isBot ? base : await this.buildFullReport(member, base, championMap, context, options.force);
      done += 1;
      onProgress?.(done, prepared.length, report.displayName);
      return { ...report, isEnemy, isBot };
    });

    // 己方在前，敌方在后
    const sorted = reports.sort(
      (a, b) => Number(Boolean(a.isEnemy)) - Number(Boolean(b.isEnemy)),
    );
    await this.attachHistoryInsights(sorted, context?.mode);
    // 历史对局没有 teamParticipantId，用最近战绩里“同队同局”的次数推断开黑，
    // 这样对局详情里敌方双排也能被标出来；缓存里可能带着上一局的旧标记，先清掉。
    const premade = premadeSizesFromGames(sorted, matchGameId || undefined);
    for (const report of sorted) {
      delete report.premadeSize;
      delete report.premadeSource;
      const size = report.puuid ? premade.get(report.puuid) : undefined;
      if (size && size >= 2) {
        report.premadeSize = size;
        report.premadeSource = 'history';
      }
    }
    return sorted;
  }

  /**
   * 游戏进行中：用 Live Client Data 的玩家列表构建报告。
   * 召唤师信息通过名字查询 LCU，战绩接口仍然可用。
   * gameTime 为对局已进行秒数，用于换算分均数据。
   */
  async collectLive(
    players: LiveMember[],
    onProgress?: (players: PlayerReport[]) => void,
    context?: GameContext,
    gameTime?: number,
  ): Promise<PlayerReport[]> {
    if (!players.length) return [];
    if (!this.api) await this.cacheReady;

    const championMap = await this.getChampionMap();
    const gameMinutes = Math.max(0, toNumber(gameTime) / 60);

    // 官方实时接口不返回金币/伤害，参团率用队伍总击杀算，经济用装备价值近似
    const teamKills = new Map<string, number>();
    for (const player of players) {
      const team = player.team ?? '';
      teamKills.set(
        team,
        (teamKills.get(team) ?? 0) + toNumber(player.scores?.kills),
      );
    }
    const itemPrices = await this.getItemPrices();

    const bases = await mapLimit(players, 5, async (player) => {
      const info = await this.getSummonerByName(liveName(player));
      return this.buildLiveBase(player, info, championMap, context, {
        teamKills: teamKills.get(player.team ?? '') ?? 0,
        gameMinutes,
        itemPrices,
      });
    });
    onProgress?.(bases);

    const reports = [...bases];
    await mapLimit(players, this.options.concurrency, async (player, index) => {
      const base = bases[index] as PlayerReport;
      const report = await this.buildLiveFullReport(player, base, championMap, context);
      reports[index] = report;
      // 缓存命中时除了每轮都会变的实时数据，其它内容完全一样，
      // 不必再推一帧；只在新战绩真正加载出来时通知前端。
      if (reportSignature(report) !== reportSignature(base)) {
        onProgress?.([...reports]);
      }
    });

    await this.attachHistoryInsights(reports, context?.mode);
    await this.attachPlayerRelations(reports);
    return reports;
  }

  private async buildLiveFullReport(
    player: LiveMember,
    base: PlayerReport,
    championMap: Map<number, ChampionSummary>,
    context?: GameContext,
  ): Promise<PlayerReport> {
    if (player.isBot) return { ...base, loading: false, rating: null };
    if (!base.puuid || (this.api && !base.summonerId)) return { ...base, loading: false };

    const cacheKey = reportCacheKey(base.summonerId, context, this.options.recent);
    const self = await this.isSelf(base.puuid);
    const target = this.options.recent;
    const cached = this.reportCache.get(cacheKey);
    // 自己的缓存样本不足时不能一直无条件重拉：同一局里每 3 秒重算只会得到同一批对局，
    // 还会让卡片反复刷新。这里按最新一场判断，没有新对局就直接复用。
    const cachedSampleShort = Boolean(
      self && cached && (cached.report.games?.length ?? 0) < target,
    );
    if (cached && cachedSampleShort && !cached.report.error) {
      const latestGameId = await this.peekLatestGameId(base.puuid);
      if (latestGameId === undefined || latestGameId === cached.latestGameId) {
        cached.at = Date.now();
        this.touchReport(cacheKey);
        return this.withLiveData(cached.report, base);
      }
    }
    if (cached && !cachedSampleShort) {
      // 刚检查过就直接用；超过间隔才去客户端确认有没有新对局
      if (Date.now() - cached.at < REPORT_RECHECK_MS) {
        return this.withLiveData(cached.report, base);
      }
      const latestGameId = await this.peekLatestGameId(base.puuid);
      if (latestGameId === undefined || latestGameId === cached.latestGameId) {
        cached.at = Date.now();
        this.touchReport(cacheKey);
        return this.withLiveData(cached.report, base);
      }

      // 只多了一局时增量补进去，避免为了新对局重拉最近 N 场
      const incremental = await this.tryIncrementalReport(
        cached,
        summonerFromBase(base),
        context,
        championMap,
      );
      if (incremental) {
        this.rememberReport(cacheKey, incremental);
        return this.withLiveData(incremental.report, base);
      }
    }

    const summoner = summonerFromBase(base);

    // 客户端已退出但实时接口还能读：历史战绩直接取本地存档，不依赖 LCU
    if (!this.api) {
      try {
        const archived = await this.loadArchivedRecentGames(base.puuid, context, target);
        if (!archived.length) {
          return {
            ...base,
            loading: false,
            rating: null,
            labels: [],
            error: '客户端未运行，本地存档暂无近期战绩',
          };
        }
        const filtered = archived.slice(0, target);
        const rank = await this.getRank(base.puuid);
        const summary = summarize(filtered, { level: base.level });
        const report: PlayerReport = {
          ...base,
          rank,
          recent: summary,
          games: filtered,
          rating: summary.rating,
          grade: summary.grade,
          labels: summary.labels,
          loading: false,
          error: undefined,
        };
        if (base.summonerId) {
          this.rememberReport(cacheKey, {
            at: Date.now(),
            latestGameId: filtered[0]?.gameId ?? 0,
            report,
          });
        }
        return report;
      } catch (error) {
        return {
          ...base,
          loading: false,
          rating: null,
          labels: [],
          error: historyErrorMessage(error),
        };
      }
    }

    try {
      const rank = await this.getRank(base.puuid);
      let loaded: { games: RawGame[]; latestGameId: number } | undefined;
      let historyError: unknown;
      try {
        loaded = await this.loadRecentGames(summoner, context);
      } catch (error) {
        historyError = error;
        if (!self) throw error;
      }

      const analyzed = loaded ? this.analyzeGames(loaded.games, summoner, championMap) : [];
      let filtered = filterByContext(analyzed, context);
      let latestGameId = loaded?.latestGameId ?? 0;

      // 客户端战绩服务可能只返回很少几场；样本不足时用历史存档补齐。
      // 这里对双方 10 名玩家都生效，避免卡片只显示 1 场而点开战绩列表却有很多场。
      if (filtered.length < target) {
        const backfilled = await this.backfillWithArchive(
          filtered,
          base.puuid,
          context,
          target,
        );
        filtered = backfilled.games;
        latestGameId = Math.max(latestGameId, backfilled.latestGameId);
      }

      if (!filtered.length) {
        const label = contextLabel(context);
        const report: PlayerReport = {
          ...base,
          rank,
          recent: undefined,
          games: [],
          rating: null,
          labels: [],
          loading: false,
          error: historyError
            ? historyErrorMessage(historyError)
            : analyzed.length
              ? `最近 ${analyzed.length} 场没有${label}记录`
              : '近期的对局无法解析（可能隐藏了战绩）',
        };
        this.rememberReport(cacheKey, {
          at: Date.now(),
          latestGameId,
          report,
        });
        return report;
      }

      const summary = summarize(filtered.slice(0, target), { level: base.level });
      const report: PlayerReport = {
        ...base,
        rank,
        recent: summary,
        games: filtered.slice(0, target),
        rating: summary.rating,
        grade: summary.grade,
        labels: summary.labels,
        loading: false,
        error: undefined,
      };
      this.rememberReport(cacheKey, {
        at: Date.now(),
        latestGameId,
        report,
      });
      return report;
    } catch (error) {
      return {
        ...base,
        loading: false,
        rating: null,
        labels: [],
        error: historyErrorMessage(error),
      };
    }
  }

  private buildLiveBase(
    player: LiveMember,
    info: SummonerInfo | null,
    championMap: Map<number, ChampionSummary>,
    context?: GameContext,
    liveContext?: {
      teamKills?: number;
      gameMinutes?: number;
      itemPrices?: Map<number, number>;
    },
  ): PlayerReport {
    const championId = this.championIdFor(player.rawChampionName, player.championName);
    const name = liveName(player);
    const displayName =
      info?.gameName ||
      info?.displayName ||
      player.riotIdGameName ||
      stripTag(name) ||
      '未知召唤师';
    const position =
      player.position && player.position.toUpperCase() !== 'NONE'
        ? player.position.toLowerCase()
        : undefined;
    const cached =
      info && !this.isKnownSelf(info.puuid)
        ? this.reportCache.get(reportCacheKey(info.summonerId, context, this.options.recent))
            ?.report
        : undefined;

    const base: PlayerReport = {
      summonerId: info?.summonerId ?? 0,
      puuid: info?.puuid,
      accountId: info?.accountId,
      displayName,
      tagLine: info?.tagLine || player.riotIdTagLine,
      level: info?.summonerLevel,
      profileIconId: info?.profileIconId,
      position,
      championId,
      championName: player.championName ?? championMap.get(championId ?? 0)?.name,
      rating: cached?.rating ?? null,
      grade: cached?.grade,
      labels: player.isBot ? ['人机'] : (cached?.labels ?? []),
      recent: cached?.recent,
      games: cached?.games,
      rank: cached?.rank,
      // 基础卡片也带上缓存里的长期对比，避免同一轮推送“有基线 / 无基线”两个版本
      baseline: cached?.baseline,
      championStats: cached?.championStats,
      isBot: Boolean(player.isBot),
      isEnemy: Boolean(player.isEnemy),
      live: liveStats(player, liveContext),
      loading: !player.isBot && !cached,
      error: cached?.error,
    };

    if (!info && !player.isBot) base.error = '无法读取召唤师信息';
    // 实时接口偶尔不给位置（如大乱斗），沿用缓存里的位置，避免每轮都被判定成“变了”
    if (!base.position && cached?.position) base.position = cached.position;
    return withRecentAvgRank(base);
  }

  /** 复用缓存时只覆盖本局会变化的部分（英雄、实时数据） */
  private withLiveData(report: PlayerReport, base: PlayerReport): PlayerReport {
    return withRecentAvgRank({
      ...report,
      summonerId: base.summonerId,
      puuid: base.puuid,
      displayName: base.displayName,
      tagLine: base.tagLine,
      level: base.level,
      profileIconId: base.profileIconId,
      position: base.position ?? report.position,
      championId: base.championId,
      championName: base.championName,
      isBot: base.isBot,
      isEnemy: base.isEnemy,
      live: base.live,
      loading: false,
    });
  }

  private async buildFullReport(
    member: ChampSelectMember,
    base: PlayerReport,
    championMap: Map<number, ChampionSummary>,
    context?: GameContext,
    force = false,
  ): Promise<PlayerReport> {
    const cacheKey = reportCacheKey(member.summonerId, context, this.options.recent);
    const self = await this.isSelf(base.puuid ?? member.puuid);
    const cached = self || force ? undefined : this.reportCache.get(cacheKey);
    if (cached && !self && !force) {
      // 刚检查过就直接用；超过间隔才去客户端确认有没有新对局
      if (Date.now() - cached.at < REPORT_RECHECK_MS) {
        return this.withSessionData(cached.report, member, base, championMap);
      }
      const latestGameId = await this.peekLatestGameId(base.puuid ?? member.puuid);
      if (latestGameId === undefined || latestGameId === cached.latestGameId) {
        cached.at = Date.now();
        this.touchReport(cacheKey);
        return this.withSessionData(cached.report, member, base, championMap);
      }

      // 只多了一局时增量补进去，避免为了新对局重拉最近 N 场
      const incremental = await this.tryIncrementalReport(
        cached,
        summonerFromBase(base),
        context,
        championMap,
      );
      if (incremental) {
        this.rememberReport(cacheKey, incremental);
        return this.withSessionData(incremental.report, member, base, championMap);
      }
    }

    if (!base.summonerId || base.error) return base;

    const summoner = await this.getSummoner(member.summonerId);
    if (!summoner) {
      return { ...base, error: '无法读取召唤师信息', rating: null };
    }

    try {
      const [rank, loaded] = await Promise.all([
        summoner.puuid ? this.getRank(summoner.puuid, force) : Promise.resolve(null),
        this.loadRecentGames(summoner, context),
      ]);
      const games = loaded.games;

      const analyzed = this.analyzeGames(games, summoner, championMap);
      let filtered = filterByContext(analyzed, context);
      let latestGameId = loaded.latestGameId;

      // 选人阶段 / 对局详情同样可能遇到客户端战绩服务只给很少几场，
      // 用长期存档补齐，避免卡片只显示 1 场而点开战绩列表却有很多场。
      if (filtered.length < this.options.recent) {
        const backfilled = await this.backfillWithArchive(
          filtered,
          summoner.puuid,
          context,
          this.options.recent,
        );
        filtered = backfilled.games;
        latestGameId = Math.max(latestGameId, backfilled.latestGameId);
      }

      if (!filtered.length) {
        const label = contextLabel(context);
        const report: PlayerReport = {
          ...base,
          rank,
          recent: undefined,
          games: [],
          rating: null,
          labels: [],
          error: analyzed.length
            ? `最近 ${games.length} 场没有${label}记录`
            : '近期的对局无法解析（可能隐藏了战绩）',
        };
        this.rememberReport(cacheKey, {
          at: Date.now(),
          latestGameId,
          report,
        });
        return report;
      }

      const summary = summarize(filtered.slice(0, this.options.recent), {
        level: summoner.summonerLevel,
      });
      const report: PlayerReport = {
        ...base,
        rank,
        recent: summary,
        games: filtered.slice(0, this.options.recent),
        rating: summary.rating,
        grade: summary.grade,
        labels: summary.labels,
        error: undefined,
      };
      this.rememberReport(cacheKey, {
        at: Date.now(),
        latestGameId,
        report,
      });
      return report;
    } catch (error) {
      return {
        ...base,
        rating: null,
        labels: [],
        error: historyErrorMessage(error),
      };
    }
  }

  /** 复用缓存时，用当前选人阶段的信息（位置/英雄）覆盖旧值 */
  private withSessionData(
    report: PlayerReport,
    member: ChampSelectMember,
    base: PlayerReport,
    championMap: Map<number, ChampionSummary>,
  ): PlayerReport {
    const championId = effectiveChampionId(member);
    return withRecentAvgRank({
      ...report,
      position: base.position,
      championId: championId || undefined,
      championName: championMap.get(championId)?.name,
      // 复用的缓存可能来自上一局/敌方阵营，清掉只在当时有效的字段
      live: undefined,
      isEnemy: base.isEnemy,
      isBot: base.isBot,
      loading: false,
      error: report.error,
    });
  }

  /**
   * 给报告补上“跟自己比”的历史基线，以及当前英雄的熟练度。
   * 数据来自长期存档；没有配置 MySQL 或样本不足时自动跳过。
   */
  private async attachHistoryInsights(
    reports: PlayerReport[],
    mode?: GameModeKey,
  ): Promise<void> {
    const targets = reports.filter((report) => report.puuid && !report.isBot);
    if (!targets.length) return;

    const now = Date.now();
    const TTL = 5 * 60_000;

    const puuids = [...new Set(targets.map((report) => report.puuid as string))];
    const missingBaselines = puuids.filter((puuid) => {
      const cached = this.baselineCache.get(puuid);
      return !cached || now - cached.at > TTL;
    });
    if (missingBaselines.length) {
      const samples = await getPlayerBaselines(missingBaselines);
      for (const puuid of missingBaselines) {
        this.baselineCache.set(puuid, { at: now, sample: samples.get(puuid) });
      }
    }

    // 旧报告缓存里的每局名次可能只有最新一场，打开卡片时按存档补算，
    // 避免平均排名样本只有 1 场（战绩列表里明明有很多场）。
    const rankTargets = targets.filter((report) => {
      const games = report.games ?? [];
      return games.some(
        (game) => !game.tags?.includes('重开') && !(Number(game.rank) > 0),
      );
    });
    const rankRequests: Array<{
      report: PlayerReport;
      games: AnalyzedGame[];
      puuid: string;
      missing: number[];
    }> = [];
    for (const report of rankTargets) {
      const puuid = report.puuid;
      const games = report.games ?? [];
      if (!puuid) continue;
      const missing = games
        .filter((game) => !game.tags?.includes('重开') && !(Number(game.rank) > 0))
        .map((game) => game.gameId)
        .filter((gameId) => gameId > 0);
      if (!missing.length) continue;
      const attemptKey = `${puuid}:${missing.join(',')}`;
      const attemptedAt = this.recentRankAt.get(attemptKey);
      if (attemptedAt && now - attemptedAt < TTL) continue;
      this.recentRankAt.set(attemptKey, now);
      rankRequests.push({ report, games, puuid, missing });
    }
    if (rankRequests.length) {
      // 多名队友的对局合并成一次查询，走隧道时少几个往返
      const rankMap = await getPlayerMatchRanksBatch(
        rankRequests.map((item) => ({ puuid: item.puuid, gameIds: item.missing })),
      );
      for (const item of rankRequests) {
        const ranks = rankMap.get(item.puuid);
        if (!ranks?.size) continue;
        for (const game of item.games) {
          const rank = ranks.get(game.gameId);
          if (rank && !(Number(game.rank) > 0)) {
            game.rank = rank.rank;
            game.rankTotal = rank.total;
          }
        }
        const enriched = withRecentAvgRank(item.report);
        if (enriched !== item.report) item.report.recent = enriched.recent;
      }
    }

    for (const report of targets) {
      // 旧报告缓存可能只有 1 场排名；统一按当前规则重算/清理，避免继续显示“平均 #2”
      const enriched = withRecentAvgRank(report);
      if (enriched !== report) report.recent = enriched.recent;
      if (report.recent) {
        report.baseline = compareBaseline(
          report.recent.avgScore,
          this.baselineCache.get(report.puuid as string)?.sample,
        );
      }
    }

    await this.attachChampionInsights(targets, mode);
  }

  /**
   * 补上“和本人同队 / 交手过”的历史场次，选人和对局卡片用。
   * 只统计正常对局，5 分钟内缓存，避免对局中每 3 秒重复查库。
   */
  private async attachPlayerRelations(reports: PlayerReport[]): Promise<void> {
    const targets = reports.filter((report) => report.puuid && !report.isBot);
    if (!targets.length) return;
    const viewer = await this.resolveSelfPuuid();
    if (!viewer) return;

    const now = Date.now();
    const TTL = 5 * 60_000;
    const missing = [
      ...new Set(
        targets
          .map((report) => report.puuid as string)
          .filter((puuid) => puuid && puuid !== viewer)
          .filter((puuid) => {
            const cached = this.relationCache.get(`${viewer}:${puuid}`);
            return !cached || now - cached.at > TTL;
          }),
      ),
    ];
    if (missing.length) {
      const relations = await getPlayerRelations(viewer, missing);
      for (const puuid of missing) {
        const relation = relations.get(puuid);
        this.relationCache.set(`${viewer}:${puuid}`, {
          at: now,
          withMeGames: relation?.withMeGames ?? 0,
          againstMeGames: relation?.againstMeGames ?? 0,
        });
      }
    }
    for (const report of targets) {
      const relation = report.puuid
        ? this.relationCache.get(`${viewer}:${report.puuid}`)
        : undefined;
      report.withMeGames = relation?.withMeGames ?? 0;
      report.againstMeGames = relation?.againstMeGames ?? 0;
    }
  }

  /** 尽量拿到当前登录账号的 puuid；选人阶段已有，对局中兜底问一次客户端 */
  private async resolveSelfPuuid(): Promise<string | undefined> {
    if (this.selfPuuid) return this.selfPuuid;
    if (!this.api) return undefined;
    const summoner = await this.api.getCurrentSummoner().catch(() => null);
    this.selfPuuid = summoner?.puuid;
    return this.selfPuuid;
  }

  /**
   * 补上当前英雄的个人熟练度和全体强度。
   * 选人阶段锁定/更换英雄后只需重跑这一段，不必重新拉取队友战绩。
   */
  async attachChampionInsights(
    reports: PlayerReport[],
    mode?: GameModeKey,
  ): Promise<void> {
    const targets = reports.filter((report) => report.puuid && !report.isBot);
    if (!targets.length) return;

    const now = Date.now();
    const TTL = 5 * 60_000;

    const usageEntries = targets
      .filter((report) => report.championId)
      .map((report) => ({
        puuid: report.puuid as string,
        championId: report.championId as number,
      }));
    const missingUsages = usageEntries.filter((entry) => {
      const cached = this.championUsageCache.get(`${entry.puuid}:${entry.championId}`);
      return !cached || now - cached.at > TTL;
    });
    if (missingUsages.length) {
      const usages = await getPlayerChampionUsages(missingUsages);
      for (const entry of missingUsages) {
        const key = `${entry.puuid}:${entry.championId}`;
        this.championUsageCache.set(key, { at: now, usage: usages.get(key) });
      }
    }

    // 卡片上的英雄强度参考：当前模式里这个英雄全体玩家的胜率 / 均分 / 平均排名
    const overallIds = [
      ...new Set(
        targets
          .map((report) => Number(report.championId) || 0)
          .filter((championId) => championId > 0),
      ),
    ];
    const overall =
      mode && overallIds.length
        ? await getChampionOverallForCards(overallIds, mode)
        : new Map();

    for (const report of targets) {
      const championId = Number(report.championId) || 0;
      report.championStats = championId
        ? this.championUsageCache.get(`${report.puuid}:${championId}`)?.usage
        : undefined;
      report.championOverall = championId ? overall.get(championId) : undefined;
    }
  }

  /** 原始对局 → 评分结果，统一补上坑 / 逃跑 / MVP 标签 */
  private analyzeGames(
    games: RawGame[],
    summoner: SummonerInfo,
    championMap: Map<number, ChampionSummary>,
  ): AnalyzedGame[] {
    const selfPuuid = this.selfPuuid;
    return games
      .map((game) => {
        const scoreMap = computeMatchScores(game, championMap);
        const result = analyzeGame(
          game,
          {
            puuid: summoner.puuid,
            summonerId: summoner.summonerId,
            accountId: summoner.accountId,
          },
          championMap,
          scoreMap,
        );
        if (!result) return null;
        // 查看别人的战绩时，标出这局自己也在同队
        if (selfPuuid && selfPuuid !== summoner.puuid && result.teamId) {
          const selfIdentity = game.participantIdentities?.find(
            (identity) => identity.player?.puuid === selfPuuid,
          );
          const selfTeamId = selfIdentity
            ? toNumber(
                game.participants?.find(
                  (participant) =>
                    toNumber(participant.participantId) ===
                    toNumber(selfIdentity.participantId),
                )?.teamId,
              )
            : 0;
          if (selfTeamId) {
            if (selfTeamId === result.teamId) result.withMe = true;
            else result.againstMe = true;
          }
        }
        return withMatchFlags(game, result, championMap, summoner.puuid ?? '', scoreMap);
      })
      .filter((game): game is AnalyzedGame => game !== null)
      .sort((a, b) => b.gameCreation - a.gameCreation);
  }

  /**
   * 只把新出现的对局补进旧报告，避免为了新的一局重拉最近 N 场。
   * 返回 undefined 表示无法安全增量（新对局太多、详情缺失、接口失败），调用方走完整加载。
   */
  private async tryIncrementalReport(
    cached: CachedReport,
    summoner: SummonerInfo,
    context: GameContext | undefined,
    championMap: Map<number, ChampionSummary>,
  ): Promise<CachedReport | undefined> {
    if (!summoner.puuid || !this.api) return undefined;

    let list: RawGame[];
    try {
      // 多取一场用来定位缓存里的“最新一局”
      list = await this.api.getMatchListByPuuid(summoner.puuid, this.options.recent + 1);
    } catch {
      return undefined;
    }

    const newestGameId = toNumber(list[0]?.gameId) || 0;
    if (!newestGameId || newestGameId === cached.latestGameId) return undefined;

    const anchor = list.findIndex(
      (game) => toNumber(game.gameId) === cached.latestGameId,
    );
    // 缓存的“最新一局”已经滑出窗口，说明期间打了太多局，完整重拉更稳
    if (anchor < 0) return undefined;

    const details: RawGame[] = [];
    for (const game of list.slice(0, anchor)) {
      if (isRemakeGame(game)) continue;
      if (!matchesGameContext(game, context)) continue;
      const gameId = toNumber(game.gameId);
      if (!gameId) continue;
      const detail = hasGameDetail(game) ? game : await this.getGameDetail(gameId);
      if (!detail) return undefined;
      details.push(detail);
    }
    if (details.length) await archiveGames(details, championMap);

    const added = this.analyzeGames(details, summoner, championMap);
    // 新对局可能是别的模式或重开，不进入当前模式的报告，只更新“最新一局”标记
    if (!added.length) {
      return { at: Date.now(), latestGameId: newestGameId, report: cached.report };
    }

    const merged = mergeIncrementalGames(
      added,
      cached.report.games ?? [],
      this.options.recent,
    );
    const summary = summarize(merged, { level: summoner.summonerLevel });
    return {
      at: Date.now(),
      latestGameId: newestGameId,
      report: {
        ...cached.report,
        recent: summary,
        games: merged,
        rating: summary.rating,
        grade: summary.grade,
        labels: summary.labels,
        loading: false,
        error: undefined,
      },
    };
  }

  private buildBaseReport(
    member: ChampSelectMember,
    info: SummonerInfo | null,
    championMap: Map<number, ChampionSummary>,
    context?: GameContext,
  ): PlayerReport {
    const championId = effectiveChampionId(member);
    const puuid = info?.puuid ?? member.puuid;
    const cached = this.isKnownSelf(puuid)
      ? undefined
      : this.reportCache.get(
          reportCacheKey(member.summonerId, context, this.options.recent),
        )?.report;
    // 国服 LCU 的 displayName 常常是空字符串，真实名字只在 gameName 里
    const displayName =
      info?.displayName?.trim() ||
      info?.gameName ||
      `召唤师 ${member.summonerId}`;

    const base: PlayerReport = {
      summonerId: member.summonerId,
      puuid: info?.puuid ?? member.puuid,
      accountId: info?.accountId,
      displayName,
      tagLine: info?.tagLine,
      level: info?.summonerLevel,
      profileIconId: info?.profileIconId,
      position: member.assignedPosition,
      championId: championId || undefined,
      championName: championMap.get(championId)?.name,
      rating: cached?.rating ?? null,
      grade: cached?.grade,
      labels: cached?.labels ?? [],
      recent: cached?.recent,
      games: cached?.games,
      rank: cached?.rank,
      loading: true,
    };

    if (!info) {
      base.error = '无法读取召唤师信息';
      base.loading = false;
    }
    return base;
  }

  private async getSummoner(
    summonerId: number,
    force = false,
  ): Promise<SummonerInfo | null> {
    const cached = this.summonerCache.get(summonerId);
    if (!force && cached && Date.now() - cached.at < 24 * 60 * 60_000) return cached.info;
    if (!this.api) return cached?.info ?? null;

    let info: SummonerInfo | null = null;
    try {
      info = await this.api.getSummonerById(summonerId);
    } catch {
      info = null;
    }
    this.rememberSummoner(summonerId, { at: Date.now(), info });
    return info;
  }

  /** 游戏内只有 Riot ID，通过名字查询召唤师信息（含 puuid） */
  private async getSummonerByName(name: string, force = false): Promise<SummonerInfo | null> {
    if (!name) return null;
    const cached = this.summonerByNameCache.get(name);
    if (!force && cached && Date.now() - cached.at < 24 * 60 * 60_000) return cached.info;
    if (!this.api) {
      // 离线时先用历史存档按名字反查身份，再退回客户端缓存
      const archived = await findArchivedPlayerIdentity(name);
      if (archived) {
        const tagIndex = name.lastIndexOf('#');
        const info: SummonerInfo = {
          summonerId: archived.summonerId,
          puuid: archived.puuid,
          displayName: archived.displayName,
          gameName: tagIndex >= 0 ? name.slice(0, tagIndex) : name,
          tagLine: tagIndex >= 0 ? name.slice(tagIndex + 1) : undefined,
        };
        this.rememberSummonerByName(name, { at: Date.now(), info });
        return info;
      }
      return cached?.info ?? null;
    }

    let info: SummonerInfo | null = null;
    try {
      info = await this.api.getSummonerByName(name);
    } catch {
      info = null;
    }
    if (!info) {
      // 客户端接口偶尔查不到名字时，用存档兜底
      const archived = await findArchivedPlayerIdentity(name);
      if (archived) {
        const tagIndex = name.lastIndexOf('#');
        info = {
          summonerId: archived.summonerId,
          puuid: archived.puuid,
          displayName: archived.displayName,
          gameName: tagIndex >= 0 ? name.slice(0, tagIndex) : name,
          tagLine: tagIndex >= 0 ? name.slice(tagIndex + 1) : undefined,
        };
      }
    }
    this.rememberSummonerByName(name, { at: Date.now(), info });
    return info;
  }

  private async getRank(puuid: string, force = false): Promise<RankInfo | null> {
    const cached = this.rankCache.get(puuid);
    if (!force && cached && Date.now() - cached.at < 24 * 60 * 60_000) return cached.rank;
    if (!this.api) return cached?.rank ?? null;
    const rank = await this.api.getRankedStats(puuid);
    this.rememberRank(puuid, { at: Date.now(), rank });
    return rank;
  }

  /**
   * 客户端战绩服务偶尔只给很少几场，样本不足时用长期存档补齐。
   * 返回的 latestGameId 只用于判断缓存新鲜度，没有存档时为 0。
   */
  private async backfillWithArchive(
    games: AnalyzedGame[],
    puuid: string | undefined,
    context: GameContext | undefined,
    target: number,
  ): Promise<{ games: AnalyzedGame[]; latestGameId: number }> {
    const archived = await this.loadArchivedRecentGames(puuid, context, target + 5);
    if (!archived.length) return { games, latestGameId: 0 };
    const merged = mergeIncrementalGames(games, archived, target);
    logTag('match', `近期样本不足，已用历史存档补齐到 ${merged.length}/${target} 场`);
    return { games: merged, latestGameId: archived[0]?.gameId ?? 0 };
  }

  private async loadArchivedRecentGames(
    puuid: string | undefined,
    context: GameContext | undefined,
    limit: number,
  ): Promise<AnalyzedGame[]> {
    if (!puuid) return [];
    const hasContext = Boolean(context && (context.queueId !== undefined || context.mode));
    const group = hasContext ? currentQueueGroup(context?.queueId, context?.mode) : undefined;
    return getPlayerRecentAnalyzedGames(puuid, limit, { group }, this.selfPuuid);
  }

  private async loadRecentGames(
    summoner: SummonerInfo,
    context?: GameContext,
  ): Promise<{ games: RawGame[]; latestGameId: number }> {
    const api = this.api;
    if (!api) throw new HistoryUnavailableError('未连接客户端，无法读取历史战绩');
    const waitMs = this.historyRetryAt - Date.now();
    if (waitMs > 0) {
      throw new HistoryUnavailableError(
        `战绩服务暂时不可用，约 ${Math.ceil(waitMs / 1000)} 秒后自动重试`,
      );
    }

    const target = this.options.recent;
    const group = context ? currentQueueGroup(context.queueId, context.mode) : undefined;

    // 只拉摘要的列表接口很轻，详情才是大头。
    // 重开不算一场正常对局，所以要多取一些候选，保证筛掉重开后仍能凑满 target 场。
    const MAX_CANDIDATES = 100;
    let windowSize = Math.min(MAX_CANDIDATES, Math.max(target * 2, target + 10));

    // 国服只有 v1 products 一个可用入口，v3/account 路由会直接 404
    const fetchGames = async (count: number): Promise<RawGame[]> => {
      if (!summoner.puuid) return [];
      try {
        return await api.getMatchListByPuuid(summoner.puuid, count);
      } catch (error) {
        if (isHistoryBusy(error)) this.coolDownHistory();
        throw error;
      }
    };

    // 先按队列筛掉其它模式，避免为了 10 场大乱斗去请求几十场对局详情
    const sameMode = (list: RawGame[]): RawGame[] =>
      group
        ? list.filter((game) => gameQueueGroup(toNumber(game.queueId), 'UNKNOWN') === group)
        : list;
    // 列表概要里的时长足够判断绝大多数重开；详情阶段还会再确认一次
    const playable = (list: RawGame[]): RawGame[] =>
      sameMode(list).filter((game) => !isRemakeGame(game));

    let fetched: RawGame[] = [];
    let latestGameId = 0;

    for (;;) {
      let list: RawGame[];
      try {
        list = await fetchGames(windowSize);
      } catch (error) {
        if (!fetched.length) throw error;
        // 扩窗失败时沿用上一轮已经取到的候选
        list = fetched;
        windowSize = MAX_CANDIDATES;
      }
      fetched = list;
      if (!fetched.length) {
        throw new Error('没有读取到对局记录（可能隐藏了战绩，或为新号）');
      }
      this.historyBackoffMs = 0;
      this.historyRetryAt = 0;
      // 记录“最新一场”（任意模式），用于判断报告缓存是否还有效
      latestGameId = toNumber(fetched[0]?.gameId) || 0;

      // 列表已经取完或没有更多历史时，就不需要再扩窗
      const exhausted = fetched.length < windowSize || windowSize >= MAX_CANDIDATES;
      const candidates = playable(fetched);
      if (candidates.length < target && !exhausted) {
        windowSize = Math.min(MAX_CANDIDATES, windowSize * 3);
        continue;
      }

      const picked = candidates.slice(0, target);
      if (!picked.length) return { games: [], latestGameId };

      // 列表接口只给概要时（没有 10 人详情），再按 gameId 拉一次详情
      const detailed = await mapLimit(picked, 5, async (game) => {
        if (hasGameDetail(game)) return game;
        const gameId = toNumber(game.gameId);
        if (!gameId) return null;
        return this.getGameDetail(gameId);
      });

      const loaded = detailed
        .filter((game): game is RawGame => game !== null)
        .filter((game) => !isRemakeGame(game))
        .slice(0, target);
      if (loaded.length >= target || exhausted) {
        if (loaded.length) await archiveGames(loaded, await this.getChampionMap());
        return { games: loaded, latestGameId };
      }

      // 详情确认后又发现重开，继续扩大窗口补齐
      windowSize = Math.min(MAX_CANDIDATES, windowSize * 3);
    }
  }

  /** 战绩服务异常时指数退避：60s → 120s → 240s，封顶 5 分钟 */
  private coolDownHistory(): void {
    const now = Date.now();
    // 同一轮里多个玩家并发失败时只提升一次退避，避免直接跳到上限
    if (now < this.historyRetryAt) return;
    this.historyBackoffMs = this.historyBackoffMs
      ? Math.min(5 * 60_000, this.historyBackoffMs * 2)
      : 60_000;
    this.historyRetryAt = now + this.historyBackoffMs;
  }

  /** 只读取“最新一场”的 ID，非常轻量；用于判断报告缓存是否过期 */
  private async peekLatestGameId(puuid: string | undefined): Promise<number | undefined> {
    if (!puuid || !this.api) return undefined;
    try {
      const games = await this.api.getMatchListByPuuid(puuid, 1);
      const gameId = toNumber(games[0]?.gameId);
      return gameId > 0 ? gameId : undefined;
    } catch {
      // 接口暂时不可用时沿用旧缓存，避免因为一次失败把所有玩家都重算
      return undefined;
    }
  }

  private async getGameDetail(gameId: number): Promise<RawGame | null> {
    const cached = this.gameCache.get(gameId);
    const ttl = cached?.ttlMs ?? this.options.gameTtlMs;
    if (cached && Date.now() - cached.at < ttl) return cached.game;
    if (!this.api) return cached?.game ?? null;

    let game: RawGame | null = null;
    try {
      game = await this.api.getGame(gameId);
    } catch {
      game = null;
    }
    this.gameCache.set(gameId, {
      at: Date.now(),
      game,
      // 刚结束的对局可能还查不到详情，失败只短暂缓存，稍后重试
      ttlMs: game ? undefined : 30_000,
    });
    if (this.gameCache.size > 1200) {
      const oldest = [...this.gameCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.gameCache.delete(oldest[0]);
    }
    return game;
  }

  private async getChampionMap(force = false): Promise<Map<number, ChampionSummary>> {
    if (!force && this.championMap && Date.now() - this.championMapAt < 24 * 60 * 60_000) {
      return this.championMap;
    }
    if (!this.api) {
      this.championMap ??= new Map();
      return this.championMap;
    }
    try {
      this.championMap = await this.api.getChampionMap(force);
      this.championMapAt = Date.now();
      this.championMapDirty = true;
      this.scheduleSave();
    } catch {
      this.championMap ??= new Map();
    }
    return this.championMap;
  }

  /** 装备价格表：实时接口没有金币，用装备总价近似“经济” */
  private async getItemPrices(): Promise<Map<number, number>> {
    if (this.itemPrices && Date.now() - this.itemPricesAt < 24 * 60 * 60_000) {
      return this.itemPrices;
    }
    if (Date.now() < this.itemPriceRetryAt) return this.itemPrices ?? new Map();
    if (!this.api) return this.itemPrices ?? new Map();
    try {
      this.itemPrices = await this.api.getItemPrices();
      this.itemPricesAt = Date.now();
      this.itemPriceRetryAt = 0;
    } catch {
      // 读取失败时先按空表处理，1 分钟后再试
      this.itemPriceRetryAt = Date.now() + 60_000;
    }
    return this.itemPrices ?? new Map();
  }
}

function effectiveChampionId(member: ChampSelectMember): number {
  return member.championId || member.championPickIntent || 0;
}

/** 增量更新时用报告里的基础字段还原召唤师信息（不需要再查 LCU） */
function summonerFromBase(base: PlayerReport): SummonerInfo {
  return {
    summonerId: base.summonerId,
    puuid: base.puuid,
    accountId: base.accountId,
    gameName: base.displayName,
    tagLine: base.tagLine,
    summonerLevel: base.level,
  };
}

/** 原始对局是否属于当前统计组（增量更新时过滤掉别的模式） */
export function matchesGameContext(game: RawGame, context?: GameContext): boolean {
  if (!context || (context.queueId === undefined && !context.mode)) return true;
  const queueId = toNumber(game.queueId);
  const mode = modeFromQueue(queueId, game.gameMode);
  const group = currentQueueGroup(queueId, mode);
  return group === currentQueueGroup(context.queueId, context.mode);
}

/** 把新对局合进旧列表：去重、按时间倒序、只保留最近 N 场 */
export function mergeIncrementalGames(
  added: AnalyzedGame[],
  previous: AnalyzedGame[],
  recent: number,
): AnalyzedGame[] {
  return [...added, ...previous]
    .filter(
      (game, index, all) =>
        all.findIndex((item) => item.gameId === game.gameId) === index,
    )
    .sort((a, b) => b.gameCreation - a.gameCreation)
    .slice(0, recent);
}

function reportCacheKey(
  summonerId: number,
  context: GameContext | undefined,
  recent: number,
): string {
  const group = context ? currentQueueGroup(context.queueId, context.mode) : 'all';
  return `${REPORT_CACHE_VERSION}:${summonerId}:${group}:${recent}`;
}

function contextLabel(context?: GameContext): string {
  if (!context) return '近期对局';
  return queueGroupName(currentQueueGroup(context.queueId, context.mode), context.queueId);
}

/** 战绩服务整体不可用：可能是真实 5xx，也可能正处于退避期 */
class HistoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryUnavailableError';
  }
}

function isHistoryBusy(error: unknown): boolean {
  if (error instanceof HistoryUnavailableError) return true;
  return (
    error instanceof LcuError &&
    [429, 500, 502, 503, 504].includes(error.status)
  );
}

function historyErrorMessage(error: unknown): string {
  if (!isHistoryBusy(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return `读取战绩失败：${truncate(message, 120)}`;
  }
  if (error instanceof HistoryUnavailableError) return error.message;
  const status = (error as LcuError).status;
  return `战绩服务暂时不可用（HTTP ${status}，腾讯侧超时），稍后自动重试`;
}

/** 给单个玩家的近期对局补上“坑 / 逃跑”标签（从该玩家视角） */
function withMatchFlags(
  rawGame: RawGame,
  analyzed: AnalyzedGame,
  championMap: Map<number, ChampionSummary>,
  puuid: string,
  scores?: Map<number, number>,
): AnalyzedGame {
  const identity = (rawGame.participantIdentities ?? []).find(
    (item) => item.player?.puuid === puuid,
  );
  const rawId = identity?.participantId;
  const participantId = rawId === undefined ? undefined : toNumber(rawId);
  const flagTags = gameFlagTags(
    gameFlags(rawGame, participantId, championMap, scores),
  );
  const bestTags =
    scores && !isRemakeGame(rawGame)
      ? matchBestTags(rawGame, scores)
      : new Map<number, string>();
  const bestTag = participantId === undefined ? undefined : bestTags.get(participantId);
  const tags = [
    ...new Set([
      ...(analyzed.tags ?? []),
      ...flagTags,
      ...(bestTag ? [bestTag] : []),
    ]),
  ];
  const rank =
    scores && participantId !== undefined ? scoreRankOf(scores, participantId) : undefined;
  if (!tags.length && !rank) return analyzed;
  return {
    ...analyzed,
    ...(rank ? { rank: rank.rank, rankTotal: rank.total } : {}),
    tags,
  };
}

/** 在整场评分表里算某位玩家（participantId）的名次；同分并列 */
function scoreRankOf(
  scores: Map<number, number>,
  participantId: number,
): { rank: number; total: number } | undefined {
  const selfScore = scores.get(participantId);
  if (typeof selfScore !== 'number' || !Number.isFinite(selfScore)) return undefined;
  const values = [...scores.values()].filter((score) => Number.isFinite(score));
  if (values.length < 2) return undefined;
  return { rank: 1 + values.filter((score) => score > selfScore).length, total: values.length };
}

/** 只保留当前队列/模式的历史对局 */
function filterByContext(games: AnalyzedGame[], context?: GameContext): AnalyzedGame[] {
  if (!context || (context.queueId === undefined && !context.mode)) return games;
  const group = currentQueueGroup(context.queueId, context.mode);
  return games.filter((game) => gameQueueGroup(game.queueId, game.position) === group);
}

function hasGameDetail(game: RawGame): boolean {
  const participants = game.participants;
  const identities = game.participantIdentities;
  // 战绩列表接口只返回“当前玩家”的概况（1 人），不能用来算伤害占比/参团
  if (!Array.isArray(participants) || participants.length < 2) return false;
  if (!Array.isArray(identities) || identities.length < 2) return false;
  return participants.some((participant) => participant.stats && 'kills' in participant.stats);
}

function liveName(player: LiveGamePlayer): string {
  return player.riotId || player.summonerName || '';
}

function stripTag(name: string): string {
  return name.split('#')[0]?.trim() ?? '';
}

function liveStats(
  player: LiveGamePlayer,
  context?: {
    teamKills?: number;
    gameMinutes?: number;
    itemPrices?: Map<number, number>;
  },
): LiveStats {
  const kills = toNumber(player.scores?.kills);
  const deaths = toNumber(player.scores?.deaths);
  const assists = toNumber(player.scores?.assists);
  const cs = toNumber(player.scores?.creepScore);
  const gameMinutes =
    context?.gameMinutes && context.gameMinutes > 0.5 ? context.gameMinutes : 0;
  const perMin = (value: number): number | undefined =>
    gameMinutes > 0 ? round(value / gameMinutes, 2) : undefined;

  const teamKills = context?.teamKills ?? 0;
  const killParticipation =
    teamKills > 0
      ? round(Math.min(1, (kills + assists) / teamKills), 3)
      : undefined;

  const items = liveItemIds(player.items);
  const prices = context?.itemPrices;
  const gold =
    prices && items.length
      ? items.reduce((sum, itemId) => sum + (prices.get(itemId) ?? 0), 0)
      : undefined;
  const wardScore =
    typeof player.scores?.wardScore === 'number' ? player.scores.wardScore : undefined;
  const spells = [
    player.summonerSpells?.summonerSpellOne?.displayName,
    player.summonerSpells?.summonerSpellTwo?.displayName,
  ].filter((name): name is string => Boolean(name));
  const runeParts = [
    player.runes?.keystone?.displayName,
    player.runes?.primaryRuneTree?.displayName,
  ].filter((name): name is string => Boolean(name));
  const respawnTimer = toNumber(player.respawnTimer);
  const active = player.active;
  const stats = active?.championStats;
  const abilities = active?.abilities
    ? ['Q', 'W', 'E', 'R'].flatMap((key) => {
        const ability = active.abilities?.[key];
        const level = toNumber(ability?.abilityLevel);
        return level > 0 ? [{ key, name: ability?.displayName, level }] : [];
      })
    : undefined;

  return {
    kills,
    deaths,
    assists,
    cs,
    wardScore,
    championLevel: player.level,
    isDead: player.isDead,
    gameMinutes: gameMinutes > 0 ? round(gameMinutes, 2) : undefined,
    teamKills: teamKills || undefined,
    killParticipation,
    gold,
    kda: round((kills + assists) / Math.max(1, deaths), 2),
    csPerMin: perMin(cs),
    goldPerMin: gold === undefined ? undefined : perMin(gold),
    visionPerMin: wardScore === undefined ? undefined : perMin(wardScore),
    items: items.length ? items : undefined,
    summonerSpells: spells.length ? spells : undefined,
    runes: runeParts.length ? runeParts.join(' / ') : undefined,
    respawnTimer: respawnTimer > 0 ? respawnTimer : undefined,
    ...(active
      ? {
          currentGold: toNumber(active.currentGold),
          health: toNumber(stats?.currentHealth),
          maxHealth: toNumber(stats?.maxHealth),
          resourceValue: toNumber(stats?.resourceValue),
          resourceMax: toNumber(stats?.resourceMax),
          resourceType: stats?.resourceType,
          attackDamage: toNumber(stats?.attackDamage),
          abilityPower: toNumber(stats?.abilityPower),
          armor: toNumber(stats?.armor),
          magicResist: toNumber(stats?.magicResist),
          moveSpeed: toNumber(stats?.moveSpeed),
          attackSpeed: toNumber(stats?.attackSpeed),
          abilityHaste: toNumber(stats?.abilityHaste),
          critChance: toNumber(stats?.critChance),
        }
      : {}),
    abilities: abilities?.length ? abilities : undefined,
  };
}

export function percentage(value: number | undefined): string {
  if (value === undefined || Number.isNaN(value)) return '-';
  return `${round(value * 100, 0)}%`;
}

/**
 * 旧报告缓存里的 recent 可能还没有平均排名（新字段上线前写入的），
 * 但 games 里已经带着每局名次，这里按当前战绩补算一次，避免必须等下一局才显示。
 */
function withRecentAvgRank(report: PlayerReport): PlayerReport {
  const recent = report.recent;
  const games = report.games ?? [];
  if (!recent || !games.length) return report;
  const { avgRank, avgRankGames } = averageGameRank(games);
  if (recent.avgRank === avgRank && recent.avgRankGames === avgRankGames) return report;
  return {
    ...report,
    recent: { ...recent, avgRank, avgRankGames },
  };
}

/** 忽略每轮都会变化的实时数据，只比较战绩相关内容，用来判断是否需要推送新一帧 */
function reportSignature(report: PlayerReport): string {
  return JSON.stringify({ ...report, live: undefined });
}
