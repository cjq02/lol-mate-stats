import assert from 'node:assert/strict';
import type {
  AnalyzedGame,
  GameTimeline,
  Lane,
  MatchDetail,
  MatchTimeline,
  PlayerReport,
  RawGame,
  Snapshot,
} from '../types.js';
import { analyzeGame, detectLane, matchBestTags, parseGameTimeline } from './analyze.js';
import { liveItemIds } from '../lcu/live.js';
import { buildAnalysisMessages, buildChampSelectAnalysisMessages, buildLiveAnalysisMessages, buildLiveFollowUpMessages } from '../ai.js';
import { afkParticipantIds, afkScoreboardIndexes, badLevelLabel, badLevelOfScore, gameFlagTags, isRemakeGame, worseBadLevel } from './flags.js';
import { AFK_IDLE_VETO_SECONDS, AFK_STATIONARY_SECONDS, AFK_SCORE_CAP, AFK_TOTAL_IDLE_SECONDS, PROFILES, capAfkScores, compareBaseline, gameTags, isAfkLike, isAfkLikeRelative, isOutputTankPlaystyle, killDeathAdjustments, negativeKdaValue, percentileScores, performanceScore, resolveMatchRoles, roleProfileWeights, roleScoreWeights, scoreAdjustments, scoreMatch, summarize } from './rating.js';
import { currentQueueGroup, gameQueueGroup, modeFromQueue, queueGroupName, queueName } from './constants.js';
import { endOfGameToRawGame } from './eog.js';
import { matchesGameContext, mergeIncrementalGames } from './collector.js';
import { buildAramChampionPlaceholders } from '../watcher.js';
import {
  attachTypeChampions,
  buildChampionRadar,
  buildTypeRadar,
  championTypeKey,
  summarizeChampionItems,
  summarizeTimeStats,
  type TypeRadarSample,
} from './time-stats.js';
import { championProficiency } from './proficiency.js';
import {
  CHAMPION_RANGE_SCOPES,
  CHAMPION_RECENT_APPEARANCES,
  DEFAULT_OVERALL_RANGE_SCOPE,
  DEFAULT_PLAYER_RANGE_SCOPE,
  overallAppearanceRange,
  parseChampionRangeScope,
  rankGameScores,
} from './archive.js';
import { championRole, championRoleProfile } from './champion-roles.js';
import type { ChampionClass } from './champion-roles.js';
import {
  classifyPatchDirection,
  championSectionHtml,
  normalizePatchVersion,
  parseChampionPatchSection,
  parsePatchVersionSlugs,
  patchSlugFromVersion,
  patchVersionFromSlug,
  translatePatchLabel,
} from './patch-notes.js';
import { premadeSizesByPuuid, premadeSizesFromGames } from './premade.js';
import {
  detectSurrenderWarning,
  gameSurrenderInfo,
  isSurrenderSuspect,
  surrenderRiskOf,
} from './surrender.js';
import { buildLiveTimeline } from './live-timeline.js';
import { estimateRespawnMs, parseMatchTimeline } from './timeline.js';
import {
  decodeTimelinePayload,
  encodeTimelinePayload,
  encodeTimelinePayloadAsText,
  isCompressedTimelinePayload,
} from './timeline-codec.js';
import { isNewFinishedGame } from '../watcher.js';

let passed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (error) {
    console.error(`  ✘ ${name}`);
    throw error;
  }
}

interface GameOverrides {
  win?: boolean;
  kills?: number;
  deaths?: number;
  assists?: number;
  damage?: number;
  damageShare?: number;
  tankShare?: number;
  killParticipation?: number;
  csPerMin?: number;
  visionPerMin?: number;
  durationMin?: number;
  position?: Lane;
  queueId?: number;
  championId?: number;
  gameCreation?: number;
  heal?: number;
  timeline?: GameTimeline;
  score?: number;
  surrendered?: boolean;
  aheadAtSurrender?: boolean;
}

function makeGame(index: number, lane: Lane, overrides: GameOverrides = {}): AnalyzedGame {
  const durationMin = overrides.durationMin ?? 30;
  const kills = overrides.kills ?? 6;
  const deaths = overrides.deaths ?? 3;
  const assists = overrides.assists ?? 8;
  const win = overrides.win ?? true;
  const damage = overrides.damage ?? 27_000;
  const damageShare = overrides.damageShare ?? 0.3;
  const damagePerMin = damage / durationMin;
  const killParticipation = overrides.killParticipation ?? 0.65;
  const csPerMin = overrides.csPerMin ?? 7;
  const visionPerMin = overrides.visionPerMin ?? 1;
  const tankShare = overrides.tankShare ?? 0.16;
  const kda = (kills + assists) / Math.max(1, deaths);
  const queueId = overrides.queueId ?? 420;

  return {
    gameId: 1000 + index,
    queueId,
    queueName: queueId === 450 ? '极地大乱斗' : '单双排',
    gameCreation: overrides.gameCreation ?? Date.now() - index * 3_600_000,
    durationMin,
    championId: overrides.championId ?? 103,
    championName: '九尾妖狐',
    win,
    kills,
    deaths,
    assists,
    kda: Math.round(kda * 100) / 100,
    cs: Math.round(csPerMin * durationMin),
    csPerMin,
    gold: 12_000,
    damage,
    heal: overrides.heal ?? 4_000,
    damageShare,
    damagePerMin: Math.round(damagePerMin),
    tankShare,
    killParticipation,
    visionScore: Math.round(visionPerMin * durationMin),
    visionPerMin,
    position: overrides.position ?? lane,
    score:
      overrides.score ??
      performanceScore(
        {
          kda,
          damageShare,
          damagePerMin,
          tankShare,
          killParticipation,
          csPerMin,
          visionPerMin,
          win,
        },
        overrides.position ?? lane,
      ),
    tags: [],
    timeline: overrides.timeline,
    surrendered: overrides.surrendered,
    aheadAtSurrender: overrides.aheadAtSurrender,
  };
}

console.log('rating');
test('各位置权重之和为 1', () => {
  for (const [lane, profile] of Object.entries(PROFILES)) {
    const sum = Object.values(profile.weight).reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `${lane} 权重之和为 ${sum}`);
  }
});

test('正常中单玩家：评分正常、坑指数低', () => {
  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', { win: index < 7 }),
  );
  const summary = summarize(games, { level: 300 });
  assert.ok(summary.rating >= 60, `rating=${summary.rating}`);
  assert.ok(summary.risk.score <= 25, `risk=${summary.risk.score}`);
  assert.ok(!summary.labels.includes('很坑'));
});

test('新手菜鸟：伤害只有几 K、补刀低、死亡多 → 判为坑', () => {
  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', {
      win: index === 0,
      kills: 2,
      deaths: 9,
      assists: 3,
      damage: 4_000,
      damageShare: 0.08,
      killParticipation: 0.35,
      csPerMin: 2,
      visionPerMin: 0.25,
    }),
  );
  const summary = summarize(games, { level: 22 });
  assert.equal(summary.risk.level, 'severe', `risk=${summary.risk.score}`);
  assert.ok(summary.risk.score >= 65, `risk=${summary.risk.score}`);
  assert.ok(summary.labels.includes('很坑'), summary.labels.join(','));
  assert.ok(summary.labels.includes('疑似新手'), summary.labels.join(','));
  assert.equal(summary.risk.newbie, true);
  assert.ok(summary.avgDamagePerMin < 200);
  assert.ok(summary.rating < 50, `rating=${summary.rating}`);
});

test('重开不计入胜率和场次', () => {
  const games = Array.from({ length: 4 }, (_, index) =>
    makeGame(index, 'MID', { win: index !== 0 && index !== 3 }),
  );
  games[0]!.tags = ['重开'];
  const summary = summarize(games);
  assert.equal(summary.games, 3);
  assert.equal(summary.wins, 2);
  assert.equal(summary.losses, 1);
  assert.ok(Math.abs(summary.winRate - 2 / 3) < 1e-9, `winRate=${summary.winRate}`);
  assert.equal(summary.streak?.type, 'win');
  assert.equal(summary.streak?.count, 2);
  assert.equal(summary.topChampions[0]?.games, 3);
});

test('样本不足时坑指数会被限制', () => {
  const games = Array.from({ length: 2 }, (_, index) =>
    makeGame(index, 'MID', {
      kills: 1,
      deaths: 10,
      assists: 1,
      damage: 3_000,
      damageShare: 0.06,
      killParticipation: 0.2,
      csPerMin: 1.5,
      visionPerMin: 0.1,
    }),
  );
  const summary = summarize(games, { level: 18 });
  assert.ok(summary.risk.score <= 45, `risk=${summary.risk.score}`);
  assert.ok(summary.labels.includes('样本较少'));
});

test('近期对局权重更高', () => {
  const recentGood = Array.from({ length: 5 }, (_, index) =>
    makeGame(index, 'MID', { win: true }),
  );
  const olderBad = Array.from({ length: 5 }, (_, index) =>
    makeGame(index + 5, 'MID', {
      win: false,
      kills: 2,
      deaths: 8,
      assists: 2,
      damage: 8_000,
      damageShare: 0.12,
      killParticipation: 0.3,
      csPerMin: 3,
      visionPerMin: 0.3,
    }),
  );
  const summary = summarize([...recentGood, ...olderBad]);
  const plainAverage =
    [...recentGood, ...olderBad].reduce((sum, game) => sum + game.score, 0) / 10;
  assert.ok(summary.rating > plainAverage, `${summary.rating} <= ${plainAverage}`);
});

test('辅助不按补刀判断坑', () => {
  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'SUPPORT', {
      kills: 1,
      deaths: 5,
      assists: 18,
      win: index < 6,
      damage: 9_000,
      damageShare: 0.1,
      killParticipation: 0.65,
      csPerMin: 1.2,
      visionPerMin: 1.8,
      position: 'SUPPORT',
    }),
  );
  const summary = summarize(games, { level: 200 });
  assert.ok(summary.risk.reasons.every((reason) => !reason.startsWith('分均补刀')));
  assert.ok(summary.risk.score < 45, `risk=${summary.risk.score}`);
});

console.log('analyze');
test('解析 LCU 对局：位置、分均伤害、参团、伤害占比', () => {
  const game: RawGame = {
    gameId: 42,
    gameCreation: 1_700_000_000_000,
    gameDuration: 1_800,
    queueId: 420,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        timeline: { lane: 'MIDDLE', role: 'SOLO' },
        stats: {
          kills: 5,
          deaths: 2,
          assists: 7,
          win: true,
          totalDamageDealtToChampions: 20_000,
          totalDamageTaken: 15_000,
          visionScore: 25,
          totalMinionsKilled: 180,
          neutralMinionsKilled: 10,
          goldEarned: 12_000,
        },
      },
      {
        participantId: 2,
        teamId: 100,
        championId: 64,
        timeline: { lane: 'JUNGLE', role: 'NONE' },
        stats: {
          kills: 8,
          deaths: 3,
          assists: 5,
          win: true,
          totalDamageDealtToChampions: 10_000,
          totalDamageTaken: 20_000,
          visionScore: 30,
          totalMinionsKilled: 90,
          neutralMinionsKilled: 40,
          goldEarned: 11_000,
        },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'p1', summonerId: 1 } },
      { participantId: 2, player: { puuid: 'p2', summonerId: 2 } },
    ],
  };

  const championMap = new Map([[103, { id: 103, name: '九尾妖狐', alias: 'Ahri' }]]);
  const analyzed = analyzeGame(game, { puuid: 'p1', summonerId: 1 }, championMap);
  assert.ok(analyzed);
  assert.equal(analyzed.position, 'MID');
  assert.equal(analyzed.championName, '九尾妖狐');
  assert.equal(analyzed.win, true);
  assert.equal(analyzed.damagePerMin, Math.round(20_000 / 30));
  assert.ok(Math.abs(analyzed.killParticipation - 12 / 13) < 0.01);
  assert.ok(Math.abs(analyzed.damageShare - 2 / 3) < 0.01);
});

test('识别大乱斗与竞技场', () => {
  const participant = { teamId: 100, timeline: { lane: 'BOTTOM', role: 'SOLO' } };
  assert.equal(detectLane({ queueId: 450, gameMode: 'ARAM' }, participant), 'ARAM');
  assert.equal(detectLane({ queueId: 1700, gameMode: 'CHERRY' }, participant), 'ARENA');
});

test('大乱斗不参考视野', () => {
  const noVision = makeGame(0, 'ARAM', { position: 'ARAM', visionPerMin: 0 });
  const highVision = makeGame(1, 'ARAM', { position: 'ARAM', visionPerMin: 2 });
  assert.equal(noVision.score, highVision.score);

  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'ARAM', { position: 'ARAM', visionPerMin: 0, win: index < 6 }),
  );
  const summary = summarize(games);
  assert.ok(!summary.labels.includes('视野偏弱'), summary.labels.join(','));
  assert.ok(!summary.labels.includes('视野大师'), summary.labels.join(','));
  assert.equal(isAfkLike(games[0]!), false);
});

test('大乱斗不因死亡多打超鬼/容易暴毙标签', () => {
  const aramTags = gameTags({
    win: false,
    score: 40,
    deaths: 12,
    kda: 1,
    damageShare: 0.2,
    position: 'ARAM',
  });
  assert.ok(!aramTags.includes('超鬼'), aramTags.join(','));

  const srTags = gameTags({
    win: false,
    score: 40,
    deaths: 12,
    kda: 1,
    damageShare: 0.2,
    position: 'MID',
  });
  assert.ok(srTags.includes('超鬼'), srTags.join(','));

  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'ARAM', { position: 'ARAM', deaths: 10, win: index < 5 }),
  );
  const summary = summarize(games);
  assert.ok(!summary.labels.includes('容易暴毙'), summary.labels.join(','));
});

test('单场标签：超神/零死/助攻/伤害/肉盾', () => {
  const base = {
    win: false,
    score: 50,
    kills: 3,
    deaths: 3,
    assists: 5,
    kda: 2,
    damageShare: 0.2,
    position: 'MID' as Lane,
  };
  assert.ok(gameTags({ ...base, largestKillingSpree: 8 }).includes('超神'));
  assert.ok(gameTags({ ...base, deaths: 0, kills: 8, assists: 2 }).includes('零死'));
  assert.ok(gameTags({ ...base, assists: 20 }).includes('助攻机器'));
  assert.ok(gameTags({ ...base, damageShare: 0.36 }).includes('伤害爆炸'));
  assert.ok(gameTags({ ...base, tankShare: 0.36 }).includes('肉盾'));
});

test('单场标签：多杀/一血/补刀/拆塔/时长', () => {
  const base = {
    win: false,
    score: 50,
    kills: 3,
    deaths: 3,
    assists: 5,
    kda: 2,
    damageShare: 0.2,
    position: 'MID' as Lane,
  };
  assert.ok(gameTags({ ...base, pentaKills: 1 }).includes('五杀'));
  assert.ok(gameTags({ ...base, quadraKills: 1 }).includes('四杀'));
  assert.ok(gameTags({ ...base, firstBloodKill: true }).includes('一血'));
  assert.ok(gameTags({ ...base, csPerMin: 9.2 }).includes('补刀怪'));
  assert.ok(gameTags({ ...base, turretKills: 5 }).includes('拆塔工'));
  assert.ok(gameTags({ ...base, win: true, score: 60, durationMin: 18 }).includes('速推局'));
  assert.ok(gameTags({ ...base, durationMin: 42 }).includes('膀胱局'));
});

test('大乱斗单场标签', () => {
  const base = {
    win: false,
    score: 50,
    kills: 10,
    deaths: 12,
    assists: 12,
    kda: 2,
    damageShare: 0.25,
    position: 'ARAM' as Lane,
  };
  assert.ok(
    gameTags({ ...base, damageShare: 0.35, damagePerMin: 1200 }).includes('乱斗炮台'),
  );
  assert.ok(gameTags({ ...base, killParticipation: 0.6 }).includes('乱斗敢死队'));
  assert.ok(gameTags({ ...base, totalHeal: 8000 }).includes('乱斗奶妈'));
});

test('大乱斗不判断英雄池', () => {
  const games = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', { championId: 100 + index }),
  );
  const summary = summarize(games);
  assert.ok(summary.labels.includes('英雄海'), summary.labels.join(','));

  const aramGames = games.map((_, index) =>
    makeGame(index, 'ARAM', { position: 'ARAM', queueId: 450, championId: 100 + index }),
  );
  const aramSummary = summarize(aramGames);
  assert.ok(!aramSummary.labels.includes('英雄海'), aramSummary.labels.join(','));
  assert.ok(!aramSummary.labels.includes('英雄勺'), aramSummary.labels.join(','));
});

test('近期标签：绝活哥与空砍群主', () => {
  const oneTrick = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', { win: index < 8 }),
  );
  assert.ok(summarize(oneTrick).labels.includes('绝活哥'));

  const emptyStats = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', {
      win: index < 4,
      damage: 42_000,
      damageShare: 0.38,
      killParticipation: 0.55,
    }),
  );
  assert.ok(summarize(emptyStats).labels.includes('空砍群主'));
});

test('近期标签：状态回升/稳健/专精', () => {
  const comeback = [
    ...Array.from({ length: 5 }, (_, index) =>
      makeGame(index, 'MID', {
        win: true,
        damage: 40_000,
        damageShare: 0.4,
        killParticipation: 0.7,
        csPerMin: 8,
      }),
    ),
    ...Array.from({ length: 5 }, (_, index) =>
      makeGame(index + 5, 'MID', {
        win: false,
        kills: 1,
        deaths: 8,
        assists: 2,
        damage: 6_000,
        damageShare: 0.08,
        killParticipation: 0.3,
        csPerMin: 3,
        visionPerMin: 0.3,
      }),
    ),
  ];
  assert.ok(summarize(comeback).labels.includes('状态回升'));

  const steady = Array.from({ length: 10 }, (_, index) =>
    makeGame(index, 'MID', { deaths: 2 }),
  );
  const steadyLabels = summarize(steady).labels;
  assert.ok(steadyLabels.includes('稳健'), steadyLabels.join(','));
  assert.ok(steadyLabels.includes('专精中单'), steadyLabels.join(','));
});

test('识别疑似挂机对局并打标签', () => {
  const afk = Array.from({ length: 3 }, (_, index) =>
    makeGame(index, 'MID', {
      kills: 0,
      deaths: 0,
      assists: 0,
      damage: 0,
      damageShare: 0,
      killParticipation: 0,
      csPerMin: 0.2,
      visionPerMin: 0,
      durationMin: 20,
    }),
  );
  const normal = Array.from({ length: 7 }, (_, index) => makeGame(index + 3, 'MID', {}));
  const summary = summarize([...afk, ...normal]);
  assert.equal(isAfkLike(afk[0]!), true);
  assert.equal(isAfkLike(normal[0]!), false);
  assert.equal(summary.afkGames, 3);
  assert.ok(summary.labels.includes('常挂机'), summary.labels.join(','));
});

test('队列/模式分组', () => {
  assert.equal(modeFromQueue(450, 'ARAM'), 'ARAM');
  assert.equal(modeFromQueue(1700, 'CHERRY'), 'ARENA');
  assert.equal(modeFromQueue(420, 'CLASSIC'), 'SR');
  assert.equal(currentQueueGroup(420, 'SR'), 'solo');
  assert.equal(currentQueueGroup(440, 'SR'), 'flex');
  assert.equal(currentQueueGroup(450, 'ARAM'), 'aram');
  assert.equal(gameQueueGroup(450, 'ARAM'), 'aram');
  assert.equal(gameQueueGroup(420, 'MID'), 'solo');
  assert.equal(queueName(890), '人机（中等）');
  assert.equal(queueName(480), '快速模式');
  assert.equal(queueName(3140), '训练模式');
  assert.equal(queueGroupName('ranked'), '排位');
  assert.equal(queueGroupName('bot'), '人机');
  assert.equal(queueGroupName('swift'), '快速模式');
  assert.equal(queueGroupName('practice'), '训练模式');
});

test('单场坑的程度分档', () => {
  assert.equal(badLevelOfScore(35), undefined);
  assert.equal(badLevelOfScore(30), undefined);
  assert.equal(badLevelOfScore(29.9), 'mild');
  assert.equal(badLevelOfScore(25), 'mild');
  assert.equal(badLevelOfScore(24.9), 'bad');
  assert.equal(badLevelOfScore(20), 'bad');
  assert.equal(badLevelOfScore(19.9), 'severe');
  assert.equal(badLevelOfScore(15), 'severe');
  assert.equal(badLevelOfScore(10), 'severe');
  assert.equal(badLevelLabel('mild'), '小坑');
  assert.equal(badLevelLabel('bad'), '很坑');
  assert.equal(badLevelLabel('severe'), '巨坑');
  assert.equal(worseBadLevel('mild', 'severe'), 'severe');
  assert.equal(worseBadLevel(undefined, 'bad'), 'bad');
  assert.equal(worseBadLevel('bad', 'mild'), 'bad');
});

