// 主动陪伴：她偶尔主动开口时用到的类型、默认值和纯计算（安静时段、配额上限）。

/**
 * 依据的种类，都来自你自己的记录（“她惦记的事”）：
 * 你的日子和近况（倒数日、带日期或期限的记忆）；你允许她问的事项；和这些事有关的收藏、读过的文章。
 */
export const PROACTIVE_KINDS = ['event', 'topic_checkin', 'interest_share'] as const;
export type ProactiveKind = (typeof PROACTIVE_KINDS)[number];

export const PROACTIVE_KIND_LABELS: Record<ProactiveKind, string> = {
  event: '你的日子和近况',
  topic_checkin: '你允许她问的事项',
  interest_share: '和这些事有关的收藏',
};

/** 一件事的哪一拍：同一件事的同一拍只说一次（事项问进展隔几天可以再问） */
export const PROACTIVE_BEATS = ['before', 'dayof', 'after', 'midway', 'checkin', 'congrats', 'share'] as const;
export type ProactiveBeat = (typeof PROACTIVE_BEATS)[number];

export const BEAT_LABELS: Record<ProactiveBeat, string> = {
  before: '前一天提一句',
  dayof: '当天说一句',
  after: '之后问问怎么样',
  midway: '中途问问',
  checkin: '问问进展',
  congrats: '道一声喜',
  share: '分享',
};

/** 主动程度：关 / 少一点（每天 1 次）/ 默认（每天 2 次） */
export type ProactiveLevel = 'off' | 'less' | 'normal';
export const PROACTIVE_LEVELS: ProactiveLevel[] = ['off', 'less', 'normal'];
export const PROACTIVE_LEVEL_LABELS: Record<ProactiveLevel, string> = { off: '关', less: '少一点', normal: '默认' };
export const DAILY_LIMIT: Record<ProactiveLevel, number> = { off: 0, less: 1, normal: 2 };

/** 每种依据：正常 / 少一点（每 7 天最多 1 次）/ 不要 */
export type KindSetting = 'normal' | 'less' | 'off';
export const KIND_SETTING_LABELS: Record<KindSetting, string> = { normal: '正常', less: '少一点', off: '不要' };

/** 一段安静时段。days 用 1～7 表示周一到周日；end 早于 start 时跨午夜 */
export interface QuietRange {
  id: string;
  days: number[];
  start: string;
  end: string;
}

export interface ProactiveSettings {
  level: ProactiveLevel;
  kinds: Record<ProactiveKind, KindSetting>;
  quietHours: QuietRange[];
  /** 第一次开口时问过“可以这样偶尔找你说说话吗”并得到了回答 */
  consented: boolean;
}

export const DEFAULT_PROACTIVE_SETTINGS: ProactiveSettings = {
  level: 'normal',
  kinds: { event: 'normal', topic_checkin: 'normal', interest_share: 'normal' },
  quietHours: [],
  consented: false,
};

export const QUIET_HOURS_MAX = 8;
export const WEEKDAYS = [1, 2, 3, 4, 5];
export const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

/** 设置页和对话里含糊说法用的预设 */
export const QUIET_PRESETS: Array<{ label: string; days: number[]; start: string; end: string }> = [
  { label: '工作日上午', days: WEEKDAYS, start: '09:00', end: '12:00' },
  { label: '工作日下午', days: WEEKDAYS, start: '14:00', end: '18:00' },
  { label: '每天午休', days: EVERY_DAY, start: '12:00', end: '13:30' },
];

/** 夜里固定不开口 */
export const NIGHT_START_MINUTES = 23 * 60;
export const NIGHT_END_MINUTES = 7 * 60;

export const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function minutesOf(hm: string): number {
  const [h, m] = hm.split(':').map(Number) as [number, number];
  return h * 60 + m;
}

/**
 * 本地某个时刻是否在安静时段里。weekday 1～7，minutes 是当天第几分钟。
 * 跨午夜的一段（22:00–07:00）：前半段按开始那天算，后半段按前一天是否在 days 里算。
 */
export function inQuietRange(range: Pick<QuietRange, 'days' | 'start' | 'end'>, weekday: number, minutes: number): boolean {
  const start = minutesOf(range.start);
  const end = minutesOf(range.end);
  if (start === end) return false;
  if (start < end) return range.days.includes(weekday) && minutes >= start && minutes < end;
  const yesterday = weekday === 1 ? 7 : weekday - 1;
  return (range.days.includes(weekday) && minutes >= start) || (range.days.includes(yesterday) && minutes < end);
}

export function isNight(minutes: number): boolean {
  return minutes >= NIGHT_START_MINUTES || minutes < NIGHT_END_MINUTES;
}

