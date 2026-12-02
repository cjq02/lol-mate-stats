import type {
  PlayerReport,
  RawGame,
  RawParticipant,
  SurrenderRisk,
  SurrenderSuspect,
  SurrenderWarning,
} from '../types.js';
import { toNumber } from '../util.js';

export type { SurrenderRisk, SurrenderSuspect, SurrenderWarning } from '../types.js';

/**
 * “优势投降”特征阈值：集中定义，避免评分、提示词和界面各自写死。
 * 只做数据推断，不是官方判定，也不会改写评分或坑指数。
 */
export const SURRENDER_THRESHOLDS = {
  /** 结算经济领先 3% 以上算优势 */
  goldLeadRatio: 1.03,
  /** 人头领先 2 个以上也算优势 */
  killLead: 2,
  /** 至少 2 场优势投降才算持续特征 */
  minAheadGames: 2,
  /** 当前连败至少 3 场 */
  minLossStreak: 3,
  /** 投降场次占失败场次的比例下限 */
  minSurrenderRatio: 0.4,
  /** 3 场优势投降直接算强特征 */
  strongAheadGames: 3,
} as const;

export interface GameSurrenderInfo {
  /** 玩家所在队伍以普通投降告负；early surrender（重开）不算 */
  surrendered: boolean;
  /** 投降时己方经济或人头领先 */
  ahead: boolean;
}

export interface TeamTotals {
  teamGold: number;
  enemyGold: number;
  teamKills: number;
  enemyKills: number;
}

function isFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function teamTotalsOf(game: RawGame, teamId: number): TeamTotals {
  const totals: TeamTotals = {
    teamGold: 0,
    enemyGold: 0,
    teamKills: 0,
    enemyKills: 0,
  };
  for (const participant of game.participants ?? []) {
    const stats = participant.stats ?? {};
    const gold = toNumber(stats.goldEarned);
    const kills = toNumber(stats.kills);
    if (toNumber(participant.teamId) === teamId) {
      totals.teamGold += gold;
      totals.teamKills += kills;
    } else {
      totals.enemyGold += gold;
      totals.enemyKills += kills;
    }
  }
  return totals;
}

/**
 * 判断单局是否是“领先时主动投降”。
 *
 * 结算接口会给负方玩家写 `gameEndedInSurrender`；重开用的是
 * `gameEndedInEarlySurrender`，两者要分开，避免把 5 分钟重开当成故意投降。
 * 是否领先用结算时的双方总经济 / 总人头推断：投降即结束，终局数据就是投降那一刻的状态。
 */
export function gameSurrenderInfo(
  game: RawGame,
  participant: RawParticipant,
  totals?: TeamTotals,
): GameSurrenderInfo {
  const teamId = toNumber(participant.teamId);
  const stats = participant.stats ?? {};
  // 赢的一方、重开，或者队伍信息缺失，都不算
  if (
    stats.win === true ||
    stats.win === 1 ||
    isFlag(stats.gameEndedInEarlySurrender) ||
    !teamId
  ) {
    return { surrendered: false, ahead: false };
  }

  const teammates = (game.participants ?? []).filter(
    (item) => toNumber(item.teamId) === teamId,
  );
  if (!teammates.some((item) => isFlag(item.stats?.gameEndedInSurrender))) {
    return { surrendered: false, ahead: false };
  }

  const t = totals ?? teamTotalsOf(game, teamId);
  const goldAhead =
    t.enemyGold > 0 && t.teamGold >= t.enemyGold * SURRENDER_THRESHOLDS.goldLeadRatio;
  const killAhead = t.teamKills >= t.enemyKills + SURRENDER_THRESHOLDS.killLead;
  return { surrendered: true, ahead: goldAhead || killAhead };
}

/** 从近期战绩汇总优势投降特征；没有投降记录时不返回，避免给正常玩家贴标签 */
export function surrenderRiskOf(
  report: Pick<PlayerReport, 'games'>,
): SurrenderRisk | undefined {
  const games = [...(report.games ?? [])]
    .sort((a, b) => b.gameCreation - a.gameCreation)
    .filter((game) => !game.tags?.includes('重开'));
  if (!games.length) return undefined;

  const losses = games.filter((game) => !game.win).length;
  const surrenderLosses = games.filter((game) => game.surrendered).length;
  const aheadSurrenders = games.filter(
    (game) => game.surrendered && game.aheadAtSurrender,
  ).length;
  let lossStreak = 0;
  for (const game of games) {
    if (game.win) break;
    lossStreak += 1;
  }
  if (!surrenderLosses) return undefined;

  return {
    games: games.length,
    losses,
    surrenderLosses,
    aheadSurrenders,
    lossStreak,
    surrenderRatio: losses > 0 ? surrenderLosses / losses : 0,
  };
}

/** 是否达到“反复优势投降 + 连败”的提醒门槛 */
export function isSurrenderSuspect(risk: SurrenderRisk): boolean {
  const t = SURRENDER_THRESHOLDS;
  if (risk.aheadSurrenders >= t.strongAheadGames) return true;
  return (
    risk.aheadSurrenders >= t.minAheadGames &&
    risk.lossStreak >= t.minLossStreak &&
    risk.surrenderRatio >= t.minSurrenderRatio
  );
}

/**
 * 从我方 5 人里找出反复“优势投降 + 连败”的队友，生成醒目的避坑提示。
 * 本人会被排除：提醒的是“另外 4 人”这类同队队友，而不是自我检讨。
 */
export function detectSurrenderWarning(
  reports: PlayerReport[],
  localPlayer?: { summonerId?: number; displayName?: string },
): SurrenderWarning | undefined {
  const suspects: SurrenderSuspect[] = [];
  for (const report of reports) {
    if (report.isEnemy) continue;
    const isLocal = localPlayer?.summonerId
      ? report.summonerId === localPlayer.summonerId
      : Boolean(localPlayer?.displayName && report.displayName === localPlayer.displayName);
    if (isLocal) continue;

    const risk = report.surrenderRisk ?? surrenderRiskOf(report);
    if (!risk || !isSurrenderSuspect(risk)) continue;
    suspects.push({
      summonerId: report.summonerId,
      puuid: report.puuid,
      name: report.displayName,
      premadeSize: report.premadeSize,
      premadeSource: report.premadeSource,
      ...risk,
    });
  }
  if (!suspects.length) return undefined;

  const groupSize = Math.max(0, ...suspects.map((item) => item.premadeSize ?? 0));
  const grouped = suspects.length >= 2 && groupSize >= 2;
  const strongest = Math.max(...suspects.map((item) => item.aheadSurrenders));
  const level: SurrenderWarning['level'] =
    grouped || strongest >= SURRENDER_THRESHOLDS.strongAheadGames ? 'high' : 'medium';
  const names = suspects.map((item) => item.name).join('、');
  const aheadTotal = suspects.reduce((sum, item) => sum + item.aheadSurrenders, 0);
  const maxStreak = Math.max(...suspects.map((item) => item.lossStreak));
  const games = suspects[0]?.games ?? 0;

  return {
    level,
    title: grouped
      ? `警惕：${suspects.length} 人开黑车队疑似「优势投降」`
      : '警惕：队友近期多次「优势投降」',
    detail: `${names} 最近 ${games} 场里有 ${aheadTotal} 场在领先时主动投降，当前最多 ${maxStreak} 连败；建议避开这组队友，别把胜负押在他们身上。`,
    suspects,
    groupSize: grouped ? groupSize : undefined,
  };
}
