// 倒数日与桌面卡片：只放类型、常量和纯计算。

export const COUNTDOWN_TITLE_MAX = 40;
/** 删除后可以撤销的时间；之后清理 */
export const COUNTDOWN_RETENTION_MS = 7 * 24 * 3600_000;

export interface CountdownDto {
  id: string;
  title: string;
  /** 本地日历上的日期 YYYY-MM-DD；天数按日历算，不按 24 小时算 */
  targetDate: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** 本机时区下某一刻的日期 YYYY-MM-DD */
export function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 两个日历日期相差几天（to - from）；与时区、夏令时无关 */
export function daysBetween(from: string, to: string): number {
  return Math.round((utcDay(to) - utcDay(from)) / 86_400_000);
}

/** 日期是否真实存在（例如没有 2 月 30 日） */
export function isRealDate(key: string): boolean {
  if (!DATE_KEY.test(key)) return false;
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

/** 卡片和列表上的说法：还有 N 天 / 就是今天 / 已过 N 天 */
export function countdownText(days: number): string {
  if (days === 0) return '就是今天';
  if (days === 1) return '明天';
  return days > 0 ? `还有 ${days} 天` : `已过 ${-days} 天`;
}

/** 卡片上的日期：12月31日 周四 */
export function shortDateText(key: string): string {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${m}月${d}日 ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][weekday]}`;
}

function utcDay(key: string): number {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// ---------- 桌面卡片 ----------

export type DeskCardId = 'countdown' | 'plan' | 'papers';
export const DESK_CARDS: Array<{ id: DeskCardId; label: string }> = [
  { id: 'countdown', label: '倒数' },
  { id: 'plan', label: '今天的安排' },
  { id: 'papers', label: '论文' },
];

export interface DeskCardState {
  enabled: boolean;
  /** 自己放时是否置顶：盖在其他窗口上面；默认不置顶。跟着宠物时和宠物一样在上层 */
  onTop: boolean;
  /** 跟在宠物身边（默认）；拖离她以后变成自己放 */
  docked: boolean;
  /** 跟着宠物时一直展开；默认折成小签 */
  pinnedOpen: boolean;
}

export type DeskCardsPrefs = Record<DeskCardId, DeskCardState>;

export const DEFAULT_DESK_CARDS: DeskCardsPrefs = {
  countdown: { enabled: false, onTop: false, docked: true, pinnedOpen: false },
  plan: { enabled: false, onTop: false, docked: true, pinnedOpen: false },
  papers: { enabled: false, onTop: false, docked: true, pinnedOpen: false },
};
