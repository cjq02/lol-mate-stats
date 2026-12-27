import type {
  GameTimeline,
  LiveEvent,
  LiveTimeline,
  MatchDetail,
  MatchScoreboardPlayer,
  MatchTimeline,
  MatchTimelinePlayer,
  PlayerReport,
  Snapshot,
} from './types.js';
import {
  championRole,
  championRoleProfile,
  type ChampionClass,
  type ChampionRole,
  type ChampionRoleProfile,
} from './stats/champion-roles.js';
import { queueName } from './stats/constants.js';
import { roleProfileWeights } from './stats/rating.js';

export interface AiConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** 是否为 OpenCode Go / Console 推理接口 */
  opencode: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const DEFAULT_MODEL = 'deepseek-v4.1-flash';

function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** 读取 .env 里的 AI 配置；默认预设 OpenCode Go + DeepSeek V4.1 Flash */
export function getAiConfig(): AiConfig {
  const disabled = /^(1|true|yes|on)$/i.test(
    firstEnv('LOL_MATE_AI_DISABLED', 'OPENCODE_AI_DISABLED') ?? '',
  );
  const baseUrl = (firstEnv('LOL_MATE_AI_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const model = firstEnv('LOL_MATE_AI_MODEL') || DEFAULT_MODEL;
  const apiKey = firstEnv(
    'LOL_MATE_AI_API_KEY',
    'OPENCODE_GO_API_KEY',
    'OPENCODE_API_KEY',
  );
  const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(baseUrl);
  return {
    enabled: !disabled && Boolean(model) && Boolean(apiKey || local),
    baseUrl,
    model,
    apiKey,
    opencode: isOpencodeHost(baseUrl),
  };
}

function isOpencodeHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'opencode.ai' || host.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

const POSITION_NAMES: Record<string, string> = {
  TOP: '上单',
  JUNGLE: '打野',
  MIDDLE: '中单',
  MID: '中单',
  BOTTOM: 'ADC',
  ADC: 'ADC',
  UTILITY: '辅助',
  SUPPORT: '辅助',
  ARAM: '大乱斗',
  ARENA: '竞技场',
  UNKNOWN: '未知',
};

/** 极地大乱斗商店禁用的装备；游戏数据没有地图可用性字段，只能按版本维护 */
const ARAM_DISABLED_ITEMS = ['守护天使', '黑暗封印', '梅贾的窃魂卷', '共生鞋鱼'];

/** 各模式的装备/资源硬限制，避免把召唤师峡谷的出装套到别的模式 */
function modeRuleText(gameMode?: string): string {
  if (gameMode === 'ARAM') {
    return [
      '【模式硬限制：极地大乱斗】',
      `- 商店禁用装备：${ARAM_DISABLED_ITEMS.join('、')}。任何情况下都不要推荐这些装备，尤其不要把“守护天使”当成大乱斗的复活甲。`,
      '- 心之钢在极地大乱斗可以正常购买：敌方 3 个以上近战/多前排、且你能持续换血时优先考虑；敌方长手消耗多或爆发高时，先出日炎/兰顿等功能防装，不要硬叠。',
      '- 没有回城、真眼/控制守卫（饰品是魄罗佳肴），也没有小龙/大龙/峡谷先锋；不要建议回城补给、插眼反眼、打野、控线、分带或争夺这些资源。',
      '- 装备只能在死亡后或商店范围内购买/调整；给出装路线时要写清“第几次死亡 / 多少金币”的换装节点。',
      '- 只推荐当前版本大乱斗确实能买到的装备；不确定某件装备是否可用时直接说明，不要拿召唤师峡谷的装备硬凑。',
    ].join('\n');
  }
  if (gameMode === 'ARENA') {
    return [
      '【模式硬限制：斗魂竞技场】',
      '- 装备主要来自棱彩/传说装备砧，不要按召唤师峡谷的商店合成路线推荐。',
      '- 只推荐当前回合能获得、且适合对手和加成的装备；不确定时直接说明。',
    ].join('\n');
  }
  return '【装备可用性】推荐任何装备前都要先确认当前模式能买到、且未被禁用；无法确认时明确说明，不要编造装备名。';
}

/** 按敌方阵容给出装分支，避免所有对局都推荐同一套装备 */
function itemBuildRuleText(): string {
  return [
    '【出装分支要求】不要只给一套固定出装。先判断敌方以 AD / AP / 混合伤害为主，是爆发还是持续输出，有几个前排，控制和射程如何，再给针对分支。',
    '- 战士至少给两套：半肉（1-2 件输出 + 防装）和全肉/主坦（心之钢、日炎、兰顿、自然之力等），说明敌方什么阵容选哪套。',
    '- 坦克至少给两套：心之钢成长流（适合近战多、需要持续换血、能安全叠层）和功能防装流（日炎/兰顿/自然之力/败魔，适合对面爆发高或需要立刻成型）。',
    '- 针对装要具体：高 AD 爆发→兰顿之兆/冰霜之心/死亡之舞；高 AP 爆发→自然之力/振奋盔甲；高回复→荆棘之甲；高攻速→兰顿之兆/冰霜之心；多控制→水银鞋/玛莫提乌斯之噬。',
    '- 坦克/战士常用可选项：心之钢、日炎圣盾、兰顿之兆、自然之力、荆棘之甲、冰霜之心、死亡之舞、斯特拉克的挑战护手、玛莫提乌斯之噬、水银鞋、铁板靴；按敌方伤害类型和爆发/持续程度取舍。',
    '- 输出位面对 2 个以上突进/刺客时，至少给一件防御装替换方案；不要无脑全输出。',
  ].join('\n');
}

/** 按英雄定位粗略统计阵容前排/输出，帮助模型选择半肉或全肉 */
function teamCompositionText(rows: Array<{ championId?: number }>): string {
  let tank = 0;
  let fighter = 0;
  let carry = 0;
  let support = 0;
  let other = 0;
  for (const row of rows) {
    const role = championRole(Number(row.championId) || 0);
    if (role === 'tank') tank += 1;
    else if (role === 'fighter') fighter += 1;
    else if (role === 'support') support += 1;
    else if (role === 'carry') carry += 1;
    else other += 1;
  }
  return `前排 ${tank + fighter} 人（坦克 ${tank} / 战士 ${fighter}），输出核心 ${carry}，辅助 ${support}${
    other ? `，其他 ${other}` : ''
  }（按英雄定位估算）`;
}

function lane(position?: string): string {
  if (!position) return '未知';
  return POSITION_NAMES[position.toUpperCase()] ?? position;
}

function fix(value: unknown, digits = 0): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return digits > 0 ? n.toFixed(digits) : String(Math.round(n));
}

/** 0-1 的比例转百分比 */
function pct(value: unknown): string {
  const n = Number(value);
  return `${Math.round((Number.isFinite(n) ? n : 0) * 100)}%`;
}

/** 把结算 timeline 压缩成一行，供 AI 判断对线期/中后期节奏 */
function timelineText(timeline?: GameTimeline): string {
  if (!timeline?.segments?.length) return '';
  const parts = timeline.segments.map((segment) => {
    const diff =
      segment.csDiffPerMin === undefined
        ? ''
        : `（对位补刀差 ${segment.csDiffPerMin > 0 ? '+' : ''}${fix(
            segment.csDiffPerMin,
            1,
          )}）`;
    return `${segment.startMin}-${segment.endMin} 分 ${fix(segment.goldPerMin)}/分${diff}`;
  });
  const idle =
    timeline.idleMinutes >= 5
      ? `；中段连续 ${fix(timeline.idleMinutes)} 分钟几乎没有经济/经验增长`
      : '';
  return `时间线：${parts.join('，')}${idle}`;
}

/** 双方经济差和推塔节奏，给 AI 一个整局走势参考 */
function economyTimelineText(timeline: MatchTimeline, teamId: number): string {
  const series = timeline.series ?? [];
  if (series.length < 2) return '';
  const teamIds = new Set<number>();
  for (const point of series) {
    for (const team of point.teams ?? []) teamIds.add(Number(team.teamId));
  }
  if (teamIds.size !== 2 || !teamIds.has(teamId)) return '';
  const enemyId = [...teamIds].find((id) => id !== teamId);
  if (enemyId === undefined) return '';
  const goldAt = (point: (typeof series)[number], id: number): number =>
    Number((point.teams ?? []).find((team) => Number(team.teamId) === id)?.gold) || 0;
  const diffAt = (point: (typeof series)[number]): number =>
    goldAt(point, teamId) - goldAt(point, enemyId);
  const formatDiff = (value: number): string =>
    `${value >= 0 ? '+' : '-'}${(Math.abs(value) / 1000).toFixed(1)}k`;
  const first = series[0];
  const last = series[series.length - 1];
  if (!first || !last) return '';
  const buildings = timeline.buildings ?? [];
  const towerCount = (id: number): number =>
    buildings.filter((building) => Number(building.teamId) === id).length;
  return `经济差 ${formatDiff(diffAt(first))} → ${formatDiff(
    diffAt(last),
  )}，推塔 ${towerCount(teamId)}:${towerCount(enemyId)}`;
}

/** 把“每条命”时间线压缩成模型可读的几行，用于分析死亡节点和节奏 */
function lifeTimelineText(timeline?: MatchTimeline, selfPuuid?: string): string {
  if (!timeline?.players?.length) return '';
  const player =
    timeline.players.find((item) => item.puuid && item.puuid === selfPuuid) ??
    timeline.players[0];
  if (!player?.lives?.length) return '';
  const playersById = new Map(
    timeline.players.map((item) => [item.participantId, item]),
  );
  const lines = player.lives.slice(0, 20).map((life) => {
    const death = life.death;
    const killer = death?.killerId ? playersById.get(death.killerId) : undefined;
    const assistNames = (death?.assistIds ?? [])
      .map((id) => playersById.get(id)?.championName)
      .filter((name): name is string => Boolean(name));
    const deathText = death
      ? `被${killer?.championName ?? '敌方'}击杀${
          assistNames.length ? `（助攻 ${assistNames.join('、')}）` : ''
        }`
      : '存活到结束';
    const respawn = life.respawnMs > 0 ? `，复活约 ${fix(life.respawnMs / 1000)}s` : '';
    const details = (life.events ?? [])
      .slice(0, 8)
      .map(
        (event) =>
          `${event.type === 'kill' ? '击杀' : '助攻'}${event.championName ?? ''}@${eventClock(
            event.timestampMs / 1000,
          )}`,
      )
      .join('、');
    return `- 第 ${life.index} 条 ${eventClock(life.startMs / 1000)}-${eventClock(
      life.endMs / 1000,
    )}（存活 ${eventClock(life.aliveMs / 1000)}${respawn}）：击杀 ${fix(
      life.kills,
    )}/死亡 ${death ? 1 : 0}/助攻 ${fix(life.assists)}，补刀 +${fix(
      life.cs,
    )}，金币 +${fix(life.gold)}，等级 ${fix(life.level ?? 0)}，${deathText}${
      details ? `；${details}` : ''
    }`;
  });
  const countAgainst = (
    list: MatchTimelinePlayer['killedChampions'],
    championId: number,
  ): number =>
    (list ?? [])
      .filter((item) => Number(item.championId) === Number(championId))
      .reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const versus = timeline.players
    .filter((item) => Number(item.teamId) !== Number(player.teamId))
    .map((enemy) => {
      const kills = countAgainst(player.killedChampions, enemy.championId);
      const assists = countAgainst(player.assistedChampions, enemy.championId);
      const deaths = countAgainst(player.killedBy, enemy.championId);
      if (!kills && !assists && !deaths) return '';
      return `${enemy.championName ?? '敌方'} 击杀${kills}/助攻${assists}/被击杀${deaths}`;
    })
    .filter(Boolean)
    .join('；');
  const header = [
    `【我的每条命时间线】共 ${player.lives.length} 条命`,
    economyTimelineText(timeline, player.teamId),
    versus ? `对位：${versus}` : '',
    `整局伤害 ${fix(player.damage)}、承伤 ${fix(
      player.damageTaken,
    )}（官方接口没有每条命伤害，禁止编造）`,
  ]
    .filter(Boolean)
    .join('；');
  return [header, ...lines].join('\n');
}

function kdaText(row: MatchScoreboardPlayer): string {
  const games = Number(row.kills) + Number(row.assists);
  const kda = Number(row.deaths) > 0 ? games / Number(row.deaths) : games;
  return `${fix(row.kills)}/${fix(row.deaths)}/${fix(row.assists)}（KDA ${fix(kda, 2)}）`;
}

function itemsText(row: MatchScoreboardPlayer, itemName: (id: number) => string): string {
  if (!Array.isArray(row.items) || !row.items.length) return '无';
  return row.items.map((id) => itemName(Number(id)) || `#${id}`).join('、');
}

function formatTime(value?: number): string {
  if (!value) return '未知';
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '未知';
  }
}