test('自己很坑/逃跑也会打标签', () => {
  assert.deepEqual(
    gameFlagTags({
      remake: false,
      teammateAfk: false,
      opponentAfk: false,
      selfBad: 'severe',
    }),
    ['自己巨坑'],
  );
  assert.deepEqual(
    gameFlagTags({
      remake: false,
      teammateAfk: false,
      opponentAfk: false,
      selfBad: 'bad',
      teammateBad: 'bad',
    }),
    ['自己很坑', '队友很坑'],
  );
  assert.deepEqual(
    gameFlagTags({
      remake: false,
      teammateAfk: false,
      opponentAfk: false,
      selfAfk: true,
      selfBad: 'severe',
    }),
    ['自己逃跑', '自己巨坑'],
  );
  assert.deepEqual(
    gameFlagTags({
      remake: false,
      teammateAfk: true,
      opponentAfk: true,
      teammateBad: 'severe',
      opponentBad: 'mild',
    }),
    ['队友逃跑', '对手逃跑', '队友巨坑', '敌方小坑'],
  );
});

test('局内百分位评分：强于队友的玩家分更高', () => {
  const inputs = Array.from({ length: 10 }, (_, index) => ({
    kda: 1 + index * 0.5,
    killParticipation: 0.4 + index * 0.04,
    damageShare: 0.12 + index * 0.015,
    tankShare: 0.1 + index * 0.01,
    healShare: 0.02 + index * 0.01,
  }));
  const scores = percentileScores(inputs);
  assert.equal(scores.length, 10);
  assert.ok(scores.every((score) => score >= 0 && score <= 100));
  assert.ok(scores[9]! > scores[0]!, `scores=${scores.join(',')}`);
  const avg = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  assert.ok(avg > 42 && avg < 50, `avg=${avg}`);
  assert.ok(scores[9]! > 85, `top=${scores[9]}`);
  assert.ok(scores[0]! < 15, `bottom=${scores[0]}`);
});

test('分英雄类型权重：软辅高治疗吃香，法师高输出吃香', () => {
  const base = Array.from({ length: 10 }, (_, index) => ({
    kda: 2 + index * 0.4,
    killParticipation: 0.5 + index * 0.03,
    damageShare: 0.1 + index * 0.02,
    tankShare: 0.1 + index * 0.01,
    healShare: index === 0 ? 0.6 : 0.05,
    role: index === 0 ? ('support' as const) : ('carry' as const),
  }));
  const supportScores = percentileScores(base);
  const carryScores = percentileScores(
    base.map((input, index) =>
      index === 0 ? { ...input, role: 'carry' as const } : input,
    ),
  );
  assert.ok(
    supportScores[0]! > carryScores[0]!,
    `support=${supportScores[0]} carry=${carryScores[0]}`,
  );
});

test('各英雄类型评分权重总和保持一致', () => {
  for (const role of ['carry', 'support', 'tank', 'fighter', 'default'] as const) {
    const weights = roleScoreWeights(role);
    const sum = Object.values(weights).reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 16.7) < 0.02, `${role} 权重之和为 ${sum}`);
  }
  const carry = roleScoreWeights('carry');
  assert.ok(
    carry.kda > carry.taken && carry.damage > carry.taken,
    `输出位 KDA=${carry.kda}、输出=${carry.damage} 都应高于承伤=${carry.taken}`,
  );
});

test('英雄定位改为主 + 副：刀妹战士主刺客副、猴子战士主坦克副', () => {
  assert.deepEqual(
    championRoleProfile(39),
    { primary: 'fighter', secondary: 'carry', classes: ['fighter', 'assassin'] },
    '刀妹官方定位是 fighter + assassin，刺客归入 carry 副定位',
  );
  assert.deepEqual(
    championRoleProfile(62),
    { primary: 'fighter', secondary: 'tank', classes: ['fighter', 'tank'] },
    '猴子官方定位是 fighter + tank，坦克应作为副定位参与评分',
  );
  assert.deepEqual(
    championRoleProfile(67),
    { primary: 'carry', classes: ['marksman', 'assassin'] },
    'VN 的射手和刺客都映射到 carry，不需要副定位',
  );
  assert.equal(championRole(39), 'fighter', '只取主定位的调用方仍返回战士');
  assert.deepEqual(
    championRoleProfile(60062),
    { primary: 'fighter', secondary: 'tank', classes: ['fighter', 'tank'] },
    'Jade 猴子要和基础英雄保持一致',
  );
});

test('主副定位按 7:3 混合评分权重', () => {
  const fighter = roleScoreWeights('fighter');
  const tank = roleScoreWeights('tank');
  const mixed = roleProfileWeights({ primary: 'fighter', secondary: 'tank' });
  assert.ok(
    Math.abs(mixed.taken - (fighter.taken * 0.7 + tank.taken * 0.3)) < 1e-9,
    `混合承伤权重=${mixed.taken}`,
  );
  assert.ok(
    Math.abs(mixed.kda - (fighter.kda * 0.7 + tank.kda * 0.3)) < 1e-9,
    `混合 KDA 权重=${mixed.kda}`,
  );
  const sum = Object.values(mixed).reduce((total, value) => total + value, 0);
  assert.ok(Math.abs(sum - 16.7) < 0.02, `混合权重之和为 ${sum}`);
  assert.deepEqual(
    roleProfileWeights({ primary: 'carry' }),
    roleScoreWeights('carry'),
    '没有副定位时不应改变权重',
  );
});

test('副定位让承伤型战士的评分更高', () => {
  // 猴子：承伤第一、输出垫底。混入 30% 坦克权重后，承伤应该更值钱。
  const base = [
    {
      kda: 2,
      killParticipation: 0.6,
      damageShare: 0.12,
      tankShare: 0.35,
      healShare: 0.1,
      deaths: 6,
    },
    {
      kda: 4,
      killParticipation: 0.7,
      damageShare: 0.3,
      tankShare: 0.1,
      healShare: 0.1,
      deaths: 4,
    },
  ];
  const fighterOnly = percentileScores(
    base.map((input) => ({ ...input, role: 'fighter' as const })),
  );
  const withTankSecondary = percentileScores(
    base.map((input, index) =>
      index === 0
        ? { ...input, role: 'fighter' as const, secondaryRole: 'tank' as const }
        : { ...input, role: 'fighter' as const },
    ),
  );
  assert.ok(
    withTankSecondary[0]! > fighterOnly[0]!,
    `纯战士=${fighterOnly[0]}，战士+坦克副定位=${withTankSecondary[0]}`,
  );
});

test('输出流坦克按输出位评分，承伤型坦克不受影响', () => {
  // 10 人里最后一位是纯 AP 石头人：输出最高、承伤最低、经济占比也高
  const base = Array.from({ length: 10 }, (_, index) => ({
    kda: 1 + index * 0.3,
    killParticipation: 0.4 + index * 0.03,
    damageShare: 0.03 + index * 0.03,
    tankShare: 0.3 - index * 0.02,
    healShare: 0.05,
    goldShare: 0.1 + index * 0.015,
    kills: 5 + index * 3,
    assists: 10,
    deaths: 8,
    teamKills: 80,
    teamDeaths: 80,
  }));
  const inputs = base.map((input, index) => {
    if (index === 9) {
      return {
        ...input,
        role: 'tank' as const,
        secondaryRole: 'carry' as const,
        classes: ['tank', 'mage'] as ChampionClass[],
      };
    }
    if (index === 0) {
      // 真正的坦克：输出垫底、承伤最高，即使有法系分类也照坦克评
      return {
        ...input,
        role: 'tank' as const,
        classes: ['tank', 'mage'] as ChampionClass[],
      };
    }
    return { ...input, role: 'carry' as const };
  });

  const roles = resolveMatchRoles(inputs);
  assert.equal(roles[9], 'carry', 'AP 石头人应按输出位评分');
  assert.equal(roles[0], 'tank', '承伤最高的坦克不应被切成输出位');

  const outputScores = percentileScores(inputs);
  // 纯坦克分类（只有 tank 标签）不会触发输出流，用同一份数据对比
  const tankScores = percentileScores(
    inputs.map((input, index) =>
      index === 9 ? { ...input, classes: ['tank'] as ChampionClass[] } : input,
    ),
  );
  assert.ok(
    outputScores[9]! - tankScores[9]! > 10,
    `输出流坦克=${outputScores[9]}，按坦克=${tankScores[9]}`,
  );
  assert.equal(outputScores[0], tankScores[0], '其他坦克的评分不应被牵连');
  assert.equal(
    scoreMatch(inputs).roles[9],
    'carry',
    'scoreMatch 要返回本局实际定位，供评分弹窗使用',
  );
});

test('输出流坦克判定：纯坦克分类、伤害或承伤不达标都不触发', () => {
  const tank = {
    kda: 4,
    killParticipation: 0.7,
    damageShare: 0.3,
    tankShare: 0.1,
    healShare: 0.05,
    goldShare: 0.25,
    role: 'tank' as const,
    classes: ['tank', 'mage'] as ChampionClass[],
  };
  assert.equal(
    isOutputTankPlaystyle(tank, 0.9, 0.1),
    true,
    '伤害前 20%、承伤后 25% 应触发',
  );
  assert.equal(
    isOutputTankPlaystyle({ ...tank, classes: ['tank'] }, 0.9, 0.1),
    false,
    '没有输出类官方分类的纯坦克不触发',
  );
  assert.equal(isOutputTankPlaystyle(tank, 0.7, 0.1), false, '伤害没进前 20% 不触发');
  assert.equal(isOutputTankPlaystyle(tank, 0.9, 0.3), false, '承伤没掉到后 25% 不触发');
  assert.equal(
    isOutputTankPlaystyle({ ...tank, goldShare: 0.15 }, 0.9, 0.1),
    false,
    '经济占比不够说明没吃输出位资源',
  );
});

test('经济转化：低经济高输出加分，吃资源不输出扣分', () => {
  const base = {
    kda: 3,
    killParticipation: 0.6,
    tankShare: 0.2,
    healShare: 0.1,
    role: 'carry' as const,
  };
  const bonus = scoreAdjustments({
    ...base,
    damageShare: 0.3,
    goldShare: 0.2,
  });
  assert.equal(bonus[0]?.value, 1.5, '伤害占比 30% / 经济占比 20% 应加 1.5 分');
  const deduction = scoreAdjustments({
    ...base,
    damageShare: 0.2,
    goldShare: 0.3,
  });
  assert.equal(deduction[0]?.value, -2, '经济占比 30% 只打出 20% 伤害应扣 2 分');
  assert.equal(
    scoreAdjustments({ ...base, role: 'support', damageShare: 0.3, goldShare: 0.2 }).length,
    0,
    '软辅不吃经济转化',
  );
  assert.equal(
    scoreAdjustments({ ...base, role: 'tank', damageShare: 0.2, goldShare: 0.3 }).length,
    0,
    '坦克不吃资源黑洞扣分',
  );
});

test('人头/死亡加减分按位置区分', () => {
  const base = {
    kda: 3,
    killParticipation: 0.6,
    damageShare: 0.22,
    tankShare: 0.2,
    healShare: 0.1,
    goldShare: 0.22,
  };
  const carryKills = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 21,
    teamKills: 63,
    deaths: 5,
    teamDeaths: 43,
  });
  assert.equal(carryKills[0]?.key, 'kill', '输出位 21 杀应该加分');
  assert.equal(carryKills[0]?.value, 1.5);
  assert.ok(!carryKills.some((item) => item.key === 'death'), '5 死不触发死亡扣分');
  assert.equal(
    killDeathAdjustments({
      ...base,
      role: 'carry',
      kills: 17,
      teamKills: 63,
      deaths: 5,
      teamDeaths: 43,
    }).length,
    0,
    '17 杀还没到输出位加分门槛',
  );

  const fighterNormal = killDeathAdjustments({
    ...base,
    role: 'fighter',
    kills: 13,
    teamKills: 63,
    deaths: 11,
    teamDeaths: 43,
  });
  assert.equal(fighterNormal.length, 0, '战士 21% 击杀、25.6% 死亡属于正常范围，不调整');

  const fighterExtreme = killDeathAdjustments({
    ...base,
    role: 'fighter',
    kills: 18,
    teamKills: 60,
    deaths: 14,
    teamDeaths: 40,
  });
  assert.deepEqual(
    fighterExtreme.map((item) => [item.key, item.value]),
    [
      ['kill', 1],
      ['death', -1],
    ],
    '战士 30% 击杀 + 35% 死亡才触发',
  );

  const tank = killDeathAdjustments({
    ...base,
    role: 'tank',
    kills: 20,
    teamKills: 50,
    deaths: 14,
    teamDeaths: 40,
  });
  assert.deepEqual(
    tank.map((item) => item.key),
    ['death'],
    '坦克不靠人头加分，死亡只有非常极端才扣',
  );

  const support = killDeathAdjustments({
    ...base,
    role: 'support',
    kills: 15,
    teamKills: 50,
    deaths: 8,
    teamDeaths: 30,
  });
  assert.deepEqual(
    support.map((item) => item.key),
    ['death'],
    '辅助同样不拿人头分，死亡门槛比坦克低',
  );

  const assassinCarry = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 15,
    teamKills: 63,
    deaths: 6,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassinCarry.map((item) => [item.key, item.value]),
    [['kill', 1.5]],
    '含刺客标签的输出位 15 杀就按刺客标准加分',
  );

  const assassin20 = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 20,
    teamKills: 63,
    deaths: 8,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassin20.map((item) => [item.key, item.value]),
    [['kill', 2.5]],
    '刺客 20 杀且参团 60% 升到 2.5',
  );

  const assassin20LowKp = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 20,
    killParticipation: 0.54,
    teamKills: 63,
    deaths: 8,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassin20LowKp.map((item) => [item.key, item.value]),
    [['kill', 1.5]],
    '刺客 20 杀但参团不到 55% 只拿基础 1.5',
  );

  const assassin25 = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 25,
    teamKills: 63,
    deaths: 8,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassin25.map((item) => [item.key, item.value]),
    [['kill', 3.5]],
    '刺客 25 杀且参团 60% 升到 3.5',
  );

  const assassin25LowKp = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 25,
    killParticipation: 0.59,
    teamKills: 63,
    deaths: 8,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassin25LowKp.map((item) => [item.key, item.value]),
    [['kill', 2.5]],
    '刺客 25 杀但参团不到 60% 仍按 20 杀档 2.5',
  );

  const assassinHighDeath = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 25,
    teamKills: 63,
    deaths: 15,
    teamDeaths: 43,
    classes: ['assassin'],
  });
  assert.deepEqual(
    assassinHighDeath.map((item) => [item.key, item.value]),
    [
      ['kill', 3.5],
      ['death', -1.5],
    ],
    '刺客击杀分不按死亡数打折，死亡扣分仍按输出位规则单独计算',
  );

  const assassinFighter = killDeathAdjustments({
    ...base,
    role: 'fighter',
    kills: 15,
    teamKills: 63,
    deaths: 6,
    teamDeaths: 43,
    classes: ['fighter', 'assassin'],
  });
  assert.deepEqual(
    assassinFighter.map((item) => [item.key, item.value]),
    [['kill', 1.5]],
    '战士 + 刺客 15 杀拿刺客档 1.5，而不是战士档 1',
  );

  const carryNoAssassin = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 15,
    teamKills: 63,
    deaths: 6,
    teamDeaths: 43,
    classes: ['mage'],
  });
  assert.equal(carryNoAssassin.length, 0, '普通法师 15 杀还没到输出位的 18 杀门槛');
});

test('负战绩：击杀+助攻少于死亡时按净亏分档扣分', () => {
  const base = {
    kda: 1,
    killParticipation: 0.4,
    damageShare: 0.15,
    tankShare: 0.2,
    healShare: 0.1,
  };
  const value = (
    role: 'carry' | 'fighter' | 'tank' | 'support',
    kills: number,
    deaths: number,
    assists: number,
  ) => negativeKdaValue({ ...base, role, kills, deaths, assists });

  assert.equal(value('carry', 5, 4, 3), 0, '击杀+助攻 8 > 死亡 4 不扣分');
  assert.equal(value('carry', 5, 8, 2), -2, '输出位净亏 1 起扣 -2');
  assert.equal(value('carry', 4, 8, 2), -2, '净亏 2 仍是 -2');
  assert.equal(value('carry', 2, 8, 2), -4, '净亏 4 升到 -4');
  assert.equal(value('carry', 0, 7, 1), -6, '净亏 6 升到 -6');
  assert.equal(value('carry', 0, 9, 1), -8, '净亏 8 封到 -8');
  assert.equal(value('carry', 0, 15, 0), -8, '净亏 15 也是 -8');
  assert.equal(value('fighter', 3, 8, 4), 0, '战士净亏 1 不扣，给换命留空间');
  assert.equal(value('fighter', 2, 9, 4), -2, '战士净亏 3 起扣 -2');
  assert.equal(value('tank', 2, 12, 9), 0, '坦克净亏 1 不扣，开团多死不算负战绩');
  assert.equal(value('tank', 2, 17, 11), -2, '坦克净亏 4 扣 -2');
  assert.equal(value('support', 0, 8, 2), -6, '辅助净亏 6 扣 -6');
  assert.equal(value('carry', 0, 0, 5), 0, '0 死不扣');
  assert.equal(value('carry', 0, 4, 0), 0, '死亡不足 5 次不判负战绩');
  assert.equal(value('carry', 0, 5, 0), -6, '死亡 5 次且净亏 5 起扣 -6');
  assert.equal(
    negativeKdaValue({ ...base, role: 'carry', deaths: 8 }),
    0,
    '缺少击杀/助攻时不误伤',
  );

  const items = killDeathAdjustments({
    ...base,
    role: 'carry',
    kills: 2,
    deaths: 10,
    assists: 3,
    teamKills: 20,
    teamDeaths: 40,
  });
  const negative = items.find((item) => item.key === 'negative');
  assert.equal(negative?.value, -6, '净亏 5 在最终调整里扣 6 分');
  assert.equal(negative?.uncapped, true, '负战绩不参与 ±4 封顶');
});

test('负战绩扣分不参与 ±4 封顶', () => {
  const base = {
    kda: 1,
    killParticipation: 0.4,
    damageShare: 0.15,
    tankShare: 0.2,
    healShare: 0.1,
    role: 'carry' as const,
    kills: 0,
    deaths: 12,
  };
  const bad = percentileScores([{ ...base, assists: 0 }])[0]!;
  const good = percentileScores([{ ...base, assists: 12 }])[0]!;
  assert.ok(
    Math.abs(good - bad - 8) < 1e-9,
    `助攻填平净亏后应相差 8 分：good=${good} bad=${bad}`,
  );
});

test('经济转化会进入最终评分', () => {
  const base = {
    kda: 4,
    killParticipation: 0.7,
    damageShare: 0.3,
    tankShare: 0.15,
    healShare: 0.05,
    role: 'carry' as const,
    deaths: 4,
  };
  // 经济占比 25% 时转化比 1.2，不触发；降到 20% 后转化比 1.5，触发 +1.5
  const neutral = percentileScores([{ ...base, goldShare: 0.25 }])[0]!;
  const rewarded = percentileScores([{ ...base, goldShare: 0.2 }])[0]!;
  assert.ok(
    Math.abs(rewarded - neutral - 1.5) < 1e-9,
    `中性=${neutral}，低经济高输出=${rewarded}`,
  );
});

test('挂机/逃跑封顶只压高评分，不抬低评分', () => {
  const capped = capAfkScores(
    new Map([
      [1, 80],
      [2, 8],
      [3, 40],
    ]),
    new Set([1, 2]),
  );
  assert.equal(capped.get(1), AFK_SCORE_CAP, '80 分应被压到封顶值');
  assert.equal(capped.get(2), 8, '本来就低于封顶值的不抬分');
  assert.equal(capped.get(3), 40, '未被判定逃跑的玩家不受影响');
});

test('射手和软辅不会被误判成坦克', () => {
  // 赛娜、派克、莫甘娜曾被分到 tank，承伤权重 7.8 会把低承伤的局压到 50 分左右。
  assert.equal(championRole(235), 'carry', '赛娜应算输出');
  assert.equal(championRole(555), 'support', '派克应算辅助');
  assert.equal(championRole(25), 'carry', '莫甘娜应算输出');
  // 特殊模式 ID 需要和基础英雄保持一致。
  assert.equal(championRole(60267), 'support', 'Jade 娜美应算辅助');
  assert.equal(championRole(60025), 'carry', 'Jade 莫甘娜应算输出');
});