const DAY_NAMES = ['', '一', '二', '三', '四', '五', '六', '日'];

/** “工作日 09:00–12:00”“周六、周日 10:00–12:00” */
export function quietRangeText(range: Pick<QuietRange, 'days' | 'start' | 'end'>): string {
  const days = [...range.days].sort((a, b) => a - b);
  const key = days.join(',');
  const dayText =
    key === EVERY_DAY.join(',') ? '每天' : key === WEEKDAYS.join(',') ? '工作日' : key === '6,7' ? '周末' : days.map((d) => `周${DAY_NAMES[d]}`).join('、');
  const overnight = minutesOf(range.end) < minutesOf(range.start) ? '（到第二天）' : '';
  return `${dayText} ${range.start}–${range.end}${overnight}`;
}

/** 她惦记的那一件来自哪条记录 */
export const COMPANION_TARGET_TYPES = ['countdown', 'memory', 'topic', 'favorite', 'reading'] as const;
export type CompanionTargetType = (typeof COMPANION_TARGET_TYPES)[number];
export interface CompanionTarget {
  type: CompanionTargetType;
  id: string;
}

/** 分享打开那一条；其余的都接到对话里聊 */
export function opensSource(target: CompanionTarget): boolean {
  return target.type === 'favorite' || target.type === 'reading';
}

export interface ProactiveDeliveryDto {
  id: string;
  kind: ProactiveKind;
  beat: ProactiveBeat;
  /** 为什么出现：由本地记录生成 */
  reason: string;
  text: string | null;
  /** 那句话是模型写的还是本地模板 */
  source: 'model' | 'template' | null;
  state: 'reserved' | 'shown' | 'skipped' | 'unknown';
  feedback: ProactiveFeedback | null;
  target: CompanionTarget;
  createdAt: number;
  shownAt: number | null;
}

export type ProactiveFeedback = 'open' | 'later' | 'less' | 'dismiss';
export type ConsentAnswer = 'yes' | 'less' | 'no';

/** 门禁和配额拦下的原因码，设置页显示最近一次 */
export const BLOCK_REASON_TEXT: Record<string, string> = {
  OFF: '主动陪伴关着',
  QUOTA: '今天的次数用完了',
  COOLDOWN: '离上次开口不到 60 分钟',
  ROLLING: '最近 24 小时说得够多了',
  LOCKED: '屏幕锁着',
  ASLEEP: '电脑在睡眠',
  FOCUS: '你在专注',
  QUIET_MODE: '安静模式开着',
  QUIET_HOURS: '在你设的安静时段里',
  NIGHT: '夜里不打扰',
  PET_HIDDEN: '她藏起来了',
  FULLSCREEN: '有程序在全屏（或者看不出是不是全屏）',
  TYPING: '你正在输入',
  AWAY: '你不在电脑前',
  WARMUP: '刚打开应用',
  BUBBLE: '提醒气泡正在显示',
  NO_BREAK: '不在你忙完一段的间隙',
  NO_CANDIDATE: '没有到该说的时候',
  TRIES: '今天尝试的次数到上限了',
  CHOSE_QUIET: '她想了想，决定不说',
};

export interface ProactiveStatusDto {
  settings: ProactiveSettings;
  limit: number;
  usedToday: number;
  recent: ProactiveDeliveryDto[];
  lastBlocked: { reason: string; at: number } | null;
}

/** 气泡里她主动说的一句话 */
export interface CompanionBubble {
  deliveryId: string;
  kind: ProactiveKind;
  reason: string;
  target: CompanionTarget;
  /** “看看”按钮的文字：分享是“看看”，其余是“去聊聊” */
  openLabel: string;
  /** 第一次开口：多一行“以后可以这样偶尔找你说说话吗？” */
  askConsent: boolean;
}

/** 信箱里的这一条 */
export interface CompanionInboxDto {
  deliveryId: string;
  kind: ProactiveKind;
  reason: string;
  target: CompanionTarget;
  openLabel: string;
  feedback: ProactiveFeedback | null;
}

export const COMPANION_AUTO_HIDE_MS = 60_000;
export const COMPANION_TEXT_MAX = 60;

/** “她惦记的事”页面上的一件 */
export interface ProactiveThreadDto {
  target: CompanionTarget;
  kind: ProactiveKind;
  title: string;
  /** 来自哪条记录，例如“倒数日 · 12 月 15 日” */
  source: string;
  /** 下次大概什么时候说；都说过了是 null */
  next: string | null;
  last: { text: string; at: number; feedback: ProactiveFeedback | null; replied: boolean } | null;
  muted: boolean;
}