function topChampionsText(report?: PlayerReport, limit = 5): string {
  const top = report?.recent?.topChampions ?? [];
  if (!top.length) return '暂无';
  return top
    .slice(0, limit)
    .map(
      (champion) =>
        `${champion.name} ${fix(champion.games)} 场 ${pct(champion.winRate)}、${fix(
          champion.avgKda,
          2,
        )} KDA`,
    )
    .join('；');
}

function championUsageText(report?: PlayerReport): string {
  const usage = report?.championStats;
  if (!usage || !usage.games) return '本英雄近期没有样本';
  return `本英雄 ${fix(usage.games)} 场，胜率 ${pct(usage.winRate)}，场均评分 ${fix(
    usage.avgScore,
    1,
  )}，最高 ${fix(usage.bestScore)}`;
}

function recentText(report?: PlayerReport): string {
  const recent = report?.recent;
  if (!recent) return '';
  const lines = [
    `最近 ${fix(recent.games)} 场：${fix(recent.wins)}胜${fix(recent.losses)}负，胜率 ${pct(recent.winRate)}`,
    `场均评分 ${fix(recent.avgScore, 1)}；场均 KDA ${fix(recent.avgKda, 2)}；场均伤害 ${fix(
      recent.avgDamage,
    )}（分均 ${fix(recent.avgDamagePerMin)}）；参团 ${pct(recent.avgKillParticipation)}`,
    `场均补刀 ${fix(recent.avgCsPerMin, 1)}/分；场均视野 ${fix(
      recent.avgVisionPerMin,
      2,
    )}/分；场均死亡 ${fix(recent.avgDeaths, 1)}`,
  ];
  if (recent.labels?.length) lines.push(`近期标签：${recent.labels.join('、')}`);
  return `【我的近期】${lines.join('\n')}`;
}