test('坦克高承伤和参团时不再被输出位稳压', () => {
  // 2026-11-16 极地大乱斗真实数据：慎（坦克）承伤 32.7% / 参团 74.6% / 治疗 31.8%，
  // 提莫（输出）输出 22.3% / KDA 3.15，但承伤只有 15.8%。调整后坦克不应再被压一头。
  const scores = percentileScores([
    {
      kda: 2.93,
      killParticipation: 0.746,
      damageShare: 0.192,
      tankShare: 0.327,
      healShare: 0.318,
      role: 'tank' as const,
      deaths: 15,
    },
    {
      kda: 2.89,
      killParticipation: 0.441,
      damageShare: 0.131,
      tankShare: 0.18,
      healShare: 0.126,
      role: 'carry' as const,
      deaths: 9,
    },
    {
      kda: 3.55,
      killParticipation: 0.661,
      damageShare: 0.252,
      tankShare: 0.153,
      healShare: 0.296,
      role: 'carry' as const,
      deaths: 11,
    },
    {
      kda: 3.15,
      killParticipation: 0.695,
      damageShare: 0.223,
      tankShare: 0.158,
      healShare: 0.021,
      role: 'carry' as const,
      deaths: 13,
    },
    {
      kda: 2.33,
      killParticipation: 0.593,
      damageShare: 0.202,
      tankShare: 0.182,
      healShare: 0.239,
      role: 'carry' as const,
      deaths: 15,
    },
    {
      kda: 4.33,
      killParticipation: 0.619,
      damageShare: 0.218,
      tankShare: 0.41,
      healShare: 0.682,
      role: 'tank' as const,
      deaths: 9,
    },
    {
      kda: 3,
      killParticipation: 0.571,
      damageShare: 0.214,
      tankShare: 0.145,
      healShare: 0.095,
      role: 'carry' as const,
      deaths: 12,
    },
    {
      kda: 2.25,
      killParticipation: 0.571,
      damageShare: 0.172,
      tankShare: 0.177,
      healShare: 0.121,
      role: 'carry' as const,
      deaths: 16,
    },
    {
      kda: 2.71,
      killParticipation: 0.603,
      damageShare: 0.194,
      tankShare: 0.152,
      healShare: 0.034,
      role: 'carry' as const,
      deaths: 14,
    },
    {
      kda: 5.75,
      killParticipation: 0.73,
      damageShare: 0.202,
      tankShare: 0.116,
      healShare: 0.068,
      role: 'carry' as const,
      deaths: 8,
    },
  ]);
  assert.ok(
    scores[0]! >= scores[3]!,
    `坦克 ${scores[0]} 不应低于提莫 ${scores[3]}（全部：${scores.join(',')}）`,
  );
});

test('参团和输出同时垫底时按减分制判巨坑', () => {
  // 2026-11-16 23:50 极地大乱斗真实数据：螳螂 9/6/3，参团 32.4%、输出占比 7.2%，
  // 两项都远低于输出位阈值，绝对分应再扣短板分，落到「巨坑」。
  const scores = percentileScores([
    { kda: 2.0, killParticipation: 0.541, damageShare: 0.188, tankShare: 0.197, healShare: 0.356, role: 'carry' as const },
    { kda: 1.35, killParticipation: 0.622, damageShare: 0.275, tankShare: 0.319, healShare: 0.388, role: 'fighter' as const },
    { kda: 1.83, killParticipation: 0.595, damageShare: 0.253, tankShare: 0.211, healShare: 0.113, role: 'carry' as const },
    { kda: 2.0, killParticipation: 0.324, damageShare: 0.072, tankShare: 0.109, healShare: 0.079, role: 'carry' as const },
    { kda: 3.0, killParticipation: 0.73, damageShare: 0.213, tankShare: 0.163, healShare: 0.064, role: 'carry' as const },
    { kda: 5.67, killParticipation: 0.63, damageShare: 0.215, tankShare: 0.168, healShare: 0.106, role: 'carry' as const },
    { kda: 5.13, killParticipation: 0.759, damageShare: 0.249, tankShare: 0.251, healShare: 0.414, role: 'carry' as const },
    { kda: 3.2, killParticipation: 0.593, damageShare: 0.125, tankShare: 0.289, healShare: 0.298, role: 'fighter' as const },
    { kda: 6.0, killParticipation: 0.333, damageShare: 0.065, tankShare: 0.08, healShare: 0.083, role: 'carry' as const },
    { kda: 4.0, killParticipation: 0.741, damageShare: 0.346, tankShare: 0.211, healShare: 0.099, role: 'carry' as const },
  ]);
  assert.ok(scores[3]! < 20, `螳螂=${scores[3]}`);
  assert.equal(badLevelOfScore(scores[3]), 'severe');
});

test('评分百分位在本局 10 人内比较', () => {
  const team = (bonus: number) =>
    Array.from({ length: 5 }, (_, index) => ({
      kda: 1 + index + bonus,
      killParticipation: 0.4 + index * 0.08 + bonus * 0.05,
      damageShare: 0.1 + index * 0.03 + bonus * 0.05,
      tankShare: 0.1 + index * 0.02 + bonus * 0.05,
      healShare: 0.05 + index * 0.02 + bonus * 0.05,
    }));
  // 两队内部排序完全一样，只是 B 队整体数据更高：
  // 按局内 10 人比较时，B 队每个位置都应高于 A 队。
  const scores = percentileScores([...team(0), ...team(3)]);
  for (let index = 0; index < 5; index += 1) {
    assert.ok(
      scores[index + 5]! > scores[index]!,
      `B 队第 ${index + 1} 名 ${scores[index + 5]} 应高于 A 队第 ${index + 1} 名 ${scores[index]}`,
    );
  }
  const avg = (values: number[]): number =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  assert.ok(
    avg(scores.slice(5)) > avg(scores.slice(0, 5)),
    `整体更强的 B 队均值应更高：${scores.join(',')}`,
  );
});

test('大乱斗同队输出位：伤害接近时 KDA 更好的评分更高', () => {
  // 2026-11-18 23:05 极地大乱斗真实数据：
  // 烬 21/5/34，伤害 46,708；灰烬驱魔人 19/14/35，伤害 47,707。
  // 两人伤害只差 2%，旧权重下输出、承伤的名次差把 KDA 优势抵掉，烬反而更低。
  // 输出位降低承伤权重后，KDA 优势应该体现出来。
  const inputs = [
    { kda: 8.5, killParticipation: 0.7183, damageShare: 0.209, tankShare: 0.1477, healShare: 0.1661, role: 'carry' as const },
    { kda: 11, killParticipation: 0.7746, damageShare: 0.2167, tankShare: 0.1185, healShare: 0.1746, role: 'carry' as const },
    { kda: 3.8571, killParticipation: 0.7606, damageShare: 0.2214, tankShare: 0.192, healShare: 0.1978, role: 'carry' as const },
    { kda: 4.1818, killParticipation: 0.6479, damageShare: 0.2191, tankShare: 0.315, healShare: 0.389, role: 'fighter' as const, secondaryRole: 'tank' as const },
    { kda: 2.7857, killParticipation: 0.5493, damageShare: 0.1339, tankShare: 0.2268, healShare: 0.0724, role: 'carry' as const },
    { kda: 1.9444, killParticipation: 0.7, damageShare: 0.2444, tankShare: 0.2201, healShare: 0.3184, role: 'fighter' as const, secondaryRole: 'carry' as const },
    { kda: 3.3333, killParticipation: 0.6, damageShare: 0.1791, tankShare: 0.2084, healShare: 0.2009, role: 'tank' as const, secondaryRole: 'fighter' as const },
    { kda: 3.2308, killParticipation: 0.84, damageShare: 0.2399, tankShare: 0.2693, healShare: 0.2799, role: 'tank' as const },
    { kda: 1.6429, killParticipation: 0.46, damageShare: 0.1516, tankShare: 0.1276, healShare: 0.0995, role: 'carry' as const },
    { kda: 1.8235, killParticipation: 0.62, damageShare: 0.185, tankShare: 0.1745, healShare: 0.1013, role: 'fighter' as const, secondaryRole: 'carry' as const },
  ];
  const scores = percentileScores(inputs);
  assert.ok(
    scores[1]! > scores[2]!,
    `烬（21/5/34）=${scores[1]} 应高于灰烬驱魔人（19/14/35）=${scores[2]}`,
  );
});

test('碾压局的胜方整体高于败方', () => {
  // 2026-11-18 20:48 极地大乱斗：胜方 37 杀、败方 16 杀，11 分 39 秒结束。
  // 按本队 5 人比较时两队均分接近（约 62 : 62），按局内 10 人比较才能拉开差距。
  const scores = percentileScores([
    { kda: 32, killParticipation: 0.865, damageShare: 0.22, tankShare: 0.118, healShare: 0.136, role: 'carry' as const, deaths: 1 },
    { kda: 10, killParticipation: 0.541, damageShare: 0.116, tankShare: 0.31, healShare: 0.398, role: 'tank' as const, deaths: 2 },
    { kda: 5.5, killParticipation: 0.892, damageShare: 0.239, tankShare: 0.213, healShare: 0.089, role: 'carry' as const, deaths: 6 },
    { kda: 8.667, killParticipation: 0.703, damageShare: 0.134, tankShare: 0.192, healShare: 0.286, role: 'carry' as const, deaths: 3 },
    { kda: 7.25, killParticipation: 0.784, damageShare: 0.291, tankShare: 0.167, healShare: 0.092, role: 'carry' as const, deaths: 4 },
    { kda: 1.6, killParticipation: 0.5, damageShare: 0.134, tankShare: 0.226, healShare: 0.235, role: 'tank' as const, deaths: 5 },
    { kda: 1.25, killParticipation: 0.625, damageShare: 0.369, tankShare: 0.15, healShare: 0.089, role: 'carry' as const, deaths: 8 },
    { kda: 1, killParticipation: 0.563, damageShare: 0.147, tankShare: 0.269, healShare: 0.099, role: 'fighter' as const, deaths: 9 },
    { kda: 1, killParticipation: 0.625, damageShare: 0.184, tankShare: 0.241, healShare: 0.489, role: 'fighter' as const, deaths: 10 },
    { kda: 1.8, killParticipation: 0.563, damageShare: 0.166, tankShare: 0.113, healShare: 0.089, role: 'carry' as const, deaths: 5 },
  ]);
  const avg = (values: number[]): number =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  const winAvg = avg(scores.slice(0, 5));
  const lossAvg = avg(scores.slice(5));
  assert.ok(winAvg - lossAvg > 12, `胜方 ${winAvg.toFixed(1)} 应明显高于败方 ${lossAvg.toFixed(1)}`);
  assert.ok(
    Math.min(...scores.slice(5)) < 40,
    `败方最低分应明显偏低：${scores.slice(5).join(',')}`,
  );
});

test('解析 Live Client Data 的装备对象', () => {
  assert.deepEqual(liveItemIds([{ itemID: 6655 }, { itemID: 3020 }]), [6655, 3020]);
  assert.deepEqual(liveItemIds([6655, 3020]), [6655, 3020]);
  assert.deepEqual(liveItemIds([{ itemId: 3157 }, { itemID: 0 }]), [3157]);
  assert.deepEqual(liveItemIds(undefined), []);
});

test('实时 AI 提示词包含装备、模式限制、符文、血量和事件', () => {
  const snapshot = {
    mode: 'live',
    phase: 'InProgress',
    inChampSelect: false,
    inGame: true,
    collecting: false,
    updatedAt: '',
    queueId: 450,
    gameMode: 'ARAM',
    gameTime: 300,
    liveSessionId: 'session',
    liveEvents: [
      { EventName: 'ChampionKill', EventTime: 100, KillerName: '我', VictimName: '敌人' },
    ],
    liveTimeline: {
      gameTimeMs: 300_000,
      dead: false,
      lives: [
        {
          index: 1,
          startMs: 0,
          endMs: 120_000,
          aliveMs: 120_000,
          respawnMs: 0,
          kills: 1,
          deaths: 1,
          assists: 0,
          cs: 20,
          level: 4,
          death: {
            timestampMs: 120_000,
            killerName: '敌人',
            assistNames: [],
          },
        },
        {
          index: 2,
          startMs: 132_000,
          endMs: 300_000,
          aliveMs: 168_000,
          respawnMs: 12_000,
          kills: 0,
          deaths: 0,
          assists: 2,
          cs: 15,
          level: 5,
        },
      ],
    },
    localPlayer: {
      summonerId: 1,
      displayName: '我',
      cellId: 0,
      championId: 1,
      championName: '格温',
    },
    players: [
      {
        summonerId: 1,
        displayName: '我',
        championName: '格温',
        position: 'ARAM',
        isEnemy: false,
        premadeSize: 2,
        premadeSource: 'session',
        labels: [],
        live: {
          kills: 0,
          deaths: 3,
          assists: 7,
          cs: 0,
          championLevel: 5,
          items: [6655],
          summonerSpells: ['闪现', '点燃'],
          runes: '电刑 / 主宰',
          respawnTimer: 12,
          currentGold: 1500,
          health: 1200,
          maxHealth: 1800,
          resourceValue: 300,
          resourceMax: 500,
          resourceType: 'MANA',
          attackDamage: 80,
          abilityPower: 120,
          armor: 50,
          magicResist: 40,
          abilityHaste: 20,
          abilities: [
            { key: 'Q', level: 4 },
            { key: 'W', level: 2 },
          ],
        },
      },
    ],
  } as unknown as Snapshot;
  const text = buildLiveAnalysisMessages(snapshot, (id) =>
    id === 6655 ? '峡谷制造者' : '',
  )
    .map((message) => message.content)
    .join('\n');
  assert.ok(text.includes('召唤师技能 闪现/点燃'), text);
  assert.ok(text.includes('符文 电刑 / 主宰'), text);
  assert.ok(text.includes('血量 1200/1800'), text);
  assert.ok(text.includes('技能 Q4 W2'), text);
  assert.ok(text.includes('峡谷制造者'), text);
  assert.ok(text.includes('本局事件'), text);
  assert.ok(text.includes('我 击杀 敌人'), text);
  assert.ok(text.includes('开黑 2 人（本局确认）'), text);
  assert.ok(text.includes('【评分目标】'), text);
  assert.ok(text.includes('权重（局内百分位）'), text);
  assert.ok(text.includes('输出占比权重最高'), text);
  assert.ok(text.includes('2. 我的评分提升重点'), text);
  // 对局中 AI 要带上实时每条命时间线
  assert.ok(text.includes('我的实时每条命'), text);
  assert.ok(text.includes('第1条'), text);
  assert.ok(text.includes('被敌人击杀'), text);
  assert.ok(text.includes('复活约 12s'), text);
  // 大乱斗必须明确禁用装备和不能回城等硬规则，避免 AI 推荐守护天使
  assert.ok(text.includes('商店禁用装备'), text);
  assert.ok(text.includes('守护天使'), text);
  assert.ok(text.includes('黑暗封印'), text);
  assert.ok(text.includes('没有回城'), text);
  assert.ok(text.includes('只列当前模式能买到'), text);
  // 出装要按敌方阵容给分支，并明确心之钢在大乱斗可用
  assert.ok(text.includes('出装分支要求'), text);
  assert.ok(text.includes('半肉'), text);
  assert.ok(text.includes('全肉'), text);
  assert.ok(text.includes('心之钢在极地大乱斗可以正常购买'), text);
  assert.ok(text.includes('敌方阵容构成'), text);

  const srText = buildLiveAnalysisMessages(
    { ...snapshot, queueId: 420, gameMode: 'CLASSIC' } as unknown as Snapshot,
    () => '',
  )
    .map((message) => message.content)
    .join('\n');
  assert.ok(!srText.includes('守护天使'), srText);
  assert.ok(!srText.includes('心之钢在极地大乱斗可以正常购买'), srText);
  assert.ok(srText.includes('【装备可用性】'), srText);
});

test('对局中 AI 追问只回答当前问题，不再重刷整篇复盘', () => {
  const snapshot = {
    mode: 'live',
    phase: 'InProgress',
    inChampSelect: false,
    inGame: true,
    collecting: false,
    updatedAt: '',
    queueId: 450,
    gameMode: 'ARAM',
    gameTime: 600,
    liveSessionId: 'session',
    liveEvents: [],
    localPlayer: {
      summonerId: 1,
      displayName: '我',
      cellId: 0,
      championId: 202,
      championName: '戏命师',
    },
    players: [
      {
        summonerId: 1,
        displayName: '我',
        championName: '戏命师',
        position: 'ARAM',
        isEnemy: false,
        labels: [],
        live: { kills: 5, deaths: 2, assists: 6, cs: 20, championLevel: 11 },
      },
    ],
  } as unknown as Snapshot;

  const messages = buildLiveFollowUpMessages(snapshot, () => '', '下一件装备出什么？');
  const system = messages[0]?.content ?? '';
  const user = messages[1]?.content ?? '';
  assert.ok(system.includes('追问模式'), '追问要切换到追问模式');
  assert.ok(system.includes('不要重复整篇复盘'), '追问不能重刷整篇复盘');
  assert.ok(user.includes('【本次追问】下一件装备出什么？'), '用户消息要带上具体问题');
  assert.ok(!user.includes('请按系统要求输出 7 个部分'), '追问不应再要求 7 个部分');
  assert.ok(user.includes('【我的英雄】'), '追问仍然要带上实时对局上下文');
});

test('选人阶段 AI 提示词包含替补席、开黑和模式限制', () => {  const recent = (champion: string) => ({
    games: 10,
    wins: 6,
    losses: 4,
    winRate: 0.6,
    avgScore: 62,
    avgKda: 2.4,
    avgDamage: 18000,
    avgDamagePerMin: 900,
    avgKillParticipation: 0.62,
    avgCsPerMin: 5.2,
    avgVisionPerMin: 0.8,
    avgDeaths: 4.1,
    labels: ['稳健'],
    topChampions: [
      { championId: 86, name: champion, games: 12, wins: 7, winRate: 0.58, avgKda: 2.6 },
      { championId: 103, name: '九尾妖狐', games: 6, wins: 4, winRate: 0.67, avgKda: 3.1 },
    ],
  });
  const snapshot = {
    mode: 'live',
    phase: 'ChampSelect',
    inChampSelect: true,
    inGame: false,
    collecting: false,
    updatedAt: '',
    queueId: 450,
    gameMode: 'ARAM',
    aramChampions: [
      {
        championId: 86,
        championName: '盖伦',
        isCurrent: true,
        games: 5,
        wins: 3,
        winRate: 0.6,
        avgScore: 62,
        globalGames: 100,
        globalWinRate: 0.52,
        globalRange: 200,
        globalAvgScore: 49.4,
        globalAvgRank: 5.8,
        globalBaseline: {
          games: 3890,
          winRate: 0.48,
          avgScore: 47.2,
          avgRank: 6.1,
        },
      },
      {
        championId: 103,
        championName: '九尾妖狐',
        isCurrent: false,
        isPriority: true,
        games: 0,
        wins: 0,
        winRate: 0,
        avgScore: 0,
        globalGames: 200,
        globalWinRate: 0.55,
        globalRange: 200,
        globalAvgScore: 54.3,
        globalAvgRank: 4.9,
      },
    ],
    localPlayer: {
      summonerId: 1,
      displayName: '我',
      cellId: 0,
      championId: 86,
      championName: '盖伦',
    },
    players: [
      {
        summonerId: 1,
        displayName: '我',
        championName: '盖伦',
        position: 'ARAM',
        isEnemy: false,
        rating: 62,
        labels: [],
        premadeSize: 2,
        premadeSource: 'session',
        recent: recent('盖伦'),
        championStats: {
          championId: 86,
          games: 5,
          wins: 3,
          winRate: 0.6,
          avgScore: 62,
          bestScore: 78,
        },
      },
      {
        summonerId: 2,
        displayName: '队友',
        isEnemy: false,
        rating: 48,
        labels: [],
        surrenderRisk: {
          games: 10,
          losses: 8,
          surrenderLosses: 3,
          aheadSurrenders: 3,
          lossStreak: 4,
          surrenderRatio: 0.375,
        },
      },
    ],
    surrenderWarning: {
      level: 'high',
      title: '警惕：队友近期多次「优势投降」',
      detail: '队友最近 10 场里有 3 场在领先时主动投降，当前 4 连败',
      suspects: [],
    },
  } as unknown as Snapshot;
  const text = buildChampSelectAnalysisMessages(snapshot)
    .map((message) => message.content)
    .join('\n');
  assert.ok(text.includes('【选人阶段】'), text);
  assert.ok(text.includes('敌方英雄在选人阶段不可见'), text);
  assert.ok(text.includes('大乱斗可选英雄'), text);
  assert.ok(text.includes('九尾妖狐'), text);
  assert.ok(text.includes('整体近 200 次出场'), text);
  assert.ok(text.includes('平均排名 5.8'), text);
  assert.ok(text.includes('全部历史 48% / 评分 47.2 / 排名 6.1'), text);
  assert.ok(text.includes('替补'), text);
  assert.ok(text.includes('【当前英雄】'), '大乱斗提示词要把当前英雄和替补席分开');
  assert.ok(text.includes('【替补席】'), '大乱斗提示词要单独列出替补席');
  assert.ok(
    text.includes('【我方阵容构成】') && text.includes('按英雄定位估算'),
    '选人提示词要带上按定位统计的阵容构成',
  );
  assert.ok(
    text.includes('官方分类 战士、坦克'),
    '当前英雄要带上官方分类，避免模型把战士猜成长手',
  );
  assert.ok(
    text.includes('官方分类 法师、刺客'),
    '替补英雄也要带上自己的官方分类和定位',
  );
  assert.ok(
    text.includes('评分权重 KDA'),
    '当前英雄和替补都要带上各自的评分权重',
  );
  assert.ok(
    text.includes('不能拿当前英雄的权重套在替补上') &&
      text.includes('坦克的承伤权重最高'),
    '提示词要要求替补按自身定位计分，不能错误套用当前英雄权重',
  );
  assert.ok(
    text.includes('不要自行猜测近战 / 远程人数'),
    '阵容判断必须依据提供的定位与阵容构成',
  );
  assert.ok(
    text.includes('大乱斗没有锁定英雄的操作'),
    '大乱斗没有锁定操作，提示词要禁止建议锁定',
  );
  assert.ok(text.includes('开黑 2 人'), text);
  assert.ok(text.includes('领先时投降'), text);
  assert.ok(text.includes('【避坑提醒】'), text);
  assert.ok(text.includes('注意这类队友'), text);
  assert.ok(text.includes('守护天使'), text);
  assert.ok(text.includes('1400 金币'), '大乱斗提示词要说明开局 3 级、1400 金币');
  assert.ok(
    text.includes('守护者号角') &&
      text.includes('守护者战锤') &&
      text.includes('守护者之刃') &&
      text.includes('守护者法球'),
    '大乱斗提示词要列出专属守护者出门装',
  );
  assert.ok(
    text.includes('不要照搬召唤师峡谷的“多兰盾/多兰刃 + 红药”模板'),
    '大乱斗出门装不能照搬召唤师峡谷的多兰模板',
  );
  assert.ok(
    text.includes('大乱斗必须写出用满 1400 金币的出门装清单'),
    '大乱斗出装要求要明确给出用满 1400 金币的出门装清单',
  );
  assert.ok(
    text.includes('日炎圣盾'),
    '提示词要求使用客户端当前版本的装备全名',
  );
  assert.ok(text.includes('6 个部分'), text);

  const srText = buildChampSelectAnalysisMessages({
    ...snapshot,
    queueId: 420,
    gameMode: 'SR',
    aramChampions: undefined,
  } as Snapshot)
    .map((message) => message.content)
    .join('\n');
  assert.ok(srText.includes('选人结论'), srText);
  assert.ok(!srText.includes('大乱斗可选英雄'), srText);
  assert.ok(!srText.includes('商店禁用装备'), srText);
  assert.ok(!srText.includes('守护者战锤'), '非大乱斗模式不要带大乱斗出门装规则');
});

test('大乱斗可选英雄先输出占位项，不等战绩统计', () => {
  const list = buildAramChampionPlaceholders(
    [266, 201, 115],
    266,
    new Set([201]),
    new Map([[266, { name: '暗裔剑魔' }]]),
  );
  assert.equal(list.length, 3, '当前英雄和替补席都要先列出来');
  assert.equal(list[0].championName, '暗裔剑魔', '有缓存的英雄名直接使用');
  assert.equal(list[0].isCurrent, true);
  assert.equal(list[0].loading, true, '统计还没读完时要标记 loading');
  assert.equal(list[1].championName, '英雄 201', '没有缓存名字时用占位名');
  assert.equal(list[1].isPriority, true, '优先标记要保留');
  assert.equal(list[0].globalRange, CHAMPION_RECENT_APPEARANCES);
  assert.equal(list[0].games, 0, '占位项不要伪造个人场次');
});

test('赛后 AI 复盘同样校验大乱斗禁用装备', () => {
  const detail = {
    gameId: 1,
    queueId: 450,
    queueName: '极地大乱斗',
    gameMode: 'ARAM',
    gameCreation: 0,
    gameDuration: 1200,
    selfPuuid: 'me',
    scoreboard: [{ puuid: 'me', championName: '格温', teamId: 100, isEnemy: false }],
    players: [],
  } as unknown as MatchDetail;
  const text = buildAnalysisMessages(detail)
    .map((message) => message.content)
    .join('\n');
  assert.ok(text.includes('商店禁用装备'), text);
  assert.ok(text.includes('守护天使'), text);
  assert.ok(text.includes('先确认装备在当前模式可购买'), text);
});

test('赛后 AI 复盘会带上每条命时间线且不编造每命伤害', () => {
  const detail = {
    gameId: 2,
    queueId: 420,
    queueName: '单双排',
    gameMode: 'SR',
    gameCreation: 0,
    gameDuration: 1200,
    selfPuuid: 'me',
    scoreboard: [
      {
        puuid: 'me',
        championName: '格温',
        teamId: 100,
        isEnemy: false,
        kills: 2,
        deaths: 1,
        assists: 3,
        cs: 130,
        gold: 10_000,
        damage: 20_000,
        damageTaken: 15_000,
        vision: 10,
        win: true,
      },
    ],
    players: [],
  } as unknown as MatchDetail;
  const timeline = {
    gameId: 2,
    durationMs: 1_200_000,
    players: [
      {
        participantId: 1,
        puuid: 'me',
        name: '我',
        championId: 103,
        championName: '格温',
        teamId: 100,
        kills: 2,
        deaths: 1,
        assists: 3,
        damage: 20_000,
        damageTaken: 15_000,
        lives: [
          {
            index: 1,
            startMs: 0,
            endMs: 300_000,
            respawnMs: 0,
            aliveMs: 300_000,
            kills: 1,
            assists: 1,
            cs: 30,
            gold: 3_000,
            level: 6,
            death: {
              timestampMs: 300_000,
              killerId: 2,
              killerName: '敌1#0001',
              assistIds: [3],
              assistNames: ['敌2#0002'],
            },
          },
          {
            index: 2,
            startMs: 310_000,
            endMs: 1_200_000,
            respawnMs: 10_000,
            aliveMs: 890_000,
            kills: 1,
            assists: 2,
            cs: 100,
            gold: 9_000,
            level: 13,
          },
        ],
      },
      {
        participantId: 2,
        puuid: 'e1',
        name: '敌人一',
        championId: 64,
        championName: '盲僧',
        teamId: 200,
        kills: 1,
        deaths: 1,
        assists: 0,
        damage: 0,
        damageTaken: 0,
        lives: [],
      },
      {
        participantId: 3,
        puuid: 'e2',
        name: '敌人二',
        championId: 99,
        championName: '拉克丝',
        teamId: 200,
        kills: 0,
        deaths: 1,
        assists: 1,
        damage: 0,
        damageTaken: 0,
        lives: [],
      },
    ],
    series: [
      {
        timestampMs: 60_000,
        teams: [
          { teamId: 100, gold: 2_000, xp: 200 },
          { teamId: 200, gold: 1_500, xp: 150 },
        ],
      },
      {
        timestampMs: 1_200_000,
        teams: [
          { teamId: 100, gold: 50_000, xp: 5_000 },
          { teamId: 200, gold: 45_000, xp: 4_800 },
        ],
      },
    ],
    buildings: [
      {
        timestampMs: 500_000,
        teamId: 100,
        buildingType: 'TOWER_BUILDING',
        laneType: 'MID_LANE',
        towerType: 'OUTER_TURRET',
      },
    ],
  } as MatchTimeline;
  const text = buildAnalysisMessages(detail, () => '', timeline)
    .map((message) => message.content)
    .join('\n');
  assert.ok(text.includes('我的每条命时间线'), text);
  assert.ok(text.includes('第 1 条'), text);
  assert.ok(text.includes('被盲僧击杀'), text);
  assert.ok(text.includes('助攻 拉克丝'), text);
  assert.ok(text.includes('经济差 +0.5k → +5.0k'), text);
  assert.ok(text.includes('推塔 1:0'), text);
  assert.ok(text.includes('禁止编造'), '应明确禁止编造每条命伤害');
});

test('每队最佳：胜方 MVP、负方 SVP', () => {
  const game = {
    participants: [
      { participantId: 1, teamId: 100, stats: { win: true } },
      { participantId: 2, teamId: 100, stats: { win: true } },
      { participantId: 3, teamId: 200, stats: { win: false } },
      { participantId: 4, teamId: 200, stats: { win: false } },
    ],
  } as RawGame;
  const tags = matchBestTags(
    game,
    new Map([
      [1, 60],
      [2, 80],
      [3, 90],
      [4, 70],
    ]),
  );
  assert.equal(tags.size, 2);
  assert.equal(tags.get(2), 'MVP');
  assert.equal(tags.get(3), 'SVP');
});

test('有参团和承伤的“坑”玩家不判逃跑', () => {
  const player = {
    durationMin: 20,
    gold: 9790,
    damage: 5997,
    cs: 2,
    kills: 1,
    deaths: 18,
    assists: 13,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.28,
    damageTaken: 31287,
    heal: 2638,
  };
  const team = [
    player,
    {
      durationMin: 20,
      gold: 15515,
      damage: 49799,
      cs: 43,
      kills: 18,
      deaths: 11,
      assists: 13,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.62,
      damageTaken: 28486,
      heal: 6014,
    },
  ];
  assert.equal(isAfkLikeRelative(player, team), false);
});

test('真正没有参与对局的玩家仍判逃跑', () => {
  const afk = {
    durationMin: 20,
    gold: 3000,
    damage: 500,
    cs: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    visionScore: 0,
    position: 'MID' as Lane,
    killParticipation: 0,
    damageTaken: 1600,
    heal: 0,
  };
  const normal = {
    durationMin: 20,
    gold: 12000,
    damage: 25000,
    cs: 150,
    kills: 8,
    deaths: 4,
    assists: 6,
    visionScore: 30,
    position: 'MID' as Lane,
    killParticipation: 0.5,
    damageTaken: 20000,
    heal: 1000,
  };
  assert.equal(isAfkLikeRelative(afk, [afk, normal]), true);
});

test('时间线证明一直在补刀或参战时撤销逃跑判定', () => {
  const player = {
    durationMin: 20,
    gold: 3000,
    damage: 500,
    cs: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    visionScore: 0,
    position: 'MID' as Lane,
    killParticipation: 0,
    damageTaken: 1600,
    heal: 0,
  };
  const normal = {
    durationMin: 20,
    gold: 12000,
    damage: 25000,
    cs: 150,
    kills: 8,
    deaths: 4,
    assists: 6,
    visionScore: 30,
    position: 'MID' as Lane,
    killParticipation: 0.5,
    damageTaken: 20000,
    heal: 1000,
  };
  assert.equal(
    isAfkLikeRelative(
      { ...player, idleStreakSeconds: AFK_IDLE_VETO_SECONDS - 60 },
      [player, normal],
    ),
    false,
    '时间线证明最多 4 分钟没有补刀或参战，应撤销逃跑判定',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...player, idleStreakSeconds: AFK_IDLE_VETO_SECONDS + 60 },
      [player, normal],
    ),
    true,
    '连续 6 分钟没有补刀或参战时，时间线不能排除逃跑',
  );
  assert.equal(
    isAfkLikeRelative({ ...player, idleStreakSeconds: 0 }, [player, normal]),
    false,
    '全程都有补刀或战斗参与时不应判逃跑',
  );
});

test('时间线显示长时间原地不动时判逃跑', () => {
  const active = {
    durationMin: 19,
    gold: 13000,
    damage: 30000,
    cs: 80,
    kills: 10,
    deaths: 8,
    assists: 20,
    visionScore: 20,
    position: 'MID' as Lane,
    killParticipation: 0.7,
    damageTaken: 25000,
    heal: 1000,
  };
  const normal = { ...active };
  assert.equal(
    isAfkLikeRelative(
      { ...active, stationaryStreakSeconds: AFK_STATIONARY_SECONDS - 1 },
      [active, normal],
    ),
    false,
    '原地不动不到 3 分钟时仍按原有规则判断',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...active, stationaryStreakSeconds: AFK_STATIONARY_SECONDS },
      [active, normal],
    ),
    true,
    '原地不动满 3 分钟时即使前期有击杀助攻也判逃跑',
  );
});

test('短局里时间线证明长时间原地不动也判逃跑', () => {
  // 7 分钟大乱斗：0/2/1、2 补刀，最后一条命从 1:51 起一直站在基地
  const afk = {
    durationMin: 7,
    gold: 3676,
    damage: 1262,
    cs: 2,
    kills: 0,
    deaths: 2,
    assists: 1,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.08,
    damageTaken: 1735,
    heal: 0,
    idleStreakSeconds: 306,
    stationaryStreakSeconds: 306,
  };
  const teammate = {
    durationMin: 7,
    gold: 5855,
    damage: 6435,
    cs: 12,
    kills: 5,
    deaths: 4,
    assists: 4,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.75,
    damageTaken: 5675,
    heal: 140,
  };
  assert.equal(
    isAfkLikeRelative(afk, [afk, teammate]),
    true,
    '不到 8 分钟的短局也应该按时间线的原地不动证据判逃跑',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...afk, idleStreakSeconds: undefined, stationaryStreakSeconds: undefined },
      [afk, teammate],
    ),
    false,
    '没有时间线时，短局不按总伤害和经济强行判逃跑',
  );
  assert.equal(
    isAfkLikeRelative(
      {
        ...afk,
        damage: 4011,
        gold: 5431,
        cs: 13,
        kills: 2,
        assists: 5,
        idleStreakSeconds: 60,
        stationaryStreakSeconds: 60,
      },
      [afk, teammate],
    ),
    false,
    '短局里正常参战、只短暂停留的玩家不判逃跑',
  );
});

test('累计空闲达到 4 分钟且占比 30% 仍判逃跑', () => {
  // 21 分钟大乱斗：每段挂机都不长，但累计 8 分 26 秒没有补刀和战斗
  const player = {
    durationMin: 21,
    gold: 10798,
    damage: 14745,
    cs: 26,
    kills: 2,
    deaths: 5,
    assists: 12,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.39,
    damageTaken: 17480,
    heal: 3368,
    idleStreakSeconds: 212,
    idleAliveSeconds: 506,
    stationaryStreakSeconds: 120,
  };
  const teammates = [
    {
      durationMin: 21,
      gold: 15329,
      damage: 28760,
      cs: 50,
      kills: 14,
      deaths: 12,
      assists: 16,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.83,
      damageTaken: 26731,
      heal: 904,
      idleStreakSeconds: 60,
      idleAliveSeconds: 130,
    },
    {
      durationMin: 21,
      gold: 14644,
      damage: 29200,
      cs: 97,
      kills: 12,
      deaths: 10,
      assists: 11,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.64,
      damageTaken: 23209,
      heal: 2877,
      idleStreakSeconds: 60,
      idleAliveSeconds: 95,
    },
  ];
  assert.equal(
    isAfkLikeRelative(player, [player, ...teammates]),
    true,
    '单次空闲都没到 5 分钟，但累计空闲占了对局 40%，也应按分段挂机判逃跑',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...player, idleAliveSeconds: AFK_TOTAL_IDLE_SECONDS - 1 },
      [player, ...teammates],
    ),
    false,
    '累计空闲不到 4 分钟时不判逃跑',
  );
  const longGame = { ...player, durationMin: 30, idleAliveSeconds: 400 };
  assert.equal(
    isAfkLikeRelative(
      longGame,
      [longGame, ...teammates.map((item) => ({ ...item, durationMin: 30 }))],
    ),
    false,
    '累计空闲占对局不到 30% 时不判逃跑',
  );
});

test('大乱斗后期长时间无补刀和战斗的队友判逃跑', () => {
  // 12/31 00:30 极地大乱斗：远古恐惧最后 4 分 28 秒活着但没有补刀和战斗，
  // 累计空闲 4 分 40 秒占 15 分钟对局的 30.7%，旧阈值 5 分钟/35% 会漏判。
  const player = {
    durationMin: 15.2,
    gold: 8319,
    damage: 11144,
    cs: 11,
    kills: 4,
    deaths: 10,
    assists: 11,
    visionScore: 1,
    position: 'ARAM' as Lane,
    killParticipation: 0.42,
    damageTaken: 20321,
    heal: 2971,
    idleStreakSeconds: 268,
    idleAliveSeconds: 280,
    stationaryStreakSeconds: 71,
  };
  const teammates = [
    { ...player, gold: 13164, damage: 22366, cs: 27, kills: 17, deaths: 14, assists: 5, damageTaken: 24347, heal: 1219, idleStreakSeconds: 11, idleAliveSeconds: 11, stationaryStreakSeconds: 0 },
    { ...player, gold: 10698, damage: 24526, cs: 46, kills: 6, deaths: 4, assists: 24, damageTaken: 18226, heal: 5877, idleStreakSeconds: 0, idleAliveSeconds: 0, stationaryStreakSeconds: 0 },
    { ...player, gold: 9054, damage: 18195, cs: 12, kills: 6, deaths: 12, assists: 10, damageTaken: 36044, heal: 2010, idleStreakSeconds: 0, idleAliveSeconds: 0, stationaryStreakSeconds: 0 },
    { ...player, gold: 9509, damage: 18672, cs: 18, kills: 3, deaths: 12, assists: 18, damageTaken: 24452, heal: 2556, idleStreakSeconds: 1, idleAliveSeconds: 2, stationaryStreakSeconds: 0 },
  ];
  assert.equal(
    isAfkLikeRelative(player, [player, ...teammates]),
    true,
    '后期挂机 4 分 40 秒、占对局 30% 以上时应判逃跑',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...player, idleAliveSeconds: 239 },
      [player, ...teammates],
    ),
    false,
    '累计空闲不足 4 分钟时仍不判逃跑',
  );
});

test('不补刀但承伤在线的坦克不判逃跑', () => {
  // 13 分钟大乱斗，曙光女神只有 1 个补刀，累计 6 分 25 秒没有补刀和击杀参与，
  // 但承伤远高于队友、输出也接近队友，说明一直在前排打架。
  const tank = {
    durationMin: 13,
    gold: 6806,
    damage: 7401,
    cs: 1,
    kills: 1,
    deaths: 8,
    assists: 3,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.18,
    damageTaken: 26288,
    heal: 0,
    idleStreakSeconds: 205,
    idleAliveSeconds: 385,
    stationaryStreakSeconds: 0,
  };
  const teammates = [
    { ...tank, damage: 7559, damageTaken: 17893, kills: 0, deaths: 9, assists: 2, idleAliveSeconds: 84, idleStreakSeconds: 60 },
    { ...tank, damage: 3512, damageTaken: 11902, kills: 1, deaths: 7, assists: 8, idleAliveSeconds: 169, idleStreakSeconds: 59 },
    { ...tank, damage: 7956, damageTaken: 10212, kills: 3, deaths: 6, assists: 6, idleAliveSeconds: 153, idleStreakSeconds: 60 },
    { ...tank, damage: 15471, damageTaken: 21943, kills: 7, deaths: 14, assists: 4, idleAliveSeconds: 85, idleStreakSeconds: 60 },
  ];
  assert.equal(
    isAfkLikeRelative(tank, [tank, ...teammates]),
    false,
    '承伤是队友 1.4 倍、输出接近队友时，不能因为没补刀就判逃跑',
  );
  assert.equal(
    isAfkLikeRelative(
      { ...tank, damage: 800, damageTaken: 900 },
      [tank, ...teammates],
    ),
    true,
    '同样长时间没补刀，但输出和承伤都远低于队友时仍判逃跑',
  );
});