function liveText(row: PlayerReport, itemName: (id: number) => string): string {
  const live = row.live;
  if (!live) return '暂无实时数据';
  const parts = [
    `KDA ${fix(live.kills)}/${fix(live.deaths)}/${fix(live.assists)}`,
    `补刀 ${fix(live.cs)}`,
    `等级 ${fix(live.championLevel ?? 0)}`,
  ];
  if (live.gold !== undefined) parts.push(`装备价值 ${fix(live.gold)}`);
  if (live.killParticipation !== undefined) parts.push(`参团 ${pct(live.killParticipation)}`);
  if (live.wardScore !== undefined) parts.push(`视野 ${fix(live.wardScore)}`);
  if (row.premadeSize && row.premadeSize >= 2) {
    parts.push(
      row.premadeSource === 'session'
        ? `开黑 ${row.premadeSize} 人（本局确认）`
        : `开黑 ${row.premadeSize} 人（近期同队推断）`,
    );
  }
  if (live.items?.length) {
    parts.push(
      `装备 ${live.items.map((id) => itemName(Number(id)) || `#${id}`).join('、')}`,
    );
  }
  if (live.summonerSpells?.length) {
    parts.push(`召唤师技能 ${live.summonerSpells.join('/')}`);
  }
  if (live.runes) parts.push(`符文 ${live.runes}`);
  if (live.respawnTimer !== undefined) {
    parts.push(`复活 ${Math.ceil(live.respawnTimer)}s`);
  }
  if (live.health !== undefined && live.maxHealth !== undefined) {
    parts.push(`血量 ${fix(live.health)}/${fix(live.maxHealth)}`);
  }
  if (live.resourceValue !== undefined && live.resourceMax !== undefined) {
    parts.push(
      `${live.resourceType === 'ENERGY' ? '能量' : live.resourceType === 'NONE' ? '资源' : '蓝量'} ${fix(
        live.resourceValue,
      )}/${fix(live.resourceMax)}`,
    );
  }
  if (live.currentGold !== undefined) parts.push(`金币 ${fix(live.currentGold)}`);
  const attributes: string[] = [];
  if (live.attackDamage !== undefined) attributes.push(`攻击 ${fix(live.attackDamage)}`);
  if (live.abilityPower !== undefined) attributes.push(`法强 ${fix(live.abilityPower)}`);
  if (live.armor !== undefined) attributes.push(`护甲 ${fix(live.armor)}`);
  if (live.magicResist !== undefined) attributes.push(`魔抗 ${fix(live.magicResist)}`);
  if (live.abilityHaste !== undefined) attributes.push(`急速 ${fix(live.abilityHaste)}`);
  if (live.critChance !== undefined) attributes.push(`暴击 ${pct(live.critChance)}`);
  if (attributes.length) parts.push(`属性 ${attributes.join(' ')}`);
  if (live.abilities?.length) {
    parts.push(`技能 ${live.abilities.map((ability) => `${ability.key}${ability.level}`).join(' ')}`);
  }
  return parts.join('，');
}