test('详情缓存按时间线复核出短局逃跑玩家', () => {
  const scoreboard = [
    {
      puuid: 'teammate',
      name: '队友',
      championId: 105,
      teamId: 100,
      kills: 5,
      deaths: 4,
      assists: 4,
      cs: 12,
      gold: 5855,
      damage: 6435,
      damageTaken: 5675,
      heal: 140,
      vision: 0,
      position: 'ARAM',
      killParticipation: 0.75,
    },
    {
      puuid: 'afk',
      name: '挂机',
      championId: 22,
      teamId: 100,
      kills: 0,
      deaths: 2,
      assists: 1,
      cs: 2,
      gold: 3676,
      damage: 1262,
      damageTaken: 1735,
      heal: 0,
      vision: 0,
      position: 'ARAM',
      killParticipation: 0.08,
    },
  ];
  const timeline: MatchTimeline = {
    gameId: 9094392691,
    durationMs: 425_892,
    players: [
      {
        participantId: 1,
        puuid: 'teammate',
        name: '队友',
        championId: 105,
        teamId: 100,
        kills: 5,
        deaths: 4,
        assists: 4,
        damage: 6435,
        damageTaken: 5675,
        maxIdleMs: 0,
        maxStationaryMs: 0,
        lives: [],
      },
      {
        participantId: 2,
        puuid: 'afk',
        name: '挂机',
        championId: 22,
        teamId: 100,
        kills: 0,
        deaths: 2,
        assists: 1,
        damage: 1262,
        damageTaken: 1735,
        maxIdleMs: 305_856,
        maxStationaryMs: 305_856,
        lives: [],
      },
    ],
  };
  assert.deepEqual(
    [...afkScoreboardIndexes(scoreboard, timeline, 7)],
    [1],
    '已有详情缓存打开时应按时间线补出 7 分钟短局的逃跑标记',
  );
  assert.deepEqual(
    [...afkScoreboardIndexes(scoreboard, undefined, 7)],
    [],
    '没有存档时间线时保持原样，不额外补逃跑',
  );
});

test('详情缓存按累计空闲补出分段挂机', () => {
  const scoreboard = [
    {
      puuid: 'normal',
      name: '队友',
      championId: 105,
      teamId: 100,
      kills: 14,
      deaths: 12,
      assists: 16,
      cs: 50,
      gold: 15329,
      damage: 28760,
      damageTaken: 26731,
      heal: 904,
      vision: 0,
      position: 'ARAM',
      killParticipation: 0.83,
      durationMin: 21,
    },
    {
      puuid: 'afkish',
      name: '分段挂机',
      championId: 910,
      teamId: 100,
      kills: 2,
      deaths: 5,
      assists: 12,
      cs: 26,
      gold: 10798,
      damage: 14745,
      damageTaken: 17480,
      heal: 3368,
      vision: 0,
      position: 'ARAM',
      killParticipation: 0.39,
      durationMin: 21,
    },
  ];
  const timeline: MatchTimeline = {
    gameId: 9094531938,
    durationMs: 1_263_000,
    players: [
      {
        participantId: 1,
        puuid: 'normal',
        name: '队友',
        championId: 105,
        teamId: 100,
        kills: 14,
        deaths: 12,
        assists: 16,
        damage: 28760,
        damageTaken: 26731,
        idleAliveMs: 129_573,
        maxIdleMs: 60_004,
        maxStationaryMs: 3_340,
        lives: [],
      },
      {
        participantId: 2,
        puuid: 'afkish',
        name: '分段挂机',
        championId: 910,
        teamId: 100,
        kills: 2,
        deaths: 5,
        assists: 12,
        damage: 14745,
        damageTaken: 17480,
        idleAliveMs: 505_931,
        maxIdleMs: 211_655,
        maxStationaryMs: 120_040,
        lives: [],
      },
    ],
  };
  assert.deepEqual(
    [...afkScoreboardIndexes(scoreboard, timeline, 21)],
    [1],
    '单次空闲不足 5 分钟、累计空闲 8 分 26 秒的分段挂机也要补出逃跑标记',
  );
});

test('时间线与存档 participantId 错位时按 puuid 判断逃跑', () => {
  const game: RawGame = {
    gameId: 999,
    queueId: 450,
    gameDuration: 1200,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: {
          win: true,
          kills: 5,
          deaths: 3,
          assists: 10,
          totalDamageDealtToChampions: 30000,
          totalDamageTaken: 25000,
          goldEarned: 13000,
          totalMinionsKilled: 150,
          visionScore: 20,
          totalHeal: 1000,
        },
      },
      {
        participantId: 2,
        teamId: 100,
        championId: 64,
        stats: {
          win: true,
          kills: 0,
          deaths: 0,
          assists: 0,
          totalDamageDealtToChampions: 500,
          totalDamageTaken: 800,
          goldEarned: 4000,
          totalMinionsKilled: 0,
          visionScore: 0,
          totalHeal: 0,
        },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'normal', gameName: '正常', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'afk', gameName: '挂机', tagLine: '0002' } },
    ],
  };
  const timeline: MatchTimeline = {
    gameId: 999,
    durationMs: 1_200_000,
    players: [
      {
        participantId: 1,
        puuid: 'afk',
        name: '挂机',
        championId: 64,
        teamId: 100,
        kills: 0,
        deaths: 0,
        assists: 0,
        damage: 500,
        damageTaken: 800,
        maxStationaryMs: 600_000,
        lives: [],
      },
      {
        participantId: 2,
        puuid: 'normal',
        name: '正常',
        championId: 103,
        teamId: 100,
        kills: 5,
        deaths: 3,
        assists: 10,
        damage: 30000,
        damageTaken: 25000,
        maxStationaryMs: 0,
        lives: [],
      },
    ],
  };
  assert.deepEqual(
    [...afkParticipantIds(game, new Map(), undefined, timeline)],
    [2],
    '应按 puuid 把挂机时长对应到参与者 2，而不是按错位的 participantId',
  );
});

test('极端低输出且高死亡的对局按巨坑封顶', () => {
  const scores = percentileScores([
    {
      kda: 0.78,
      killParticipation: 0.28,
      damageShare: 0.032,
      tankShare: 0.208,
      healShare: 0.146,
      role: 'support' as const,
      deaths: 18,
    },
    {
      kda: 3.2,
      killParticipation: 0.65,
      damageShare: 0.26,
      tankShare: 0.2,
      healShare: 0.1,
      role: 'carry' as const,
      deaths: 8,
    },
  ]);
  assert.ok(scores[0]! < 18, `score=${scores[0]}`);
  assert.equal(badLevelOfScore(scores[0]), 'severe');
});

test('时段统计按本地时间统计时段、星期、周、月、分路和英雄类型', () => {
  const at = (month: number, day: number, hour: number, minute = 0) =>
    new Date(2026, month - 1, day, hour, minute).getTime();
  const summary = summarizeTimeStats([
    {
      gameCreation: at(1, 5, 0, 30),
      win: true,
      tags: [],
      position: 'TOP',
      championId: 103,
    },
    {
      gameCreation: at(1, 5, 1, 59),
      win: false,
      tags: ['队友很坑'],
      position: 'TOP',
      championId: 89,
    },
    {
      gameCreation: at(1, 5, 2, 10),
      win: true,
      tags: ['队友巨坑', '自己小坑'],
      position: 'JUNGLE',
      championId: 64,
    },
    {
      gameCreation: at(1, 11, 23, 10),
      win: false,
      tags: ['队友逃跑'],
      position: 'UTILITY',
      championId: 16,
    },
    {
      gameCreation: at(1, 12, 23, 50),
      win: true,
      tags: ['重开'],
      position: 'MID',
      championId: 103,
    },
    {
      gameCreation: at(2, 2, 20, 0),
      win: true,
      tags: [],
      position: 'MID',
      championId: 103,
    },
  ]);
  assert.equal(summary.totalGames, 5);
  assert.equal(summary.wins, 3);
  assert.equal(summary.winRate, 0.6);
  assert.equal(summary.dimensions.hour.length, 12);
  assert.equal(summary.dimensions.weekday.length, 7);
  assert.equal(summary.dimensions.type.length, 7);

  const early = summary.dimensions.hour[0];
  assert.ok(early);
  assert.equal(early.label, '00:00-02:00');
  assert.equal(early.games, 2);
  assert.equal(early.wins, 1);
  assert.equal(early.losses, 1);
  assert.equal(early.teammateBadGames, 1);
  assert.equal(early.selfBadGames, 0);

  const morning = summary.dimensions.hour[1];
  assert.ok(morning);
  assert.equal(morning.games, 1);
  assert.equal(morning.wins, 1);
  assert.equal(morning.teammateBadGames, 1);
  assert.equal(morning.selfBadGames, 1);

  const late = summary.dimensions.hour[11];
  assert.ok(late);
  assert.equal(late.games, 1);
  assert.equal(late.wins, 0);
  assert.equal(late.teammateBadGames, 1);
  assert.equal(late.teammateBadRate, 1);

  const monday = summary.dimensions.weekday[0];
  assert.ok(monday);
  assert.equal(monday.label, '周一');
  assert.equal(monday.games, 4);
  assert.equal(monday.wins, 3);
  assert.equal(monday.teammateBadGames, 2);
  assert.equal(monday.selfBadGames, 1);

  const sunday = summary.dimensions.weekday[6];
  assert.ok(sunday);
  assert.equal(sunday.label, '周日');
  assert.equal(sunday.games, 1);
  assert.equal(sunday.wins, 0);

  assert.equal(summary.dimensions.week.length, 2, '周维度返回全部有对局的周，不按 12 周截断');
  assert.equal(summary.dimensions.week[0]?.key, '2026-01-05', '周维度按时间升序');
  const firstWeek = summary.dimensions.week.find((bucket) => bucket.key === '2026-01-05');
  assert.ok(firstWeek);
  assert.equal(firstWeek.label, '01/05-01/11');
  assert.equal(firstWeek.games, 4);
  assert.equal(firstWeek.wins, 2);
  assert.equal(firstWeek.teammateBadGames, 3);
  assert.equal(firstWeek.selfBadGames, 1);

  const secondWeek = summary.dimensions.week.find((bucket) => bucket.key === '2026-02-02');
  assert.ok(secondWeek);
  assert.equal(secondWeek.games, 1);
  assert.equal(secondWeek.wins, 1);

  assert.equal(summary.dimensions.month.length, 2, '月维度返回全部有对局的月，不按 12 个月截断');
  assert.equal(summary.dimensions.month[0]?.key, '2026-01', '月维度按时间升序');
  const january = summary.dimensions.month.find((bucket) => bucket.key === '2026-01');
  assert.ok(january);
  assert.equal(january.games, 4);
  assert.equal(january.wins, 2);
  assert.equal(january.teammateBadGames, 3);
  assert.equal(january.selfBadGames, 1);

  const february = summary.dimensions.month.find((bucket) => bucket.key === '2026-02');
  assert.ok(february);
  assert.equal(february.games, 1);
  assert.equal(february.wins, 1);

  const top = summary.dimensions.position.find((bucket) => bucket.key === 'pos-top');
  assert.ok(top);
  assert.equal(top.label, '上单');
  assert.equal(top.games, 2);
  assert.equal(top.wins, 1);
  assert.equal(top.teammateBadGames, 1);

  const jungle = summary.dimensions.position.find((bucket) => bucket.key === 'pos-jungle');
  assert.ok(jungle);
  assert.equal(jungle.label, '打野');
  assert.equal(jungle.games, 1);
  assert.equal(jungle.wins, 1);
  assert.equal(jungle.selfBadGames, 1);

  const support = summary.dimensions.position.find((bucket) => bucket.key === 'pos-support');
  assert.ok(support);
  assert.equal(support.label, '辅助');
  assert.equal(support.games, 1);
  assert.equal(support.wins, 0);
  assert.equal(support.teammateBadGames, 1);

  const mage = summary.dimensions.type.find((bucket) => bucket.key === 'type-mage');
  assert.ok(mage);
  assert.equal(mage.label, '法师');
  assert.equal(mage.games, 2);
  assert.equal(mage.wins, 2);

  const tank = summary.dimensions.type.find((bucket) => bucket.key === 'type-tank');
  assert.ok(tank);
  assert.equal(tank.games, 1);
  assert.equal(tank.wins, 0);

  const fighter = summary.dimensions.type.find((bucket) => bucket.key === 'type-fighter');
  assert.ok(fighter);
  assert.equal(fighter.games, 1);
  assert.equal(fighter.wins, 1);
  assert.equal(fighter.selfBadGames, 1);

  const supportType = summary.dimensions.type.find((bucket) => bucket.key === 'type-support');
  assert.ok(supportType);
  assert.equal(supportType.label, '辅助');
  assert.equal(supportType.games, 1);
  assert.equal(supportType.wins, 0);
});

test('时段统计按天汇总有对局的日子，胜率与评分正确', () => {
  const at = (month: number, day: number, hour: number, minute = 0) =>
    new Date(2026, month - 1, day, hour, minute).getTime();
  const summary = summarizeTimeStats([
    { gameCreation: at(3, 1, 23, 50), win: true, tags: [], score: 80 },
    { gameCreation: at(3, 2, 0, 10), win: false, tags: [], score: 60 },
    { gameCreation: at(3, 2, 21, 0), win: true, tags: ['重开'], score: 100 },
    { gameCreation: at(3, 8, 12, 0), win: true, tags: [] },
  ]);

  assert.equal(summary.totalGames, 3);
  // 只返回有对局的日子，不补空白日；按日期升序
  assert.equal(summary.dimensions.day.length, 3);

  const firstDay = summary.dimensions.day[0];
  assert.ok(firstDay);
  assert.equal(firstDay.key, '2026-03-01');
  assert.equal(firstDay.games, 1);

  const lastDay = summary.dimensions.day[2];
  assert.ok(lastDay);
  assert.equal(lastDay.key, '2026-03-08');
  assert.equal(lastDay.label, '03/08 周日', '按天维度要带上星期几');
  assert.equal(lastDay.games, 1);
  assert.equal(lastDay.wins, 1);
  assert.equal(lastDay.scoreGames, 0);

  const mar1 = summary.dimensions.day.find((bucket) => bucket.key === '2026-03-01');
  assert.ok(mar1);
  assert.equal(mar1.label, '03/01 周日');
  assert.equal(mar1.games, 1);
  assert.equal(mar1.wins, 1);
  assert.equal(mar1.avgScore, 80);

  // 重开不计入，所以 03/02 只有一场失败
  const mar2 = summary.dimensions.day.find((bucket) => bucket.key === '2026-03-02');
  assert.ok(mar2);
  assert.equal(mar2.label, '03/02 周一');
  assert.equal(mar2.games, 1);
  assert.equal(mar2.wins, 0);
  assert.equal(mar2.scoreGames, 1);
  assert.equal(mar2.avgScore, 60);
});

test('英雄类型雷达按场次加权汇总我和所有玩家', () => {
  const sample = (
    championId: number,
    allGames: number,
    selfGames: number,
    all: TypeRadarSample['all'],
    self: TypeRadarSample['self'],
  ): TypeRadarSample => ({ championId, allGames, selfGames, all, self });
  const entries = buildTypeRadar([
    sample(
      103,
      10,
      4,
      { kp: 50, gpm: 400, kda: 3, dtpm: 1000, dpm: 1500, hpm: 100 },
      { kp: 60, gpm: 500, kda: 4, dtpm: 1200, dpm: 1800, hpm: 120 },
    ),
    sample(
      1,
      30,
      2,
      { kp: 70, gpm: 300, kda: 5, dtpm: 800, dpm: 1200, hpm: 50 },
      { kp: 80, gpm: 350, kda: 6, dtpm: 900, dpm: 1300, hpm: 60 },
    ),
  ]);

  assert.equal(entries.length, 7);
  const mage = entries.find((entry) => entry.key === 'type-mage');
  assert.ok(mage);
  assert.equal(mage.selfGames, 6);
  assert.equal(mage.allGames, 40);

  const kp = mage.metrics.find((metric) => metric.label === '参团');
  assert.ok(kp);
  assert.equal(kp.all, 65);
  assert.equal(kp.self, 66.7);
  assert.equal(kp.allText, '65%');
  assert.equal(kp.selfText, '67%');

  const gpm = mage.metrics.find((metric) => metric.label === '经济');
  assert.ok(gpm);
  assert.equal(gpm.all, 325);
  assert.equal(gpm.self, 450);

  assert.equal(championTypeKey(103), 'type-mage');
  assert.equal(championTypeKey(7), 'type-assassin');
  assert.equal(championTypeKey(999999), 'type-default');
});

test('英雄类型雷达附带我的常用英雄和全体数据', () => {
  const champion = (
    championId: number,
    championName: string,
    games: number,
    avgScore: number,
  ) => ({
    championId,
    championName,
    games,
    winRate: 0.5,
    avgScore,
    avgRank: 4,
  });
  const types = attachTypeChampions(buildTypeRadar([]), [
    champion(103, '九尾妖狐', 6, 61),
    champion(1, '黑暗之女', 9, 55),
    champion(45, '邪恶小法师', 3, 70),
    champion(7, '诡术妖姬', 4, 48),
  ]);

  const mage = types.find((entry) => entry.key === 'type-mage');
  assert.ok(mage);
  assert.equal(mage.championCount, 3, '法师一共 3 个英雄');
  assert.deepEqual(
    mage.champions?.map((item) => item.championName),
    ['黑暗之女', '九尾妖狐', '邪恶小法师'],
    '法师英雄按场次从高到低排列',
  );

  const assassin = types.find((entry) => entry.key === 'type-assassin');
  assert.ok(assassin);
  assert.equal(assassin.championCount, 1);
  assert.equal(assassin.champions?.[0]?.championName, '诡术妖姬');

  const tank = types.find((entry) => entry.key === 'type-tank');
  assert.ok(tank);
  assert.equal(tank.championCount, undefined, '没玩过的类型不附带英雄列表');

  const limited = attachTypeChampions(
    buildTypeRadar([]),
    [
      champion(103, '九尾妖狐', 9, 60),
      champion(1, '黑暗之女', 8, 61),
      champion(45, '邪恶小法师', 7, 62),
    ],
    2,
  );
  const limitedMage = limited.find((entry) => entry.key === 'type-mage');
  assert.equal(limitedMage?.championCount, 3, 'championCount 仍记录该类型全部英雄数');
  assert.equal(limitedMage?.champions?.length, 2, '列表只保留前 2 个');

  const withOverall = attachTypeChampions(
    buildTypeRadar([]),
    [champion(103, '九尾妖狐', 6, 61)],
    10,
    new Map([
      [103, { games: 12000, winRate: 0.51, avgScore: 55.2, avgRank: 4.9 }],
    ]),
  );
  const overallMage = withOverall.find((entry) => entry.key === 'type-mage');
  assert.deepEqual(
    overallMage?.champions?.[0]?.overall,
    { games: 12000, winRate: 0.51, avgScore: 55.2, avgRank: 4.9 },
    '英雄行附带全体场次 / 胜率 / 平均分 / 平均排名',
  );
});

test('单个英雄雷达直接使用该英雄的平均值', () => {
  const radar = buildChampionRadar(
    {
      championId: 103,
      allGames: 100,
      selfGames: 20,
      all: { kp: 55, gpm: 400, kda: 3, dtpm: 1000, dpm: 1500, hpm: 100 },
      self: { kp: 60, gpm: 500, kda: 4, dtpm: 1200, dpm: 1800, hpm: 120 },
    },
    103,
    {
      self: { games: 20, winRate: 0.6, avgScore: 62.4, avgRank: 3.2 },
      all: { games: 100, winRate: 0.5, avgScore: 58.7, avgRank: 4.1 },
    },
  );
  assert.equal(radar.championId, 103);
  assert.equal(radar.selfGames, 20);
  assert.equal(radar.allGames, 100);
  assert.equal(radar.self.winRate, 0.6);
  assert.equal(radar.self.avgScore, 62.4);
  assert.equal(radar.self.avgRank, 3.2);
  assert.equal(radar.all.winRate, 0.5);
  assert.equal(radar.all.avgScore, 58.7);
  assert.equal(radar.all.avgRank, 4.1);

  const kp = radar.metrics.find((metric) => metric.label === '参团');
  assert.ok(kp);
  assert.equal(kp.self, 60);
  assert.equal(kp.all, 55);
  assert.equal(kp.selfText, '60%');
  assert.equal(kp.allText, '55%');

  const damage = radar.metrics.find((metric) => metric.label === '伤害');
  assert.ok(damage);
  assert.equal(damage.self, 1800);
  assert.equal(damage.selfText, '1.80k');

  const kda = radar.metrics.find((metric) => metric.label === 'KDA');
  assert.ok(kda);
  assert.equal(kda.self, 4);
  assert.equal(kda.selfText, '4.00');
  assert.equal(kda.allText, '3.00');
});