function eventClock(value?: number): string {
  const seconds = Math.max(0, Math.round(Number(value) || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function eventText(event: LiveEvent): string {
  switch (event.EventName) {
    case 'ChampionKill':
      return `${event.KillerName ?? '?'} 击杀 ${event.VictimName ?? '?'}`;
    case 'TurretKilled':
      return `${event.KillerName ?? '?'} 推掉 ${event.TurretKilled ?? '防御塔'}`;
    case 'InhibKilled':
      return `${event.KillerName ?? '?'} 推掉 ${event.InhibKilled ?? '水晶'}`;
    case 'DragonKill':
      return `${event.KillerName ?? '?'} 击杀 ${event.DragonType ?? ''}龙`;
    case 'HeraldKill':
      return `${event.KillerName ?? '?'} 击杀峡谷先锋`;
    case 'BaronKill':
      return `${event.KillerName ?? '?'} 击杀大龙`;
    case 'Ace':
      return `${event.KillerName ?? '?'} 团灭对手`;
    default:
      return event.EventName ?? '';
  }
}

/** 把对局中实时维护的“每条命”压缩成模型可读的几行 */
function liveTimelineText(timeline?: LiveTimeline): string {
  if (!timeline?.lives?.length) return '';
  const lines = timeline.lives.slice(-12).map((life) => {
    const death = life.death
      ? `被${life.death.killerName ?? '敌方'}击杀${
          life.death.assistNames.length
            ? `（助攻 ${life.death.assistNames.join('、')}）`
            : ''
        }`
      : life.deaths
        ? '阵亡'
        : '存活中';
    const respawn = life.respawnMs > 0 ? `，复活约 ${fix(life.respawnMs / 1000)}s` : '';
    return `- 第${life.index}条 ${eventClock(life.startMs / 1000)}-${eventClock(
      life.endMs / 1000,
    )}（存活 ${eventClock(life.aliveMs / 1000)}${respawn}）：K/D/A ${fix(
      life.kills,
    )}/${fix(life.deaths)}/${fix(life.assists)}，补刀 +${fix(life.cs)}，等级 ${fix(
      life.level ?? 0,
    )}，${death}`;
  });
  const status = timeline.dead
    ? `当前阵亡，复活剩余 ${fix(timeline.respawnTimer ?? 0)}s`
    : '当前存活';
  return `【我的实时每条命】${status}；实时接口没有每条命伤害和经济，只有存活、KDA、补刀和等级\n${lines.join(
    '\n',
  )}`;
}

function rankText(report: PlayerReport | undefined): string {
  const rank = report?.rank;
  if (!rank) return '';
  const division = rank.division ? ` ${rank.division}` : '';
  return `；段位 ${rank.tier}${division} ${fix(rank.leaguePoints)}LP`;
}

const ROLE_NAMES: Record<ChampionRole, string> = {
  carry: '输出核心（法师/ADC/刺客）',
  support: '软辅/治疗',
  tank: '坦克/硬辅',
  fighter: '战士',
  default: '通用',
};

/** 不同英雄类型在评分里最该抢的指标 */
const ROLE_SCORE_FOCUS: Record<ChampionRole, string> = {
  carry:
    '输出占比权重最高，其次 KDA；优先保证活着打满输出，补刀和经济是输出基础。',
  support:
    'KDA、参团和承伤权重接近，治疗也有实际占比；优先跟团、助攻、保人并少死，不要为刷伤害脱节。',
  tank:
    '承伤权重最高，其次 KDA 和输出；团战主动吃关键技能并活着，参团也有分。',
  fighter:
    '输出、承伤和 KDA 权重接近；切后排时既要打出伤害，也要保证自己能活着出来。',
  default: '优先输出占比、KDA 和承伤，参团也别落下。',
};

/** 主 + 副定位的中文描述，例如“战士（副 输出核心）” */
function roleText(profile: ChampionRoleProfile): string {
  const primary = ROLE_NAMES[profile.primary];
  if (!profile.secondary || profile.secondary === profile.primary) return primary;
  return `${primary}（副 ${ROLE_NAMES[profile.secondary]}）`;
}

/** 把评分权重换算成占比，方便提示词直接引用（主副定位已按 7:3 混合） */
function scoreWeightText(profile: ChampionRoleProfile): string {
  const weights = roleProfileWeights(profile);
  const total = weights.kda + weights.kp + weights.damage + weights.taken + weights.heal;
  const share = (value: number): string => `${Math.round((value / total) * 100)}%`;
  return [
    `KDA ${share(weights.kda)}`,
    `参团 ${share(weights.kp)}`,
    `输出占比 ${share(weights.damage)}`,
    `承伤占比 ${share(weights.taken)}`,
    `治疗占比 ${share(weights.heal)}`,
  ].join(' / ');
}

const CHAMPION_CLASS_NAMES: Record<ChampionClass, string> = {
  mage: '法师',
  marksman: '射手',
  assassin: '刺客',
  fighter: '战士',
  tank: '坦克',
  support: '辅助',
};

/** 英雄定位：官方分类 + 评分类型，避免模型把战士猜成长手或套错定位 */
function championProfileText(championId: number): string {
  const profile = championRoleProfile(championId);
  const classes = (profile.classes ?? []).map((item) => CHAMPION_CLASS_NAMES[item] ?? item);
  const classPart = classes.length ? `官方分类 ${classes.join('、')}；` : '';
  return `${classPart}评分类型 ${roleText(profile)}`;
}

/** 单个英雄的定位和评分权重，供选人阶段比较当前英雄与替补席 */
function championScoringText(championId: number): string {
  const profile = championRoleProfile(championId);
  return `${championProfileText(championId)}；评分权重 ${scoreWeightText(profile)}`;
}

function liveValue(
  player: PlayerReport | undefined,
  pick: (row: PlayerReport) => number | undefined,
): number | undefined {
  if (!player) return undefined;
  const value = Number(pick(player));
  return Number.isFinite(value) ? value : undefined;
}

/** “KDA 第 3/10（6.33）” */
function rankLine(
  players: PlayerReport[],
  self: PlayerReport | undefined,
  label: string,
  pick: (row: PlayerReport) => number | undefined,
  format: (value: number) => string,
): string {
  const selfValue = liveValue(self, pick);
  if (selfValue === undefined) return '';
  const values = players
    .map((row) => liveValue(row, pick))
    .filter((value): value is number => value !== undefined);
  if (values.length < 2) return '';
  const better = values.filter((value) => value > selfValue).length;
  return `${label} 第 ${better + 1}/${values.length}（${format(selfValue)}）`;
}

const LIVE_ANALYSIS_REQUEST =
  '【请分析】围绕我的评分权重和当前局内排名，告诉我这局最该补哪 2-3 项、具体差多少、怎么补；出装和打法都要服务于“赢下来 + 把评分打高”。请按系统要求输出 7 个部分。';

/** 追问时覆盖前面的 7 部分格式要求 */
const LIVE_FOLLOW_UP_GUARD =
  '【追问模式】玩家这次只问一个问题：不要重复整篇复盘，也不要按 7 个部分展开；先用一句话给结论，再给 2-4 条可执行动作，总量控制在 150-350 字。缺少数据时明确说明是推断。';

/** 把进行中的对局压缩成实时出装/打法建议的提示词 */
export function buildLiveAnalysisMessages(
  snapshot: Snapshot,
  itemName: (id: number) => string = () => '',
): ChatMessage[] {
  const { system, user } = buildLivePrompt(snapshot, itemName, LIVE_ANALYSIS_REQUEST);
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 对局中的追问：复用同一份实时数据，但只回答玩家问的那一个问题。
 * 不再要求 7 个部分的整篇复盘，避免每次追问都重刷一大段。
 */
export function buildLiveFollowUpMessages(
  snapshot: Snapshot,
  itemName: (id: number) => string,
  question: string,
): ChatMessage[] {
  const { system, user } = buildLivePrompt(snapshot, itemName, `【本次追问】${question}`);
  return [
    { role: 'system', content: `${system}\n${LIVE_FOLLOW_UP_GUARD}` },
    { role: 'user', content: user },
  ];
}

function buildLivePrompt(
  snapshot: Snapshot,
  itemName: (id: number) => string,
  request: string,
): { system: string; user: string } {
  const players = snapshot.players ?? [];
  const local = snapshot.localPlayer;
  const self =
    (local?.summonerId
      ? players.find((player) => player.summonerId === local.summonerId)
      : undefined) ?? players.find((player) => !player.isEnemy);
  const allies = players.filter((player) => !player.isEnemy);
  const enemies = players.filter((player) => player.isEnemy);
  const gameMinutes = Math.max(
    0,
    Number(snapshot.gameTime ?? 0) / 60 || self?.live?.gameMinutes || 0,
  );
  const champion = self?.championName ?? local?.championName ?? '未知英雄';
  const position = lane(self?.position);
  const selfLine = self ? liveText(self, itemName) : '未找到本人实时数据';
  const role = championRoleProfile(self?.championId ?? local?.championId ?? 0);
  const rankingText = [
    rankLine(players, self, 'KDA', (row) => row.live?.kda, (value) => fix(value, 2)),
    rankLine(players, self, '参团', (row) => row.live?.killParticipation, (value) =>
      pct(value),
    ),
    rankLine(players, self, '装备价值', (row) => row.live?.gold, (value) => fix(value)),
    rankLine(players, self, '补刀', (row) => row.live?.cs, (value) => fix(value)),
    rankLine(players, self, '等级', (row) => row.live?.championLevel, (value) => fix(value)),
    rankLine(players, self, '视野', (row) => row.live?.wardScore, (value) => fix(value)),
  ]
    .filter(Boolean)
    .join('、');

  const teamText = (rows: PlayerReport[], mine: boolean): string => {
    let mateIndex = 0;
    let enemyIndex = 0;
    return rows
      .map((row) => {
        const isSelf = row === self;
        const label = isSelf ? '我' : mine ? `队友${++mateIndex}` : `敌方${++enemyIndex}`;
        const rating =
          typeof row.rating === 'number' ? `；近期评分 ${fix(row.rating)}` : '';
        const tags = row.labels?.length ? `；标签 ${row.labels.join('、')}` : '';
        return `- ${label}（${row.championName ?? '未知英雄'} / ${lane(
          row.position,
        )}）：${liveText(row, itemName)}${rating}${tags}${rankText(row)}`;
      })
      .join('\n');
  };

  const events = (snapshot.liveEvents ?? [])
    .filter((event) =>
      ['ChampionKill', 'TurretKilled', 'InhibKilled', 'DragonKill', 'HeraldKill', 'BaronKill', 'Ace'].includes(
        event.EventName ?? '',
      ),
    )
    .slice(-12)
    .map((event) => `- ${eventClock(event.EventTime)} ${eventText(event)}`)
    .join('\n');

  const user = [
    `【对局】模式：${queueName(snapshot.queueId)}${
      snapshot.gameMode ? `（${snapshot.gameMode}）` : ''
    }；已进行 ${fix(gameMinutes, 1)} 分钟；我方 ${allies.length} 人 / 敌方 ${enemies.length} 人`,
    events ? `【本局事件】\n${events}` : '',
    `【我的英雄】${champion} / ${position}；${selfLine}`,
    liveTimelineText(snapshot.liveTimeline),
    `【评分目标】类型：${roleText(role)}；权重（局内百分位）：${scoreWeightText(
      role,
    )}。${ROLE_SCORE_FOCUS[role.primary]}`,
    rankingText ? `【当前局内排名】${rankingText}` : '',
    '【实时限制】实时接口拿不到伤害、承伤、治疗总量，也拿不到每条命伤害/经济，只能按经济、装备、等级、KDA、参团、存活时间和阵容推断；赛后结算才看真实占比。',
    recentText(self),
    '【我方】',
    teamText(allies, true),
    `【我方阵容构成】${teamCompositionText(allies)}`,
    '【敌方】',
    teamText(enemies, false),
    `【敌方阵容构成】${teamCompositionText(enemies)}。请据此判断该走半肉还是全肉，并选择针对装。`,
    request,
  ]
    .filter(Boolean)
    .join('\n\n');

  const system = [
    '你是一名严谨、务实的英雄联盟实时对局教练，擅长根据双方阵容、当前装备和战况给出可执行的出装、技能加点和打法建议。',
    '这局的首要目标是：在正常争胜的前提下，帮我把赛后单场评分打到尽可能高。评分是同一局 10 名玩家的百分位加权，不是绝对数值；权重按英雄类型不同，已在用户消息中给出。',
    '只根据我提供的本局数据与英雄知识分析，不要编造未提供的敌方装备、符文、召唤师技能、伤害数字或具体战斗过程。',
    '实时接口拿不到伤害、承伤、治疗总量；只能按经济、装备、等级、KDA、参团和阵容推断，并明确说明哪些是推断。',
    modeRuleText(snapshot.gameMode),
    itemBuildRuleText(),
    '如果提供了「我的实时每条命」，要结合死亡时间、存活时长和每条命 KDA/补刀判断我是否频繁被抓、越塔、站位过深或团战脱节；实时接口没有每条命伤害，禁止编造。',
    '装备和资源建议必须先核对模式可用性，再根据敌方阵容给分支和针对装。',
    '大乱斗/竞技场模式不要用补刀、视野、分带等召唤师峡谷标准苛责；数据不足时直接说明。',
    '阵容里标了“开黑”的可以用于判断配合和针对优先级；标注“近期同队推断”的只能当参考，不要当成确定事实。',
    '每条建议都要说明它提升哪个评分项（KDA / 参团 / 输出占比 / 承伤占比 / 治疗占比），不能只写“多参团”。',
    '优先在正常赢法内优化评分：不要建议卖队友保 KDA、刷无效伤害或刻意拖延比赛；如果赢法和评分冲突，先讲取舍再给方案。',
    '输出中文，分点清晰，必须引用具体英雄和数字。',
    '使用 Markdown 排版：每个部分用 `## 1. 小标题` 开头；部分内用 `-` 分点，重点用 `**加粗**`；每个部分先给一句结论，再用 2-5 条短要点展开。不要使用 Markdown 表格。固定输出 7 个部分：',
    '1. 局势判断（3-4 句：当前优劣势、双方阵容强势期、经济/等级/装备差、本局胜负手）',
    '2. 我的评分提升重点（复述我的评分权重；对照当前局内排名，指出最该补的 2-3 项指标、具体差多少、怎么补）',
    '3. 我的出装路线（核心装 2-3 件、鞋子、针对敌方关键英雄的防御/功能装、当前装备如何过渡、出装顺序和替换件；只列当前模式能买到且未被禁用的装备，至少列出 6 件，并明确给出半肉/全肉或输出/防装两套分支，说明敌方什么阵容选哪套）',
    '4. 技能加点与连招（主加/副加、关键连招、对线或团战释放顺序与时机）',
    '5. 对线与节奏（对线细节/刷野路线、推线或控线、回城时机、视野、资源目标；大乱斗只写站位、清线、送死时机和装备节点，不要写回城/视野/资源）',
    '6. 团战打法（站位、优先目标、开团/反打/保护；明确我该抢输出、承伤、治疗还是参团，如何少死）',
    '7. 接下来 3-5 条可执行动作（带时间/目标/资源：推线、拿龙、抱团、回家出装等，每条末尾用括号标注预计提升的评分项）',
    '要求：每个部分都要展开写，结合双方具体英雄和当前数据，总字数控制在 1400-1800 字。',
  ].join('\n');

  return { system, user };
}

/** 选人阶段：只有我方英雄和替补席，没有敌方与实时数据 */
export function buildChampSelectAnalysisMessages(
  snapshot: Snapshot,
): ChatMessage[] {
  const players = snapshot.players ?? [];
  const local = snapshot.localPlayer;
  const self =
    (local?.summonerId
      ? players.find((player) => player.summonerId === local.summonerId)
      : undefined) ?? players.find((player) => !player.isEnemy);
  const allies = players.filter((player) => !player.isEnemy);
  const championId = self?.championId ?? local?.championId ?? 0;
  const championName =
    self?.championName ?? local?.championName ?? (championId ? `英雄 ${championId}` : '未选英雄');
  const position = lane(self?.position ?? self?.recent?.mainPosition);
  const role = championRoleProfile(championId);
  const championLine = championId
    ? `${championName} / ${position}；${championUsageText(self)}`
    : '尚未选择英雄';

  let mateIndex = 0;
  const teamText = allies
    .map((row) => {
      const isSelf = row === self;
      const label = isSelf ? '我' : `队友${++mateIndex}`;
      const recent =
        typeof row.rating === 'number'
          ? `近期评分 ${fix(row.rating)}`
          : row.loading
            ? '战绩加载中'
            : '近期无战绩';
      const tags = row.labels?.length ? `；标签 ${row.labels.join('、')}` : '';
      const premade =
        row.premadeSize && row.premadeSize >= 2
          ? `；开黑 ${row.premadeSize} 人${
              row.premadeSource === 'session' ? '' : '（近期同队推断）'
            }`
          : '';
      const surrender =
        row.surrenderRisk && row.surrenderRisk.aheadSurrenders >= 2
          ? `；⚠ 近期 ${row.surrenderRisk.aheadSurrenders} 场领先时投降、${row.surrenderRisk.lossStreak} 连败`
          : '';
      const profile = row.championId ? `；${championProfileText(row.championId)}` : '';
      return `- ${label}（${row.championName ?? '未选英雄'} / ${lane(
        row.position,
      )}${profile}）：${recent}；常用英雄 ${topChampionsText(row, 3)}${tags}${premade}${surrender}${rankText(row)}`;
    })
    .join('\n');

  const aramChampions = snapshot.aramChampions ?? [];
  const aramOptionText = (champion: (typeof aramChampions)[number]): string => {
    const tags = [champion.isPriority ? '优先' : ''].filter(Boolean).join('、');
    const baseline = champion.globalBaseline;
    const trend = baseline
      ? `，全部历史 ${pct(baseline.winRate)} / 评分 ${fix(baseline.avgScore, 1)} / 排名 ${fix(
          baseline.avgRank,
          1,
        )}`
      : '';
    return `- ${champion.championName}${tags ? `（${tags}）` : ''}；${championScoringText(
      champion.championId,
    )}；我的 ${fix(champion.games)} 场 ${pct(champion.winRate)}，均分 ${fix(
      champion.avgScore,
      1,
    )}；${
      champion.globalRange ? `整体近 ${champion.globalRange} 次出场` : '本地存档'
    } ${fix(champion.globalGames)} 场 胜率 ${pct(champion.globalWinRate)}、评分 ${fix(
      champion.globalAvgScore,
      1,
    )}、平均排名 ${fix(champion.globalAvgRank, 1)}${trend}`;
  };
  const currentAram = aramChampions.filter((champion) => champion.isCurrent);
  const benchAram = aramChampions.filter((champion) => !champion.isCurrent);
  const aramText = aramChampions.length
    ? [
        currentAram.length
          ? `【当前英雄】\n${currentAram.map(aramOptionText).join('\n')}`
          : '',
        `【替补席】\n${
          benchAram.length ? benchAram.map(aramOptionText).join('\n') : '无替补'
        }`,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const aramOpeningRule =
    snapshot.gameMode === 'ARAM'
      ? '大乱斗开局就是 3 级、1400 金币，可以直接在泉水商店买满出门装：先买一件大乱斗专属守护者装备（每件 950 且限购 1 件；守护者号角=坦克/前排承伤，格挡来自英雄的伤害；守护者战锤=AD 战士/射手，25 攻击力 + 5% 生命偷取；守护者之刃=AD 技能型/刺客，30 攻击力 + 15 技能急速；守护者法球=AP 法师，50 法强 + 回蓝），再用鞋子（300）、短剑/组件或复用型药水把 1400 金币用到接近 0。不要照搬召唤师峡谷的“多兰盾/多兰刃 + 红药”模板，不要把 1400 金币剩下大半，也不要写成第一次死亡后才开始出装。'
      : '';
  const buildOrderRequirement =
    snapshot.gameMode === 'ARAM'
      ? '；大乱斗必须写出用满 1400 金币的出门装清单（守护者系列 + 鞋子/组件/复用型药水）、第一件成装、鞋子和后续针对装顺序'
      : '';
  const modeText = snapshot.gameMode ? `（${snapshot.gameMode}）` : '';
  const user = [
    `【选人阶段】队列：${queueName(snapshot.queueId)}${modeText}；我方 ${allies.length} 人；敌方英雄在选人阶段不可见，未知`,
    `【我的英雄】${championLine}`,
    `【评分目标】类型：${roleText(role)}；权重（局内百分位）：${scoreWeightText(
      role,
    )}。${ROLE_SCORE_FOCUS[role.primary]}`,
    recentText(self),
    `【我的常用英雄】${topChampionsText(self)}`,
    `【我方阵容】\n${teamText || '- 暂无队友数据'}`,
    `【我方阵容构成】${teamCompositionText(allies)}`,
    snapshot.surrenderWarning
      ? `【避坑提醒】${snapshot.surrenderWarning.title}：${snapshot.surrenderWarning.detail}`
      : '',
    aramText ? `【大乱斗可选英雄】\n${aramText}` : '',
    '【数据限制】选人阶段只能看到我方英雄/替补席和近期战绩；敌方英雄、敌方阵容、符文和召唤师技能都未知，不要编造。',
    '【请分析】先判断当前英雄是否适合我方阵容，再给出符文、召唤师技能、出装和开局计划；如果应该换英雄，给出 2-3 个具体备选和理由。按系统要求输出 6 个部分。',
  ]
    .filter(Boolean)
    .join('\n\n');

  const system = [
    '你是一名严谨、务实的英雄联盟选人阶段教练，擅长根据我方阵容、我的英雄池和近期战绩给出选人、符文、召唤师技能、出装与开局建议。',
    '现在是选人阶段：敌方英雄和敌方阵容未知，不要编造敌方选择、对线对手或具体战斗过程。',
    '这局的目标是：选出适合阵容、能赢下来、并且能让我打出高赛后评分的英雄。是否保留当前英雄要和替补席逐项比较：既看阵容缺口，也看我玩这个英雄的场次 / 胜率 / 均分、该英雄全体强度和评分权重；不要为了换而换，也不要在当前英雄个人表现明显更差时硬留。',
    '评分权重按最终使用的英雄定位计算，换英雄后权重会一起变化。评估替补时必须用该替补自己的定位和评分权重，不能拿当前英雄的权重套在替补上；例如坦克的承伤权重最高，不能用“坦克承伤评分难拉高”作为不换的理由。',
    '【我方阵容】已经给出每个英雄的定位和【我方阵容构成】统计；判断前排 / 输出时直接依据这些数据，不要自行猜测近战 / 远程人数，也不要把战士算成长手。',
    '【当前英雄】和【替补席】是两个不同列表：当前英雄不在替补席里；保留指保留当前英雄，换人只能从替补席里选。',
    '大乱斗没有锁定英雄的操作，不要建议“锁定”；请写“保留当前英雄”或“换上替补某某”。',
    '当前英雄个人样本很少（1-2 场）或均分明显偏低时，必须明确提示样本小和风险，并认真对比替补席里个人数据或全体数据更好的选项，不要只用“补前排”一句带过。',
    '如果当前英雄明显不适合我方阵容，直接指出缺什么，并给出 2-3 个备选英雄及理由；备选优先从我的常用英雄里选，超出英雄池时明确说明是通用建议。',
    modeRuleText(snapshot.gameMode),
    aramOpeningRule,
    '装备、符文和召唤师技能建议必须先核对当前模式可用性；大乱斗不要推荐禁用装备，也不要写回城、插眼、分带和争夺小龙/大龙。',
    '出装路线必须按购买顺序写清楚：出门装 → 第一件成装 → 鞋子 → 后续针对装/替换件；每套分支按顺序列出 6 件左右完整装备（含鞋子），先完成核心输出/承伤装再补针对性防装，不要连续堆 3 件纯防装把核心装无限推迟。装备名使用客户端当前版本的正式全名（如“日炎圣盾”而不是只写“日炎”）。',
    '敌方阵容未知时，出装至少给对多 AD / 多 AP 两套通用分支，并说明进入游戏后看到敌方阵容时如何切换；不要只给一套固定顺序。',
    '不要建议秒选、抢位置、挂机或消极游戏；需要队友配合时给出礼貌、具体的沟通话术。',
    '我方阵容里出现「领先时投降」「连败」标记时，在选人结论或阵容判断里明确提醒我注意这类队友，建议把胜负寄托在自己身上、降低对他们的配合依赖；语气客观，说明只是近期数据推断。',
    '使用 Markdown 排版：每个部分用 `## 1. 小标题` 开头；部分内用 `-` 分点，重点用 `**加粗**`；每个部分先给一句结论，再用 2-5 条短要点展开。不要使用 Markdown 表格。固定输出 6 个部分：',
    '1. 选人结论（留当前英雄还是换；大乱斗明确说留当前还是换替补，并引用当前英雄与替补席的场次 / 均分 / 全体评分或定位权重做对比；需要换时给出 2-3 个备选和理由）',
    '2. 阵容判断（基于提供的我方阵容构成说明伤害类型、前排、控制、开团和保护，缺什么；敌方未知）',
    '3. 我的评分目标（英雄类型权重；本局优先打 KDA / 参团 / 输出 / 承伤 / 治疗中的哪几项）',
    `4. 符文、召唤师技能与出装（给出具体选择；只列当前模式能买到且未被禁用的装备，说明核心装、鞋子和针对装；至少列出 5 件，并给对多 AD / 多 AP 两套分支${buildOrderRequirement}）`,
    '5. 开局计划（召唤师峡谷：一级团/对线或刷野路线、第一次回城、视野；大乱斗：用满 1400 金币的出门装、第一波站位、清线，以及第一次死亡后的补装/换装节点）',
    '6. 选人结束前 3-5 条可执行动作（换英雄、换符文、和队友沟通等，每条带理由和预期收益）',
    '要求：每个部分都要展开写，结合我方具体英雄和我的近期数据，总字数控制在 900-1300 字。',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** 把一局详情压缩成适合模型阅读的中文摘要（不含召唤师名字） */
export function buildAnalysisMessages(
  detail: MatchDetail,
  itemName: (id: number) => string = () => '',
  timeline?: MatchTimeline,
): ChatMessage[] {
  const rows = (detail.scoreboard ?? []).slice(0, 10);
  const self =
    rows.find((row) => row.puuid && row.puuid === detail.selfPuuid) ??
    rows.find((row) => !row.isEnemy) ??
    rows[0];
  const myTeamId = self?.teamId;

  const reportByPuuid = new Map<string, PlayerReport>();
  for (const player of detail.players ?? []) {
    if (player.puuid) reportByPuuid.set(player.puuid, player);
  }
  const selfReport = self?.puuid ? reportByPuuid.get(self.puuid) : undefined;

  const teamText = (teamRows: MatchScoreboardPlayer[], mine: boolean): string => {
    let mateIndex = 0;
    let enemyIndex = 0;
    return teamRows
      .map((row) => {
        const isSelf = row === self;
        const label = isSelf ? '我' : mine ? `队友${++mateIndex}` : `对手${++enemyIndex}`;
        const report = row.puuid ? reportByPuuid.get(row.puuid) : undefined;
        const recentRating =
          typeof report?.rating === 'number' ? `近期评分 ${fix(report.rating)}；` : '';
        const tags = row.tags?.length ? `标签 ${row.tags.join('、')}；` : '';
        const premade =
          report?.premadeSize && report.premadeSize >= 2
            ? `开黑 ${report.premadeSize} 人${
                report.premadeSource === 'session' ? '' : '（近期同队推断）'
              }；`
            : '';
        if (isSelf) {
          return `- ${label}（${row.championName ?? '未知英雄'} / ${lane(row.position)}）：本局评分 ${fix(
            row.score,
          )}；${recentRating}${premade}${tags}`;
        }
        return `- ${label}（${row.championName ?? '未知英雄'} / ${lane(row.position)}）：KDA ${kdaText(
          row,
        )}；补刀 ${fix(row.cs)}；经济 ${fix(row.gold)}；伤害 ${fix(row.damage)}；承伤 ${fix(
          row.damageTaken,
        )}；视野 ${fix(row.vision)}；评分 ${fix(row.score)}；${recentRating}${premade}${tags}装备 ${itemsText(
          row,
          itemName,
        )}`;
      })
      .join('\n');
  };

  const mineText = self
    ? [
        `【我的表现】英雄：${self.championName ?? '未知'}；位置：${lane(self.position)}；KDA：${kdaText(self)}`,
        `补刀 ${fix(self.cs)}（${fix(self.csPerMin, 1)}/分）；经济 ${fix(self.gold)}；伤害 ${fix(
          self.damage,
        )}（占比 ${pct(self.damageShare)}）；承伤 ${fix(self.damageTaken)}（占比 ${pct(
          self.tankShare,
        )}）；参团 ${pct(self.killParticipation)}；视野 ${fix(self.vision)}；治疗 ${fix(self.heal)}`,
        `评分 ${fix(self.score)}${self.grade ? `（${self.grade}）` : ''}；装备：${itemsText(
          self,
          itemName,
        )}`,
        timelineText(self.timeline),
        lifeTimelineText(timeline, detail.selfPuuid ?? self.puuid),
      ]
        .filter(Boolean)
        .join('\n')
    : '【我的表现】未找到本人数据';

  const myTeam = rows.filter((row) => row.teamId === myTeamId);
  const enemyTeam = rows.filter((row) => row.teamId !== myTeamId);
  const user = [
    `【对局】模式：${detail.queueName ?? '未知'}${
      detail.gameMode ? `（${detail.gameMode}）` : ''
    }；时长 ${fix((Number(detail.gameDuration) || 0) / 60, 1)} 分钟；结果：${
      self?.win ? '胜' : '负'
    }；时间：${formatTime(detail.gameCreation)}`,
    mineText,
    recentText(selfReport),
    '【我方】',
    teamText(myTeam, true),
    `【我方阵容构成】${teamCompositionText(myTeam)}`,
    '【敌方】',
    teamText(enemyTeam, false),
    `【敌方阵容构成】${teamCompositionText(enemyTeam)}。请据此判断半肉/全肉和针对装。`,
    '【请分析】请按系统要求输出 7 个部分，重点分析“我”；数据不足时直接说明，不要编造。',
  ]
    .filter(Boolean)
    .join('\n\n');

  const system = [
    '你是一名严谨、务实的英雄联盟复盘教练。',
    '只根据我提供的本局结算数据和近期战绩分析，不要编造没有发生的事件（例如具体团战、视野布控过程）。',
    '输出中文，分点清晰，必须引用具体数字；大乱斗/竞技场模式不要用补刀、视野苛责。',
    modeRuleText(detail.gameMode),
    '装备和资源建议必须先核对模式可用性；如果本局出装包含该模式禁用或买不到的装备，直接指出。',
    itemBuildRuleText(),
    '阵容里标了“开黑”的可以用于判断配合和针对优先级；标注“近期同队推断”的只能当参考，不要当成确定事实。',
    '如果提供了「我的每条命时间线」，要结合每条命的存活时长、KDA、补刀/金币增量、等级和击杀者分析我的死亡节点、强势期与节奏问题；官方接口没有每条命伤害，严禁编造每条命伤害，只能引用整局伤害/承伤。',
    '使用 Markdown 排版：每个部分用 `## 1. 小标题` 开头；部分内用 `-` 分点，重点用 `**加粗**`；每个部分先给一句结论，再用 2-5 条短要点展开。不要使用 Markdown 表格。固定输出 7 个部分：',
    '1. 局势总览（2-3 句：胜负主因、双方阵容与关键差距、本局节奏）',
    '2. 胜负关键（3-4 条，每条带具体数字和英雄/位置）',
    '3. 我的表现剖析（亮点 2-3 条 + 问题 2-3 条，带 KDA/伤害/参团/补刀/视野等数字）',
    '4. 队友与对手（分别点出 1-2 名关键玩家及其影响，不要只罗列数据）',
    '5. 出装与资源复盘（先确认装备在当前模式可购买；当前出装是否合理、可替换装备、经济/资源节奏；按敌方阵容给出半肉/全肉或输出/防装两套分支）',
    '6. 改进建议（4-5 条，覆盖对线/节奏/团战/出装/资源；大乱斗/竞技场不要写视野、分带和回城）',
    '7. 如果重来一次，最该改的一件事',
    '要求：每个部分都要展开写，不要只写一句话；总字数控制在 1200-1600 字。',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** 调用 OpenAI 兼容的流式接口，把增量内容回调出去 */
export async function streamChatCompletion(
  config: AiConfig,
  messages: ChatMessage[],
  onDelta: (text: string) => void,
  signal: AbortSignal,
  sessionId?: string,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('AI 请求超时（180 秒）')), 180_000);
  const forwardAbort = () => controller.abort(signal.reason);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', forwardAbort, { once: true });

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'lol-mate-stats/0.1',
    };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    if (config.opencode && sessionId) headers['x-opencode-session'] = sessionId;

    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      stream: true,
      temperature: 0.4,
      max_tokens: 6000,
    };
    // DeepSeek 推理模式会先输出大量 reasoning_content，容易超时或把正文截断；
    // 复盘/出装建议不需要长链推理，直接关闭 thinking 更快更稳定。
    if (config.opencode && /deepseek/i.test(config.model)) {
      body.thinking = { type: 'disabled' };
    }

    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `AI 服务 HTTP ${response.status}${text ? `：${text.slice(0, 300)}` : ''}`,
      );
    }
    if (!response.body) throw new Error('AI 服务没有返回内容');
    await readCompletionStream(response.body, onDelta);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', forwardAbort);
  }
}

/** 解析 SSE 格式的 chat.completions 流 */
async function readCompletionStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (text: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.startsWith('data:')) {
        total = handleSseData(line.slice(5).trim(), onDelta, total);
        if (total < 0) return;
      }
      index = buffer.indexOf('\n');
    }
  }
}

function handleSseData(data: string, onDelta: (text: string) => void, total: number): number {
  if (!data) return total;
  if (data.includes('DONE')) return -1;
  try {
    return parseChunk(data, onDelta, total);
  } catch {
    return total;
  }
}

function parseChunk(data: string, onDelta: (text: string) => void, total: number): number {
  const payload = JSON.parse(data) as Record<string, unknown>;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as
    | { delta?: { content?: string }; message?: { content?: string } }
    | undefined;
  const delta = first?.delta?.content ?? first?.message?.content;
  if (typeof delta !== 'string' || !delta) return total;
  onDelta(delta);
  return total + delta.length;
}