test('整装统计按场次去重并计算百分比', () => {
  const result = summarizeChampionItems(
    [
      [6655, 3020, 6655],
      [6655],
      [0, 0],
    ],
    [
      [6655],
      [3020],
      [6655, 3020],
    ],
  );

  assert.equal(result.selfGames, 2);
  assert.equal(result.allGames, 3);

  const selfLuden = result.self.find((stat) => stat.itemId === 6655);
  assert.ok(selfLuden);
  assert.equal(selfLuden.count, 2);
  assert.equal(selfLuden.rate, 1);

  const selfZhonya = result.self.find((stat) => stat.itemId === 3020);
  assert.ok(selfZhonya);
  assert.equal(selfZhonya.count, 1);
  assert.equal(selfZhonya.rate, 0.5);

  assert.equal(result.all.find((stat) => stat.itemId === 6655)?.count, 2);
  assert.equal(result.all.find((stat) => stat.itemId === 3020)?.count, 2);
});

test('时段统计使用当前坑线重新判断结果', () => {
  const summary = summarizeTimeStats([
    {
      gameCreation: new Date(2026, 0, 5, 1, 0).getTime(),
      win: true,
      tags: [],
      teammateBad: true,
      selfBad: true,
    },
  ]);
  const early = summary.dimensions.hour[0];
  assert.ok(early);
  assert.equal(early.teammateBadGames, 1);
  assert.equal(early.selfBadGames, 1);
});

test('时段统计按各维度汇总平均评分并忽略缺失评分', () => {
  const at = (day: number, hour: number) => new Date(2026, 0, day, hour, 30).getTime();
  const summary = summarizeTimeStats([
    {
      gameCreation: at(5, 0),
      win: true,
      tags: [],
      position: 'TOP',
      championId: 103,
      score: 80,
    },
    {
      gameCreation: at(5, 1),
      win: false,
      tags: [],
      position: 'TOP',
      championId: 103,
      score: 60,
    },
    {
      gameCreation: at(5, 3),
      win: true,
      tags: [],
      position: 'JUNGLE',
      championId: 64,
      score: 55.5,
    },
    {
      gameCreation: at(5, 3),
      win: false,
      tags: [],
      position: 'JUNGLE',
      championId: 64,
    },
    {
      gameCreation: at(5, 0),
      win: true,
      tags: ['重开'],
      position: 'MID',
      championId: 103,
      score: 100,
    },
  ]);

  assert.equal(summary.totalGames, 4);
  assert.equal(summary.scoreGames, 3);
  assert.equal(summary.avgScore, 65.2);

  const early = summary.dimensions.hour[0];
  assert.ok(early);
  assert.equal(early.games, 2);
  assert.equal(early.scoreGames, 2);
  assert.equal(early.avgScore, 70);
  assert.equal(early.bestScore, 80);
  assert.equal(early.worstScore, 60);
  assert.equal(early.grade, 'A');

  const morning = summary.dimensions.hour[1];
  assert.ok(morning);
  assert.equal(morning.games, 2);
  assert.equal(morning.scoreGames, 1);
  assert.equal(morning.avgScore, 55.5);
  assert.equal(morning.grade, 'C');

  const noScore = summary.dimensions.hour[2];
  assert.ok(noScore);
  assert.equal(noScore.games, 0);
  assert.equal(noScore.scoreGames, 0);
  assert.equal(noScore.grade, undefined);

  const top = summary.dimensions.position.find((bucket) => bucket.key === 'pos-top');
  assert.ok(top);
  assert.equal(top.scoreGames, 2);
  assert.equal(top.avgScore, 70);

  const jungle = summary.dimensions.position.find((bucket) => bucket.key === 'pos-jungle');
  assert.ok(jungle);
  assert.equal(jungle.games, 2);
  assert.equal(jungle.scoreGames, 1);
  assert.equal(jungle.avgScore, 55.5);

  const remakeOnly = summary.dimensions.position.find((bucket) => bucket.key === 'pos-mid');
  assert.ok(remakeOnly);
  assert.equal(remakeOnly.games, 0);
  assert.equal(remakeOnly.scoreGames, 0);
});

test('英雄熟练度综合场次和表现并随样本增长', () => {
  const oneGame = championProficiency({
    games: 1,
    winRate: 1,
    avgScore: 80,
    bestScore: 80,
  });
  const tenGames = championProficiency({
    games: 10,
    winRate: 0.6,
    avgScore: 65,
    bestScore: 80,
  });
  const hundredGames = championProficiency({
    games: 100,
    winRate: 0.55,
    avgScore: 70,
    bestScore: 90,
  });

  assert.ok(oneGame > 0 && oneGame < 20, `oneGame=${oneGame}`);
  assert.ok(tenGames > 30 && tenGames < 55, `tenGames=${tenGames}`);
  assert.ok(hundredGames > 70 && hundredGames < 90, `hundredGames=${hundredGames}`);
  assert.ok(oneGame < tenGames && tenGames < hundredGames);
  assert.equal(
    championProficiency({ games: 0, winRate: 1, avgScore: 100, bestScore: 100 }),
    0,
  );
});

test('坑场次只统计 30 分以下，包含小坑、很坑和巨坑', () => {
  const summary = summarize([
    makeGame(1, 'MID', { score: 30 }),
    makeGame(2, 'MID', { score: 29.9 }),
    makeGame(3, 'MID', { score: 25 }),
    makeGame(4, 'MID', { score: 24.9 }),
    makeGame(5, 'MID', { score: 19.9 }),
    makeGame(6, 'MID', { score: 35 }),
  ]);
  assert.equal(summary.games, 6);
  assert.equal(summary.pitGames, 4);
});

test('高分场次只统计 60 分及以上', () => {
  const summary = summarize([
    makeGame(1, 'MID', { score: 60 }),
    makeGame(2, 'MID', { score: 59.9 }),
    makeGame(3, 'MID', { score: 75 }),
    makeGame(4, 'MID', { score: 80 }),
    makeGame(5, 'MID', { score: 45 }),
  ]);
  assert.equal(summary.games, 5);
  assert.equal(summary.highScoreGames, 3);
});

test('识别同队共享 teamParticipantId 的开黑玩家', () => {
  const sizes = premadeSizesByPuuid([
    [
      { puuid: 'a', teamParticipantId: 1 },
      { puuid: 'b', teamParticipantId: 1 },
      { puuid: 'c', teamParticipantId: 2 },
    ],
    [
      { puuid: 'd', teamParticipantId: 1 },
      { puuid: 'e', teamParticipantId: 1 },
    ],
  ]);
  assert.equal(sizes.get('a'), 2);
  assert.equal(sizes.get('b'), 2);
  assert.equal(sizes.get('c'), undefined);
  assert.equal(sizes.get('d'), 2);
  assert.equal(sizes.get('e'), 2);
  assert.equal(sizes.size, 4);
});

test('历史对局按最近同队同局推断开黑分组', () => {
  const game = (gameId: number, teamId: number) => ({ gameId, teamId });
  const sizes = premadeSizesFromGames(
    [
      {
        puuid: 'duo-a',
        isEnemy: true,
        games: [game(1, 100), game(2, 100), game(3, 100), game(4, 100)],
      },
      {
        puuid: 'duo-b',
        isEnemy: true,
        games: [game(1, 100), game(2, 100), game(3, 100)],
      },
      {
        puuid: 'random-a',
        isEnemy: true,
        games: [game(1, 100), game(5, 100), game(6, 100)],
      },
      {
        puuid: 'random-b',
        isEnemy: true,
        games: [game(1, 100), game(5, 200), game(6, 200)],
      },
      {
        puuid: 'trio-a',
        isEnemy: false,
        games: [game(1, 200), game(7, 200), game(8, 200)],
      },
      {
        puuid: 'trio-b',
        isEnemy: false,
        games: [game(1, 200), game(7, 200), game(8, 200)],
      },
      {
        puuid: 'trio-c',
        isEnemy: false,
        games: [game(1, 200), game(7, 200), game(8, 200)],
      },
    ],
    1,
  );
  assert.equal(sizes.get('duo-a'), 2, '两场同队同局应识别为双排');
  assert.equal(sizes.get('duo-b'), 2);
  assert.equal(sizes.get('random-a'), undefined, '同局但不同队不应算开黑');
  assert.equal(sizes.get('random-b'), undefined);
  assert.equal(sizes.get('trio-a'), 3, '三人共同同队同局应识别为三排');
  assert.equal(sizes.get('trio-b'), 3);
  assert.equal(sizes.get('trio-c'), 3);
});

test('只有一场同队同局时不标开黑，避免随机重排误判', () => {
  const sizes = premadeSizesFromGames(
    [
      { puuid: 'a', isEnemy: true, games: [{ gameId: 10, teamId: 100 }] },
      { puuid: 'b', isEnemy: true, games: [{ gameId: 10, teamId: 100 }] },
    ],
    10,
  );
  assert.equal(sizes.size, 0);
});

function surrenderRawGame(options: {
  playerWin?: boolean;
  surrender?: boolean;
  early?: boolean;
  myGold?: number;
  enemyGold?: number;
  myKills?: number;
  enemyKills?: number;
}): RawGame {
  const playerWin = options.playerWin ?? false;
  const loserTeam = playerWin ? 200 : 100;
  const team = (teamId: number, win: boolean, gold: number, kills: number, index: number) => ({
    participantId: teamId === 100 ? index + 1 : index + 3,
    teamId,
    puuid: teamId === 100 ? 'me' : `enemy-${index}`,
    championId: 10 + index,
    stats: {
      win,
      kills,
      deaths: 3,
      assists: 6,
      goldEarned: gold,
      totalMinionsKilled: 80,
      neutralMinionsKilled: 5,
      totalDamageDealtToChampions: 15_000,
      totalDamageTaken: 9_000,
      visionScore: 18,
      gameEndedInSurrender: teamId === loserTeam && Boolean(options.surrender),
      gameEndedInEarlySurrender: teamId === loserTeam && Boolean(options.early),
    },
  });
  return {
    gameId: 9001,
    queueId: 420,
    gameDuration: 900,
    gameCreation: Date.now(),
    participants: [
      team(100, playerWin, options.myGold ?? 8_000, options.myKills ?? 8, 0),
      team(100, playerWin, options.myGold ?? 8_000, options.myKills ?? 8, 1),
      team(200, !playerWin, options.enemyGold ?? 8_000, options.enemyKills ?? 8, 0),
      team(200, !playerWin, options.enemyGold ?? 8_000, options.enemyKills ?? 8, 1),
    ],
  };
}

test('结算里领先时投降：标记为优势投降', () => {
  const game = surrenderRawGame({
    myGold: 12_000,
    enemyGold: 9_000,
    myKills: 14,
    enemyKills: 7,
    surrender: true,
  });
  const me = game.participants?.[0]!;
  const info = gameSurrenderInfo(game, me);
  assert.deepEqual(info, { surrendered: true, ahead: true });

  const analyzed = analyzeGame(game, { puuid: 'me' }, new Map());
  assert.equal(analyzed?.surrendered, true);
  assert.equal(analyzed?.aheadAtSurrender, true, '单场分析要保留优势投降字段');
});

test('落后时投降不算优势投降，赢局和重开也不算', () => {
  const behind = surrenderRawGame({
    myGold: 7_000,
    enemyGold: 13_000,
    myKills: 5,
    enemyKills: 16,
    surrender: true,
  });
  assert.deepEqual(gameSurrenderInfo(behind, behind.participants?.[0]!), {
    surrendered: true,
    ahead: false,
  });

  const won = surrenderRawGame({ playerWin: true, surrender: true });
  assert.equal(gameSurrenderInfo(won, won.participants?.[0]!).surrendered, false);

  const remake = surrenderRawGame({ surrender: true, early: true });
  assert.equal(
    gameSurrenderInfo(remake, remake.participants?.[0]!).surrendered,
    false,
    'early surrender 是重开，不能当成故意投降',
  );
});

function suspectReport(
  summonerId: number,
  options: { aheadSurrenders: number; extraLosses?: number; premadeSize?: number },
): PlayerReport {
  const games = [
    ...Array.from({ length: options.aheadSurrenders }, (_, index) =>
      makeGame(index, 'MID', { win: false, surrendered: true, aheadAtSurrender: true }),
    ),
    ...Array.from({ length: options.extraLosses ?? 0 }, (_, index) =>
      makeGame(options.aheadSurrenders + index, 'MID', { win: false }),
    ),
  ];
  return {
    summonerId,
    puuid: `suspect-${summonerId}`,
    displayName: `嫌疑人${summonerId}`,
    games,
    rating: 48,
    labels: [],
    premadeSize: options.premadeSize,
    premadeSource: options.premadeSize ? 'history' : undefined,
    surrenderRisk: surrenderRiskOf({ games }),
  } as PlayerReport;
}

test('反复优势投降加连败才贴标签，单次领先投降不贴', () => {
  const clear = suspectReport(2, { aheadSurrenders: 3, extraLosses: 1 });
  assert.ok(clear.surrenderRisk);
  assert.equal(clear.surrenderRisk.aheadSurrenders, 3);
  assert.equal(clear.surrenderRisk.lossStreak, 4);
  assert.equal(isSurrenderSuspect(clear.surrenderRisk), true);

  const single = suspectReport(3, { aheadSurrenders: 1, extraLosses: 3 });
  assert.ok(single.surrenderRisk);
  assert.equal(isSurrenderSuspect(single.surrenderRisk), false, '只有一场优势投降不能定性');

  const clean = {
    summonerId: 4,
    displayName: '正常玩家',
    games: [makeGame(0, 'MID', { win: false }), makeGame(1, 'MID', { win: true })],
  } as PlayerReport;
  assert.equal(surrenderRiskOf(clean), undefined, '没有投降记录时不下结论');
});

test('选人阶段：4 人开黑反复领先投降时给出醒目避坑提示', () => {
  const local = { summonerId: 1, displayName: '我', games: [], rating: 70, labels: [] } as PlayerReport;
  const mates = [2, 3, 4, 5].map((id) =>
    suspectReport(id, { aheadSurrenders: 3, extraLosses: 1, premadeSize: 4 }),
  );
  const warning = detectSurrenderWarning([local, ...mates], {
    summonerId: 1,
    displayName: '我',
  });
  assert.ok(warning, '应当生成避坑提示');
  assert.equal(warning.level, 'high');
  assert.equal(warning.groupSize, 4);
  assert.equal(warning.suspects.length, 4);
  assert.ok(warning.title.includes('4 人开黑车队'), warning.title);
  assert.ok(warning.detail.includes('嫌疑人2'), warning.detail);
  assert.ok(!warning.detail.includes('我最近'), '本人不能混进被提醒的名单');
});

test('选人阶段：没有开黑证据或本人有特征时不误报', () => {
  const local = { summonerId: 1, displayName: '我', games: [], rating: 70, labels: [] } as PlayerReport;
  const normal = { summonerId: 2, displayName: '路人', games: [], rating: 55, labels: [] } as PlayerReport;
  assert.equal(
    detectSurrenderWarning([local, normal], { summonerId: 1, displayName: '我' }),
    undefined,
    '没有可疑队友时不显示横幅',
  );

  const selfSuspect = suspectReport(1, { aheadSurrenders: 4, extraLosses: 2 });
  selfSuspect.displayName = '我';
  const warning = detectSurrenderWarning([selfSuspect, normal], {
    summonerId: 1,
    displayName: '我',
  });
  assert.equal(warning, undefined, '本人的连败不是要避的坑');
});

test('低伤害低承伤但 KDA 好看的局判为挂机', () => {
  const player = {
    durationMin: 21,
    gold: 11802,
    damage: 5817,
    cs: 17,
    kills: 5,
    deaths: 2,
    assists: 9,
    visionScore: 0,
    position: 'ARAM' as Lane,
    killParticipation: 0.25,
    damageTaken: 6971,
    heal: 1737,
  };
  const team = [
    player,
    {
      durationMin: 21,
      gold: 15954,
      damage: 48563,
      cs: 49,
      kills: 17,
      deaths: 12,
      assists: 28,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.804,
      damageTaken: 46899,
      heal: 8889,
    },
    {
      durationMin: 21,
      gold: 13018,
      damage: 58206,
      cs: 68,
      kills: 3,
      deaths: 20,
      assists: 28,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.554,
      damageTaken: 39588,
      heal: 3589,
    },
    {
      durationMin: 21,
      gold: 13301,
      damage: 29094,
      cs: 34,
      kills: 6,
      deaths: 15,
      assists: 24,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.536,
      damageTaken: 51620,
      heal: 3521,
    },
    {
      durationMin: 21,
      gold: 17596,
      damage: 92438,
      cs: 35,
      kills: 25,
      deaths: 13,
      assists: 20,
      visionScore: 0,
      position: 'ARAM' as Lane,
      killParticipation: 0.804,
      damageTaken: 74100,
      heal: 32456,
    },
  ];
  assert.equal(isAfkLikeRelative(player, team), true);
});

test('低伤害低承伤低死亡的保 KDA 局评分也封顶', () => {
  const scores = percentileScores([
    {
      kda: 7,
      killParticipation: 0.25,
      damageShare: 0.025,
      tankShare: 0.032,
      healShare: 0.035,
      role: 'carry' as const,
      deaths: 2,
    },
    {
      kda: 3.5,
      killParticipation: 0.8,
      damageShare: 0.4,
      tankShare: 0.34,
      healShare: 0.65,
      role: 'fighter' as const,
      deaths: 13,
    },
  ]);
  assert.ok(scores[0]! < 18, `score=${scores[0]}`);
  assert.equal(badLevelOfScore(scores[0]), 'severe');
});

console.log('incremental');
test('增量更新只接收当前模式的新对局', () => {
  assert.equal(matchesGameContext({ queueId: 450 }, { queueId: 420, mode: 'SR' }), false);
  assert.equal(matchesGameContext({ queueId: 420 }, { queueId: 420, mode: 'SR' }), true);
  assert.equal(matchesGameContext({ queueId: 440 }, { queueId: 420, mode: 'SR' }), false);
  assert.equal(matchesGameContext({ queueId: 1700 }, { queueId: 450, mode: 'ARAM' }), false);
  assert.equal(matchesGameContext({ queueId: 450 }, undefined), true);
});

test('增量更新只补新对局并保持最近 N 场', () => {
  const previous = [
    makeGame(1, 'MID', { gameCreation: 2_000 }),
    makeGame(2, 'MID', { gameCreation: 1_000 }),
  ];
  const added = [makeGame(3, 'MID', { gameCreation: 3_000 })];
  const merged = mergeIncrementalGames(added, previous, 2);
  assert.deepEqual(
    merged.map((game) => game.gameId),
    [1003, 1001],
  );
  assert.equal(merged.length, 2);
});

test('增量更新会对重复对局去重', () => {
  const game = makeGame(1, 'MID');
  const merged = mergeIncrementalGames([game], [game], 10);
  assert.equal(merged.length, 1);
});

test('客户端只给 1 场时用存档补齐到目标场次', () => {
  const fromClient = [makeGame(1, 'ARAM', { queueId: 450, gameCreation: 5_000 })];
  const archived = [
    makeGame(2, 'ARAM', { queueId: 450, gameCreation: 4_000 }),
    makeGame(3, 'ARAM', { queueId: 450, gameCreation: 3_000 }),
    makeGame(4, 'ARAM', { queueId: 450, gameCreation: 2_000 }),
  ];
  const merged = mergeIncrementalGames(fromClient, archived, 10);
  assert.deepEqual(
    merged.map((game) => game.gameId),
    [1001, 1002, 1003, 1004],
  );
});

console.log('eog');
test('结算数据可转换成可评分的对局', () => {
  const block = {
    gameId: 9_001,
    queueId: 450,
    gameMode: 'ARAM',
    gameLength: 1_200,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 103,
            summonerId: 11,
            summonerName: 'A',
            stats: { CHAMPIONS_KILLED: 10, NUM_DEATHS: 2, ASSISTS: 20 },
          },
          {
            championId: 22,
            summonerId: 12,
            summonerName: 'B',
            stats: { CHAMPIONS_KILLED: 3, NUM_DEATHS: 5, ASSISTS: 15 },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          {
            championId: 1,
            summonerId: 21,
            summonerName: 'C',
            stats: { CHAMPIONS_KILLED: 2, NUM_DEATHS: 6, ASSISTS: 8 },
          },
          {
            championId: 2,
            summonerId: 22,
            summonerName: 'D',
            stats: { CHAMPIONS_KILLED: 1, NUM_DEATHS: 7, ASSISTS: 6 },
          },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(
    block,
    [{ puuid: 'p1' }, { puuid: 'p2' }, { puuid: 'p3' }, { puuid: 'p4' }],
    5_000_000,
  );
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(game.gameId, 9_001);
  assert.equal(game.gameCreation, 5_000_000 - 1_200_000);
  assert.equal(game.participants?.length, 4);
  assert.equal(game.participants?.[0]?.stats?.kills, 10);
  assert.equal(game.participants?.[0]?.stats?.win, true);
  assert.equal(game.participants?.[2]?.stats?.win, false);
  assert.equal(game.participantIdentities?.[0]?.player?.puuid, 'p1');
});

test('结算数据缺少 puuid 时不生成对局', () => {
  const block = {
    gameId: 9_002,
    queueId: 450,
    gameLength: 1_200,
    teams: [
      { teamId: 100, isWinningTeam: true, players: [{ championId: 1 }] },
      { teamId: 200, isWinningTeam: false, players: [{ championId: 2 }] },
    ],
  };
  assert.equal(endOfGameToRawGame(block, [{ puuid: '' }, { puuid: 'p2' }]), undefined);
});

test('结算数据只有 queueType 时也能识别队列', () => {
  const block = {
    gameId: 9_004,
    queueType: 'ARAM_UNRANKED_5x5',
    gameMode: 'ARAM',
    gameLength: 1_165,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [{ championId: 113, summonerId: 11, stats: { WIN: 1 } }],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [{ championId: 1, summonerId: 22, stats: { WIN: 0 } }],
      },
    ],
  };
  const game = endOfGameToRawGame(
    block,
    [{ puuid: 'p1' }, { puuid: 'p2' }],
    5_000_000,
  );
  assert.equal(game?.queueId, 450, 'queueType 应映射成大乱斗队列');
  assert.equal(game?.gameMode, 'ARAM');
  assert.equal(game?.participants?.length, 2);
});

test('结算数据只有小写统计字段时也能解析', () => {
  const block = {
    gameId: 9_005,
    queueId: 420,
    gameLength: 1_800,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 1,
            summonerId: 11,
            stats: {
              WIN: 1,
              kills: 7,
              deaths: 3,
              assists: 9,
              goldEarned: 12_345,
              totalDamageDealtToChampions: 23_456,
              totalDamageTaken: 18_000,
              totalHeal: 1_500,
              visionScore: 21,
              totalMinionsKilled: 180,
              neutralMinionsKilled: 4,
              largestKillingSpree: 5,
              doubleKills: 1,
              tripleKills: 0,
              quadraKills: 0,
              pentaKills: 0,
              turretKills: 2,
              firstBloodKill: 1,
            },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [{ championId: 2, summonerId: 22, stats: { WIN: 0 } }],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  const stats = game?.participants?.[0]?.stats;
  assert.equal(stats?.kills, 7);
  assert.equal(stats?.deaths, 3);
  assert.equal(stats?.assists, 9);
  assert.equal(stats?.goldEarned, 12_345);
  assert.equal(stats?.totalDamageDealtToChampions, 23_456);
  assert.equal(stats?.visionScore, 21);
  assert.equal(stats?.firstBloodKill, true);
});

test('普通投降不会被当成重开', () => {
  const block = {
    gameId: 9_006,
    queueId: 450,
    gameMode: 'ARAM',
    gameLength: 792,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 1,
            stats: { WIN: 1, gameEndedInEarlySurrender: 0, gameEndedInSurrender: 1 },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          {
            championId: 2,
            stats: { WIN: 0, gameEndedInEarlySurrender: 0, gameEndedInSurrender: 1 },
          },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(
    game.participants?.[0]?.stats?.gameEndedInEarlySurrender,
    false,
    '普通投降字段不应写进 early surrender',
  );
  assert.equal(isRemakeGame(game), false, '13 分钟的投降局不应标记为重开');
});

test('early surrender 且 3 分钟内且有玩家 0/0/0 才算重开', () => {
  const block = {
    gameId: 9_007,
    queueId: 420,
    gameLength: 150,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 1,
            stats: { WIN: 1, kills: 0, deaths: 0, assists: 0, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          {
            championId: 2,
            stats: { WIN: 0, kills: 1, deaths: 2, assists: 3, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(isRemakeGame(game), true, 'early surrender 满足时长和 0/0/0 前提才算重开');
});

test('短时长但没有玩家 0/0/0 不算重开', () => {
  const block = {
    gameId: 9_008,
    queueId: 450,
    gameLength: 150,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 1,
            stats: { WIN: 1, kills: 1, deaths: 0, assists: 2, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          {
            championId: 2,
            stats: { WIN: 0, kills: 0, deaths: 1, assists: 0, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(isRemakeGame(game), false, '没人 KDA 全为 0 时，短时长早投也不算重开');
});

test('有玩家 0/0/0 但超过 3 分钟不算重开', () => {
  const block = {
    gameId: 9_009,
    queueId: 420,
    gameLength: 240,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          {
            championId: 1,
            stats: { WIN: 1, kills: 0, deaths: 0, assists: 0, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          {
            championId: 2,
            stats: { WIN: 0, kills: 1, deaths: 2, assists: 3, gameEndedInEarlySurrender: 1 },
          },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(isRemakeGame(game), false, '超过 3 分钟即使有 0/0/0 玩家也不算重开');
});

test('3 分钟内有人 0/0/0 时，没有 early surrender 也算重开', () => {
  const block = {
    gameId: 9_010,
    queueId: 450,
    gameLength: 120,
    teams: [
      {
        teamId: 100,
        isWinningTeam: true,
        players: [
          { championId: 1, stats: { WIN: 1, kills: 0, deaths: 0, assists: 0 } },
        ],
      },
      {
        teamId: 200,
        isWinningTeam: false,
        players: [
          { championId: 2, stats: { WIN: 0, kills: 0, deaths: 2, assists: 0 } },
        ],
      },
    ],
  };
  const game = endOfGameToRawGame(block, [{ puuid: 'p1' }, { puuid: 'p2' }], 5_000_000);
  assert.ok(game, '结算数据应能转换成对局');
  assert.equal(isRemakeGame(game), true, '短时长加 0/0/0 玩家足够判为重开');
});

console.log('finished-game');
test('对局 ID 比上一局小也算刚结束的新对局', () => {
  const endedAt = 1_794_500_000_000;
  assert.equal(
    isNewFinishedGame(9_077_410_005, 9_077_419_546, endedAt - 700_000, endedAt),
    true,
  );
});

test('战绩列表还停在上一局时不算刚结束的对局', () => {
  const endedAt = 1_794_500_000_000;
  assert.equal(
    isNewFinishedGame(9_077_419_546, 9_077_419_546, endedAt - 1_500_000, endedAt),
    false,
  );
});

test('没记录到上一局时按对局时间判断新旧', () => {
  const endedAt = 1_794_500_000_000;
  assert.equal(isNewFinishedGame(9_077_410_005, 0, endedAt - 600_000, endedAt), true);
  assert.equal(
    isNewFinishedGame(9_077_000_000, 0, endedAt - 5 * 60 * 60_000, endedAt),
    false,
  );
});

console.log('baseline');
test('个人基线需要至少 10 场历史', () => {
  assert.equal(compareBaseline(70, { games: 9, avgScore: 60, stdDev: 8 }), undefined);
  const baseline = compareBaseline(70, { games: 30, avgScore: 60, stdDev: 8 });
  assert.equal(baseline?.games, 30);
  assert.equal(baseline?.delta, 10);
  assert.equal(baseline?.z, 1.25);
});

test('个人基线标准差过小时按 6 分兜底', () => {
  const baseline = compareBaseline(70, { games: 20, avgScore: 60, stdDev: 1 });
  assert.equal(baseline?.stdDev, 6);
  assert.equal(baseline?.z, 1.67);
});

test('近期摘要给出主玩位置与占比', () => {
  const games = [
    makeGame(1, 'MID'),
    makeGame(2, 'MID'),
    makeGame(3, 'MID'),
    makeGame(4, 'MID'),
    makeGame(5, 'TOP'),
  ];
  const summary = summarize(games);
  assert.equal(summary.mainPosition, 'MID');
  assert.equal(summary.mainPositionShare, 0.8);
});

test('近期摘要计算平均评分排名，至少 3 场同人数样本', () => {
  const games = [1, 3, 5].map((rank, index) => ({
    ...makeGame(index, 'MID'),
    rank,
    rankTotal: 10,
  }));
  const summary = summarize(games);
  assert.equal(summary.avgRank, 3);
  assert.equal(summary.avgRankGames, 3);

  const onlyTwo = summarize([
    { ...makeGame(1, 'MID'), rank: 1, rankTotal: 10 },
    { ...makeGame(2, 'MID'), rank: 3, rankTotal: 10 },
  ]);
  assert.equal(onlyTwo.avgRank, undefined, '不足 3 场时不显示平均排名');
  assert.equal(onlyTwo.avgRankGames, undefined);

  const noRank = summarize([makeGame(9, 'MID')]);
  assert.equal(noRank.avgRank, undefined);
  assert.equal(noRank.avgRankGames, undefined);

  const mixedTotals = summarize([
    { ...makeGame(10, 'MID'), rank: 1, rankTotal: 10 },
    { ...makeGame(11, 'MID'), rank: 3, rankTotal: 10 },
    { ...makeGame(12, 'MID'), rank: 5, rankTotal: 10 },
    // 旧存档只有 7 人有评分：第 2/7 不能和第 2/10 一起平均
    { ...makeGame(13, 'MID'), rank: 2, rankTotal: 7 },
  ]);
  assert.equal(mixedTotals.avgRank, 3);
  assert.equal(mixedTotals.avgRankGames, 3);
});

console.log('timeline');
test('解析结算时间线：分均经济、对位补刀差与掉线段', () => {
  const timeline = parseGameTimeline(
    {
      goldPerMinDeltas: { '0-10': 320, '10-20': 40, '20-30': 500 },
      xpPerMinDeltas: { '0-10': 500, '10-20': 50, '20-30': 600 },
      csDiffPerMinDeltas: { '0-10': -4, '10-20': 1, '20-30': 3 },
    },
    30,
  );
  assert.equal(timeline?.segments.length, 3);
  assert.equal(timeline?.idleMinutes, 10);
  assert.equal(timeline?.csDiffEarly, -4);
  assert.equal(timeline?.csDiffLate, 3);
});

test('时间线字段缺失时不影响对局解析', () => {
  assert.equal(parseGameTimeline(undefined, 30), undefined);
  assert.equal(parseGameTimeline({ lane: 'MID' }, 30), undefined);
});

test('中段长时间没有成长会判为疑似挂机', () => {
  const game = makeGame(1, 'MID', {
    timeline: {
      segments: [],
      idleMinutes: 6,
    },
  });
  assert.equal(isAfkLike(game), true);
});

test('实时时间线按死亡/复活切分每条命', () => {
  const timeline = buildLiveTimeline(
    [
      { t: 0, cs: 0, level: 1, dead: false },
      { t: 60, cs: 10, level: 3, dead: false },
      { t: 120, cs: 20, level: 4, dead: true },
      { t: 140, cs: 22, level: 4, dead: false },
      { t: 200, cs: 40, level: 6, dead: false },
    ],
    [
      {
        EventName: 'ChampionKill',
        EventTime: 100,
        KillerName: '敌人',
        VictimName: '我#0001',
      },
      {
        EventName: 'ChampionKill',
        EventTime: 90,
        KillerName: '我#0001',
        VictimName: '敌人',
        Assisters: ['队友#0002'],
      },
    ],
    { riotId: '我#0001', isDead: false },
    200,
  );
  assert.equal(timeline.lives.length, 2, '一次阵亡 + 当前存活应切出两条命');
  assert.equal(timeline.lives[0].startMs, 0);
  assert.equal(timeline.lives[0].endMs, 100_000);
  assert.equal(timeline.lives[0].kills, 1);
  assert.equal(timeline.lives[0].deaths, 1);
  assert.equal(timeline.lives[0].death?.killerName, '敌人');
  assert.equal(timeline.lives[1].startMs, 140_000, '复活后应从第一次存活采样开始');
  assert.equal(timeline.lives[1].respawnMs, 40_000);
  assert.equal(timeline.lives[1].cs, 18);
  assert.equal(timeline.lives[1].level, 6);
  assert.equal(timeline.lives[1].deaths, 0);

  const deadTimeline = buildLiveTimeline(
    [
      { t: 0, cs: 0, level: 1, dead: false },
      { t: 60, cs: 10, level: 3, dead: false },
      { t: 100, cs: 20, level: 4, dead: true },
    ],
    [
      {
        EventName: 'ChampionKill',
        EventTime: 100,
        KillerName: '敌人',
        VictimName: '我#0001',
      },
    ],
    { riotId: '我#0001', isDead: true, respawnTimer: 8 },
    100,
  );
  assert.equal(deadTimeline.dead, true);
  assert.equal(deadTimeline.respawnTimer, 8);
  assert.equal(deadTimeline.lives.length, 1, '阵亡时不应再生成当前存活段');
});

console.log('match timeline');
test('对局时间线按阵亡切分每条命并计算补刀/金币增量', () => {
  const game: RawGame = {
    gameId: 42,
    gameDuration: 300,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: {
          kills: 2,
          deaths: 2,
          assists: 0,
          totalDamageDealtToChampions: 20_000,
          totalDamageTaken: 15_000,
        },
      },
      {
        participantId: 2,
        teamId: 200,
        championId: 64,
        stats: {
          kills: 2,
          deaths: 2,
          assists: 0,
          totalDamageDealtToChampions: 18_000,
          totalDamageTaken: 22_000,
        },
      },
      {
        participantId: 3,
        teamId: 200,
        championId: 99,
        stats: { kills: 0, deaths: 1, assists: 0 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'self', gameName: '我', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'enemy', gameName: '对手', tagLine: '0002' } },
      { participantId: 3, player: { puuid: 'enemy2', gameName: '对手二', tagLine: '0003' } },
    ],
  };
  const frame = (timestamp: number, cs: number, gold: number, level: number) => ({
    timestamp,
    participantFrames: {
      '1': {
        participantId: 1,
        minionsKilled: cs,
        jungleMinionsKilled: 0,
        totalGold: gold,
        level,
      },
    },
  });
  const raw = {
    frames: [
      frame(60_000, 10, 1_000, 3),
      frame(120_000, 20, 2_000, 4),
      frame(180_000, 30, 3_000, 5),
      frame(240_000, 40, 4_000, 6),
      {
        ...frame(300_000, 50, 5_000, 7),
        events: [
          { type: 'CHAMPION_KILL', timestamp: 70_000, killerId: 1, victimId: 2 },
          {
            type: 'CHAMPION_KILL',
            timestamp: 150_000,
            killerId: 2,
            victimId: 1,
            assistingParticipantIds: [3],
          },
          { type: 'CHAMPION_KILL', timestamp: 200_000, killerId: 1, victimId: 2 },
          {
            type: 'CHAMPION_KILL',
            timestamp: 220_000,
            killerId: 2,
            victimId: 3,
            assistingParticipantIds: [1],
          },
          {
            type: 'CHAMPION_KILL',
            timestamp: 250_000,
            killerId: 2,
            victimId: 1,
            assistingParticipantIds: [3],
          },
          // 同一事件在不同帧重复出现时只算一次
          {
            type: 'CHAMPION_KILL',
            timestamp: 150_000,
            killerId: 2,
            victimId: 1,
            assistingParticipantIds: [3],
          },
        ],
      },
    ],
  };

  const timeline = parseMatchTimeline(
    game,
    raw,
    new Map([
      [103, '九尾妖狐'],
      [64, '盲僧'],
      [99, '拉克丝'],
    ]),
  );
  const self = timeline.players.find((player) => player.puuid === 'self');
  assert.ok(self, '应该解析出自我的时间线');
  assert.equal(self.championName, '九尾妖狐');
  assert.equal(timeline.durationMs, 300_000);
  assert.equal(self.lives.length, 3, '两次阵亡应切出三条命');
  assert.deepEqual(
    self.lives.map((life) => [life.startMs, life.endMs]),
    [
      [0, 150_000],
      [162_000, 250_000],
      [266_000, 300_000],
    ],
  );
  assert.equal(self.lives[0].cs, 25);
  assert.equal(self.lives[0].gold, 2_500);
  assert.equal(self.lives[0].kills, 1);
  assert.equal(self.lives[0].level, 4);
  assert.equal(self.lives[0].death?.killerName, '对手#0002');
  assert.equal(self.lives[1].respawnMs, 12_000);
  assert.equal(self.lives[1].cs, 15);
  assert.equal(self.lives[1].gold, 1_467);
  assert.equal(self.lives[1].level, 6);
  assert.equal(self.lives[2].respawnMs, 16_000);
  assert.equal(self.lives[2].aliveMs, 34_000);
  assert.equal(self.lives[2].death, undefined);
  assert.deepEqual(
    self.lives[0].events?.map((event) => [
      event.type,
      event.timestampMs,
      event.championName,
    ]),
    [['kill', 70_000, '盲僧']],
  );
  assert.deepEqual(
    self.lives[1].events?.map((event) => [
      event.type,
      event.timestampMs,
      event.championName,
    ]),
    [
      ['kill', 200_000, '盲僧'],
      ['assist', 220_000, '拉克丝'],
    ],
  );
  assert.equal(self.lives[1].events?.[1]?.killerChampionName, '盲僧');
  assert.deepEqual(self.lives[1].events?.[1]?.assistParticipantIds, [1]);
  assert.deepEqual(self.lives[1].events?.[1]?.assistChampionNames, ['九尾妖狐']);
  assert.equal(self.damage, 20_000);
  assert.equal(self.damageTaken, 15_000);
  assert.deepEqual(self.killedBy, [
    { championId: 64, championName: '盲僧', count: 2 },
  ]);
  assert.deepEqual(self.assistedBy, [
    { championId: 99, championName: '拉克丝', count: 2 },
  ]);
  assert.deepEqual(self.killedChampions, [
    { championId: 64, championName: '盲僧', count: 2 },
  ]);
  assert.deepEqual(self.assistedChampions, [
    { championId: 99, championName: '拉克丝', count: 1 },
  ]);
});

test('没有阵亡时只生成一条存活到结束的时间线', () => {
  const game: RawGame = {
    gameId: 43,
    gameDuration: 120,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: { kills: 0, deaths: 0, assists: 2 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'self', gameName: '我', tagLine: '0001' } },
    ],
  };
  const timeline = parseMatchTimeline(game, {
    frames: [
      {
        timestamp: 60_000,
        participantFrames: {
          '1': { participantId: 1, minionsKilled: 5, totalGold: 500, level: 2 },
        },
      },
      {
        timestamp: 120_000,
        participantFrames: {
          '1': { participantId: 1, minionsKilled: 10, totalGold: 1_000, level: 3 },
        },
      },
    ],
  });
  const self = timeline.players[0];
  assert.ok(self);
  assert.equal(self.lives.length, 1);
  assert.equal(self.lives[0].startMs, 0);
  assert.equal(self.lives[0].endMs, 120_000);
  assert.equal(self.lives[0].cs, 10);
  assert.equal(self.lives[0].gold, 1_000);
  assert.equal(self.lives[0].death, undefined);
});

test('时间线只统计存活期间无补刀和战斗的时间', () => {
  const game: RawGame = {
    gameId: 44,
    gameDuration: 480,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: { kills: 0, deaths: 0, assists: 0 },
      },
      {
        participantId: 2,
        teamId: 100,
        championId: 64,
        stats: { kills: 0, deaths: 0, assists: 0 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'idle', gameName: '挂机', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'active', gameName: '活跃', tagLine: '0002' } },
    ],
  };
  const frame = (timestamp: number, minute: number) => ({
    timestamp,
    participantFrames: {
      '1': {
        participantId: 1,
        minionsKilled: minute <= 6 ? 0 : (minute - 6) * 5,
        totalGold: minute <= 6 ? 500 : 500 + (minute - 6) * 300,
        level: minute <= 6 ? 1 : 2,
        position:
          minute <= 6 ? { x: 1000, y: 1000 } : { x: 4000, y: 4000 },
      },
      '2': {
        participantId: 2,
        minionsKilled: minute * 5,
        totalGold: minute * 300,
        level: 1 + Math.floor(minute / 2),
        position: { x: minute * 1000, y: minute * 1000 },
      },
    },
  });
  const timeline = parseMatchTimeline(game, {
    frames: Array.from({ length: 8 }, (_, index) =>
      frame((index + 1) * 60_000, index + 1),
    ),
  });

  const idle = timeline.players.find((player) => player.puuid === 'idle');
  assert.ok(idle);
  assert.equal(idle.maxIdleMs, 360_000, '前 6 分钟没有补刀和战斗应算作连续空闲');
  assert.equal(idle.idleAliveMs, 360_000);
  assert.equal(idle.maxStationaryMs, 300_000, '原地不动应单独统计为挂机时长');
  assert.equal(idle.stationaryAliveMs, 300_000);

  const active = timeline.players.find((player) => player.puuid === 'active');
  assert.ok(active);
  assert.equal(active.maxIdleMs, 0, '每分钟都有补刀时不应出现空闲');
  assert.equal(active.idleAliveMs, 0);
  assert.equal(active.maxStationaryMs, 0, '一直在移动时不应出现原地不动');
  assert.equal(active.stationaryAliveMs, 0);
});

test('时间线空闲统计不包含阵亡和复活等待', () => {
  const game: RawGame = {
    gameId: 45,
    gameDuration: 300,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: { kills: 0, deaths: 1, assists: 0 },
      },
      {
        participantId: 2,
        teamId: 200,
        championId: 64,
        stats: { kills: 1, deaths: 0, assists: 0 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'idle-dead', gameName: '挂机', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'killer', gameName: '击杀者', tagLine: '0002' } },
    ],
  };
  const frame = (timestamp: number) => ({
    timestamp,
    participantFrames: {
      '1': {
        participantId: 1,
        minionsKilled: 0,
        jungleMinionsKilled: 0,
        totalGold: 500 + timestamp / 1000,
        level: 1,
        position: { x: 1000, y: 1000 },
      },
      '2': {
        participantId: 2,
        minionsKilled: 0,
        jungleMinionsKilled: 0,
        totalGold: 500,
        level: 1,
        position: { x: 5000, y: 5000 },
      },
    },
  });
  const timeline = parseMatchTimeline(game, {
    frames: [
      {
        ...frame(60_000),
        events: [
          { type: 'CHAMPION_KILL', timestamp: 60_000, killerId: 2, victimId: 1 },
        ],
      },
      frame(120_000),
      frame(180_000),
      frame(240_000),
      frame(300_000),
    ],
  });

  const self = timeline.players.find((player) => player.puuid === 'idle-dead');
  assert.ok(self);
  assert.equal(self.lives.length, 2, '阵亡后应切出第二条命');
  assert.equal(self.lives[1]?.startMs, 70_000, '1 级复活等待 10 秒');
  assert.equal(
    self.maxIdleMs,
    230_000,
    '只统计 70-300 秒的存活时间，60-70 秒的阵亡等待不应计入',
  );
  assert.equal(self.idleAliveMs, 230_000);
  assert.equal(self.maxStationaryMs, 230_000);
  assert.equal(self.lives[0]?.death?.killerName, '击杀者#0002');
});

test('时间线支持毫秒格式的 gameDuration', () => {
  const game: RawGame = {
    gameId: 46,
    gameDuration: 300_000,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: { kills: 0, deaths: 0, assists: 0 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'ms-duration', gameName: '毫秒', tagLine: '0001' } },
    ],
  };
  const timeline = parseMatchTimeline(game, {
    frames: [
      {
        timestamp: 60_000,
        participantFrames: {
          '1': { participantId: 1, minionsKilled: 5, totalGold: 500, level: 2 },
        },
      },
      {
        timestamp: 300_000,
        participantFrames: {
          '1': { participantId: 1, minionsKilled: 25, totalGold: 5_000, level: 9 },
        },
      },
    ],
  });
  assert.equal(timeline.durationMs, 300_000, '300000 应视为毫秒，而不是再乘 1000');
  assert.equal(timeline.players[0]?.lives[0]?.endMs, 300_000);
});

test('击杀事件也会重置空闲和原地不动计时', () => {
  const game: RawGame = {
    gameId: 47,
    gameDuration: 240,
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 103,
        stats: { kills: 1, deaths: 0, assists: 0 },
      },
      {
        participantId: 2,
        teamId: 200,
        championId: 64,
        stats: { kills: 0, deaths: 1, assists: 0 },
      },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'fighter', gameName: '参战者', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'victim', gameName: '被击杀', tagLine: '0002' } },
    ],
  };
  const frame = (timestamp: number) => ({
    timestamp,
    participantFrames: {
      '1': {
        participantId: 1,
        minionsKilled: 0,
        jungleMinionsKilled: 0,
        totalGold: 500,
        level: 1,
        position: { x: 1000, y: 1000 },
      },
      '2': {
        participantId: 2,
        minionsKilled: 0,
        jungleMinionsKilled: 0,
        totalGold: 500,
        level: 1,
        position: { x: 5000, y: 5000 },
      },
    },
  });
  const timeline = parseMatchTimeline(game, {
    frames: [
      {
        ...frame(60_000),
        events: [
          { type: 'CHAMPION_KILL', timestamp: 120_000, killerId: 1, victimId: 2 },
        ],
      },
      frame(120_000),
      frame(180_000),
      frame(240_000),
    ],
  });

  const self = timeline.players.find((player) => player.puuid === 'fighter');
  assert.ok(self);
  assert.equal(self.idleAliveMs, 120_000, '击杀前后两段各算一次空闲');
  assert.equal(self.maxIdleMs, 60_000, '击杀应把连续空闲打断');
  assert.equal(self.maxStationaryMs, 60_000, '击杀也应重置原地不动计时');
});

test('时间线汇总双方经济/经验、个人经济和推塔事件', () => {
  const game: RawGame = {
    gameId: 48,
    gameDuration: 120,
    participants: [
      { participantId: 1, teamId: 100, championId: 103, stats: { kills: 0, deaths: 0, assists: 0 } },
      { participantId: 2, teamId: 100, championId: 64, stats: { kills: 0, deaths: 0, assists: 0 } },
      { participantId: 3, teamId: 200, championId: 99, stats: { kills: 0, deaths: 0, assists: 0 } },
      { participantId: 4, teamId: 200, championId: 1, stats: { kills: 0, deaths: 0, assists: 0 } },
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'a', gameName: 'A', tagLine: '0001' } },
      { participantId: 2, player: { puuid: 'b', gameName: 'B', tagLine: '0002' } },
      { participantId: 3, player: { puuid: 'c', gameName: 'C', tagLine: '0003' } },
      { participantId: 4, player: { puuid: 'd', gameName: 'D', tagLine: '0004' } },
    ],
  };
  const frame = (
    timestamp: number,
    golds: [number, number, number, number],
    xps: [number, number, number, number],
  ) => ({
    timestamp,
    participantFrames: {
      '1': { participantId: 1, totalGold: golds[0], xp: xps[0] },
      '2': { participantId: 2, totalGold: golds[1], xp: xps[1] },
      '3': { participantId: 3, totalGold: golds[2], xp: xps[2] },
      '4': { participantId: 4, totalGold: golds[3], xp: xps[3] },
    },
  });
  const building = {
    type: 'BUILDING_KILL',
    timestamp: 90_000,
    teamId: 100,
    buildingType: 'TOWER_BUILDING',
    laneType: 'MID_LANE',
    towerType: 'OUTER_TURRET',
    position: { x: 5000, y: 5000 },
  };
  const timeline = parseMatchTimeline(game, {
    frames: [
      { ...frame(60_000, [1000, 500, 800, 400], [100, 50, 80, 40]), events: [building] },
      // 同一事件在相邻帧重复出现时只保留一次
      { ...frame(120_000, [2500, 1000, 1800, 900], [250, 100, 180, 90]), events: [building] },
    ],
  });

  assert.equal(timeline.series?.length, 2);
  assert.deepEqual(timeline.series?.[0], {
    timestampMs: 60_000,
    teams: [
      { teamId: 100, gold: 1500, xp: 150 },
      { teamId: 200, gold: 1200, xp: 120 },
    ],
    players: [
      { participantId: 1, gold: 1000, xp: 100 },
      { participantId: 2, gold: 500, xp: 50 },
      { participantId: 3, gold: 800, xp: 80 },
      { participantId: 4, gold: 400, xp: 40 },
    ],
  });
  assert.deepEqual(timeline.series?.[1], {
    timestampMs: 120_000,
    teams: [
      { teamId: 100, gold: 3500, xp: 350 },
      { teamId: 200, gold: 2700, xp: 270 },
    ],
    players: [
      { participantId: 1, gold: 2500, xp: 250 },
      { participantId: 2, gold: 1000, xp: 100 },
      { participantId: 3, gold: 1800, xp: 180 },
      { participantId: 4, gold: 900, xp: 90 },
    ],
  });
  assert.equal(timeline.buildings?.length, 1);
  assert.deepEqual(timeline.buildings?.[0], {
    timestampMs: 90_000,
    teamId: 100,
    buildingType: 'TOWER_BUILDING',
    laneType: 'MID_LANE',
    towerType: 'OUTER_TURRET',
    position: { x: 5000, y: 5000 },
  });
});

test('复活等待按等级估算，并随游戏时间放大', () => {
  assert.equal(estimateRespawnMs(1, 60_000), 10_000);
  assert.equal(estimateRespawnMs(4, 150_000), 12_000);
  assert.ok(
    estimateRespawnMs(13, 1_800_000) > estimateRespawnMs(13, 600_000),
    '30 分钟后的复活等待应更长',
  );
});

const PATCH_NOTES_FIXTURE = `
<header class="header-primary"><h2 id="patch-champions">Champions</h2></header>
<div class="content-border"><div class="patch-change-block white-stone accent-before"><div>
<p><a class="reference-link" href="https://leagueoflegends.com/en-us/champions/ezreal/"><img src="https://am-a.akamaihd.net/image?f=https://ddragon.leagueoflegends.com/cdn/16.22.1/img/champion/Ezreal.png"></a></p>
<h3 class="change-title" id="patch-ezreal"><a href="https://www.leagueoflegends.com/en-us/champions/ezreal/">Ezreal</a></h3>
<blockquote class="blockquote context"><p>We're giving him a few buffs to help him succeed.</p></blockquote>
<hr class="divider">
<h4 class="change-detail-title ability-title"><img src="https://am-a.akamaihd.net/image?f=https://ddragon.leagueoflegends.com/cdn/16.22.1/img/spell/EzrealW.png">W - Essence Flux</h4>
<ul><li><strong>Damage</strong>: 80 / 135 / 190 / 245 / 300 (+100% bonus AD) ⇒ <strong>80 / 135 / 190 / 245 / 300 (+115% bonus AD)</strong></li></ul>
</div></div></div>
<div class="content-border"><div class="patch-change-block white-stone accent-before"><div>
<p><a class="reference-link" href="https://leagueoflegends.com/en-us/champions/leblanc/"><img src="https://am-a.akamaihd.net/image?f=https://ddragon.leagueoflegends.com/cdn/16.22.1/img/champion/Leblanc.png"></a></p>
<h3 class="change-title" id="patch-leblanc"><a href="https://www.leagueoflegends.com/en-us/champions/leblanc/">LeBlanc</a></h3>
<blockquote class="blockquote context"><p>She has been overperforming, so we are trimming her ratios.</p></blockquote>
<h4 class="change-detail-title">Base Stats</h4>
<ul><li><strong>Attack Range</strong>: 525 ⇒ <strong>550</strong></li></ul>
<h4 class="change-detail-title ability-title"><img src="https://am-a.akamaihd.net/image?f=https://ddragon.leagueoflegends.com/cdn/16.22.1/img/spell/LeblancQ.png">Q - Sigil of Malice</h4>
<ul><li><strong>Ability Power Ratio</strong>: 40% ⇒ <strong>35%</strong></li></ul>
</div></div></div>
<header class="header-primary"><h2 id="patch-items">Items</h2></header>
<div class="patch-change-block"><h3 class="change-title">Doran's Blade</h3><h4 class="change-detail-title">Stats</h4>
<ul><li><strong>Health</strong>: 80 ⇒ <strong>100</strong></li></ul></div>
`;

test('补丁公告只解析英雄段，并识别技能槽位与改动数值', () => {
  assert.equal(championSectionHtml('<h2>Items</h2><p>no champions</p>'), '', '没有英雄段时应返回空串');
  const parsed = parseChampionPatchSection(PATCH_NOTES_FIXTURE);
  assert.equal(parsed.length, 2, '装备段不应该被当成英雄改动');
  const [ezreal, leblanc] = parsed;
  assert.equal(ezreal?.championKey, 'Ezreal');
  assert.equal(ezreal?.changes.length, 1);
  assert.equal(ezreal?.changes[0]?.slot, 'W');
  assert.equal(ezreal?.changes[0]?.label, 'Damage');
  assert.equal(ezreal?.changes[0]?.before, '80 / 135 / 190 / 245 / 300 (+100% bonus AD)');
  assert.equal(leblanc?.championKey, 'Leblanc');
  assert.equal(leblanc?.changes.length, 2);
  assert.equal(leblanc?.changes[0]?.slot, 'BASE');
  assert.equal(leblanc?.changes[1]?.slot, 'Q');
});

test('版本改动方向按字段语义判断加强 / 削弱', () => {
  assert.equal(
    classifyPatchDirection([{ label: 'Damage', before: '80', after: '95' }]),
    'buff',
    '伤害提高是加强',
  );
  assert.equal(
    classifyPatchDirection([{ label: 'Cooldown', before: '10', after: '12' }]),
    'nerf',
    '冷却变长是削弱',
  );
  assert.equal(
    classifyPatchDirection([{ label: 'Mana Cost', before: '50', after: '60' }]),
    'nerf',
    '蓝耗变高是削弱',
  );
  assert.equal(
    classifyPatchDirection([{ label: 'Attack Range', before: '525', after: '550' }]),
    'buff',
    '攻击距离变远是加强',
  );
  assert.equal(
    classifyPatchDirection([
      { label: 'Attack Range', before: '525', after: '550' },
      { label: 'Ability Power Ratio', before: '40%', after: '35%' },
    ]),
    'mixed',
    '有加有削记作调整',
  );
  assert.equal(
    classifyPatchDirection([{ label: 'Unknown Thing', before: '1', after: '2' }], 'a small buff'),
    'buff',
    '字段方向不明时参考设计师说明',
  );
  assert.equal(
    classifyPatchDirection([{ label: 'Mana', before: '45 / 50 / 55', after: '45', slot: 'W' }]),
    'buff',
    '技能里的 Mana 是消耗，数值变低是加强',
  );
});

test('改动字段名优先用中文译名，未收录的保留英文', () => {
  assert.equal(translatePatchLabel('Mana Cost'), '魔法消耗');
  assert.equal(translatePatchLabel('Health Growth'), '生命值成长');
  assert.equal(translatePatchLabel('Bonus Attack Damage Ratio'), '额外攻击力加成');
  assert.equal(translatePatchLabel('Monster Damage Modifier'), '野怪伤害系数');
  assert.equal(translatePatchLabel('Caustic Wounds'), 'Caustic Wounds');
});

test('公告索引页可解析出历史版本，版本号来回转换且去重', () => {
  const html = `
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-23-notes">26.23</a>
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-22-notes">26.22</a>
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-23-notes">26.23</a>
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-12-notes">26.12</a>
    <a href="/en-us/news/game-updates/league-of-legends-patch-mid-season-notes">其他公告</a>
  `;
  assert.deepEqual(
    parsePatchVersionSlugs(html),
    ['26.23', '26.22', '26.12'],
    '同一版本在索引页出现多次时只保留一次，且按页面顺序排列',
  );
  assert.equal(patchVersionFromSlug('league-of-legends-patch-26-22-notes'), '26.22');
  assert.equal(patchVersionFromSlug('league-of-legends-patch-mid-season-notes'), '');
  assert.equal(patchSlugFromVersion('26.12'), 'league-of-legends-patch-26-12-notes');
  assert.equal(patchSlugFromVersion('../../etc/passwd'), '', '非法版本号不能拼进公告路径');
  assert.equal(normalizePatchVersion(' v26.23 '), '26.23');
  assert.equal(normalizePatchVersion('26.23.1'), '', '只接受 x.y 版本号');
});

test('英雄榜场次口径只接受 champion / match，非法值回落到默认口径', () => {
  assert.deepEqual([...CHAMPION_RANGE_SCOPES], ['champion', 'match']);
  assert.equal(DEFAULT_PLAYER_RANGE_SCOPE, 'champion', '我的场次默认按英雄截取');
  assert.equal(DEFAULT_OVERALL_RANGE_SCOPE, 'match', '全体场次默认按对局截取');
  assert.equal(parseChampionRangeScope('match', DEFAULT_PLAYER_RANGE_SCOPE), 'match');
  assert.equal(parseChampionRangeScope('champion', DEFAULT_OVERALL_RANGE_SCOPE), 'champion');
  assert.equal(parseChampionRangeScope('all', DEFAULT_PLAYER_RANGE_SCOPE), 'champion');
  assert.equal(parseChampionRangeScope('', DEFAULT_OVERALL_RANGE_SCOPE), 'match');
  assert.equal(parseChampionRangeScope(null, DEFAULT_PLAYER_RANGE_SCOPE), 'champion');
});

test('全体按英雄时每个英雄的出场窗口按一局 10 人折算', () => {
  assert.equal(overallAppearanceRange(1000), 100, '近 1000 场 → 每个英雄 100 次出场');
  assert.equal(overallAppearanceRange(2000), 200);
  assert.equal(overallAppearanceRange(10), 1);
  assert.equal(overallAppearanceRange(5), 1, '不足 10 场时至少保留 1 次出场');
  assert.equal(overallAppearanceRange(0), undefined, '全部场次不截取');
  assert.equal(overallAppearanceRange(undefined), undefined);
});

/** 造一段结构接近真实时间线的 JSON：字段名高度重复，压缩收益和线上一致 */
function timelinePayloadSample(): string {
  const lives = Array.from({ length: 120 }, (_, index) => ({
    startMs: index * 30_000,
    endMs: index * 30_000 + 25_000,
    kills: 1,
    deaths: 0,
    assists: 2,
    cs: 120 + index,
    gold: 900 + index * 10,
    level: 8 + (index % 5),
    events: [],
  }));
  return JSON.stringify({
    version: 7,
    timeline: { gameId: 9082565891, players: [{ puuid: 'x', name: '我', lives }] },
  });
}

test('时间线压缩后能原样解回', () => {
  const json = timelinePayloadSample();
  const packed = encodeTimelinePayload(json);
  assert.ok(isCompressedTimelinePayload(packed), '写入的应该是 gzip 二进制');
  assert.equal(decodeTimelinePayload(packed), json, '解压后必须和原文完全一致');
});

test('时间线压缩后的体积明显小于明文', () => {
  const json = timelinePayloadSample();
  const packed = encodeTimelinePayload(json);
  const rawBytes = Buffer.byteLength(json, 'utf8');
  assert.ok(
    packed.length * 5 < rawBytes,
    `压缩后应至少小 5 倍：${packed.length} B vs ${rawBytes} B`,
  );
});

test('旧版明文时间线仍然可读', () => {
  const json = timelinePayloadSample();
  assert.equal(decodeTimelinePayload(json), json, 'LONGTEXT 里的旧明文');
  assert.equal(
    decodeTimelinePayload(Buffer.from(json, 'utf8')),
    json,
    '列改成 LONGBLOB 后还没压缩的旧行',
  );
  assert.equal(isCompressedTimelinePayload(json), false);
});

test('迁移没跑成时退化的 base64 文本也能读回', () => {
  const json = timelinePayloadSample();
  const text = encodeTimelinePayloadAsText(json);
  assert.ok(text.startsWith('gz:'), '文本形态要带 gz: 前缀');
  assert.ok(isCompressedTimelinePayload(text), '文本形态同样算已压缩，回填时会跳过');
  assert.equal(decodeTimelinePayload(text), json);
});

test('空时间线不会让解码抛错', () => {
  assert.equal(decodeTimelinePayload(''), '');
  assert.equal(decodeTimelinePayload(undefined), '');
});

test('同局评分名次按分数倒序且同分并列', () => {
  const ranks = rankGameScores([
    { participantId: 1, score: 10 },
    { participantId: 2, score: 10 },
    { participantId: 3, score: 8 },
    { participantId: 4, score: null },
    { participantId: 5, score: 6 },
  ]);
  assert.equal(ranks.get(1), 1, '最高分并列第 1');
  assert.equal(ranks.get(2), 1, '同分并列第 1');
  assert.equal(ranks.get(3), 3, '并列后下一名跳号到第 3');
  assert.equal(ranks.get(4), undefined, '没有评分的参与者不参与排名');
  assert.equal(ranks.get(5), 4, '最后一名按实际名次');
});

test('同局评分名次忽略人机和无评分记录', () => {
  const ranks = rankGameScores([
    { participantId: 0, score: 99 },
    { participantId: 7, score: null },
  ]);
  assert.equal(ranks.size, 0, '没有有效评分时返回空表');
});

console.log(`\n${passed} 项测试全部通过`);
