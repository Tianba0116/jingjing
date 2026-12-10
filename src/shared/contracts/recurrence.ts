// 重复规则。只放类型、常量和纯函数（主进程和渲染层共用）。
// 计算都按传入的 IANA 时区进行，不依赖进程时区。

export type RecurrenceKind = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval';

export interface RecurrenceRule {
  kind: RecurrenceKind;
  /** daily / weekdays / weekly / monthly 的时刻 */
  hour: number;
  minute: number;
  /** weekly：周一 1 … 周日 7（至少一天） */
  days?: number[];
  /** monthly：每月几号（1～31；该月没有这一天时取月末） */
  monthDay?: number;
  /** interval：每隔多少分钟（≥ 30） */
  everyMinutes?: number;
  /** interval：生效时段（含开始，含结束），分钟数，例如 9:00 → 540 */
  windowStart?: number;
  windowEnd?: number;
  /** interval：只在工作日生效 */
  weekdaysOnly?: boolean;
  /** 结束时间（UTC 毫秒，含）或次数；都不填表示一直重复 */
  until?: number | null;
  count?: number | null;
}

export const INTERVAL_MIN_MINUTES = 30;
/** 说了“每隔”但没说时段时的默认时段 */
export const DEFAULT_WINDOW = { start: 9 * 60, end: 21 * 60 };

const WEEKDAY_TEXT = ['', '一', '二', '三', '四', '五', '六', '日'];
const pad = (n: number): string => String(n).padStart(2, '0');
const clock = (minutes: number): string => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** 规则的中文描述，例如“每个工作日 09:00” */
export function describeRule(rule: RecurrenceRule): string {
  const at = clock(rule.hour * 60 + rule.minute);
  let text: string;
  switch (rule.kind) {
    case 'daily':
      text = `每天 ${at}`;
      break;
    case 'weekdays':
      text = `每个工作日 ${at}`;
      break;
    case 'weekly': {
      const days = [...(rule.days ?? [])].sort((a, b) => a - b);
      text = days.length === 7 ? `每天 ${at}` : `每周${days.map((d) => WEEKDAY_TEXT[d]).join('、')} ${at}`;
      break;
    }
    case 'monthly':
      text = `每月 ${rule.monthDay} 日 ${at}${(rule.monthDay ?? 1) > 28 ? '（没有这一天的月份在月末）' : ''}`;
      break;
    case 'interval': {
      const every = rule.everyMinutes ?? 60;
      const span = every % 60 === 0 ? `${every / 60} 小时` : `${every} 分钟`;
      text = `${rule.weekdaysOnly ? '工作日' : '每天'} ${clock(rule.windowStart ?? DEFAULT_WINDOW.start)}–${clock(rule.windowEnd ?? DEFAULT_WINDOW.end)} 每隔 ${span}`;
      break;
    }
  }
  if (rule.count) text += `，共 ${rule.count} 次`;
  return text;
}

// ---------- 时区换算（与 main/application/time-resolver 相同的算法，渲染层也要用） ----------

interface Zoned {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function zoned(ms: number, timeZone: string): Zoned & { second: number } {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    formatters.set(timeZone, f);
  }
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts['year']),
    month: Number(parts['month']),
    day: Number(parts['day']),
    hour: Number(parts['hour']) % 24,
    minute: Number(parts['minute']),
    second: Number(parts['second']),
    weekday: WEEKDAY_INDEX[parts['weekday'] ?? ''] ?? 1,
  };
}

function wall(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const z = zoned(guess, timeZone);
    const diff = target - Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function addDays(d: { year: number; month: number; day: number }, n: number): { year: number; month: number; day: number } {
  const x = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return { year: x.getUTCFullYear(), month: x.getUTCMonth() + 1, day: x.getUTCDate() };
}

function weekdayOf(d: { year: number; month: number; day: number }): number {
  const w = new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
  return w === 0 ? 7 : w;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 这一天的所有发生时刻（按时间先后） */
function slotsOn(rule: RecurrenceRule, d: { year: number; month: number; day: number }, timeZone: string): number[] {
  const wd = weekdayOf(d);
  const at = (minutes: number): number => wall(d.year, d.month, d.day, Math.floor(minutes / 60), minutes % 60, timeZone);
  switch (rule.kind) {
    case 'daily':
      return [at(rule.hour * 60 + rule.minute)];
    case 'weekdays':
      return wd <= 5 ? [at(rule.hour * 60 + rule.minute)] : [];
    case 'weekly':
      return (rule.days ?? []).includes(wd) ? [at(rule.hour * 60 + rule.minute)] : [];
    case 'monthly': {
      const target = Math.min(rule.monthDay ?? 1, daysInMonth(d.year, d.month));
      return d.day === target ? [at(rule.hour * 60 + rule.minute)] : [];
    }
    case 'interval': {
      if (rule.weekdaysOnly && wd > 5) return [];
      const every = Math.max(INTERVAL_MIN_MINUTES, rule.everyMinutes ?? 60);
      const start = rule.windowStart ?? DEFAULT_WINDOW.start;
      const end = rule.windowEnd ?? DEFAULT_WINDOW.end;
      const slots: number[] = [];
      for (let m = start; m <= end && m < 24 * 60; m += every) slots.push(at(m));
      return slots;
    }
  }
}

/**
 * 严格晚于 after 的下一次发生时间；超过 until 时返回 null。次数（count）由调用方按已发生次数判断。
 * 最多向后查找 400 天。
 */
export function nextOccurrence(rule: RecurrenceRule, after: number, timeZone: string): number | null {
  const start = zoned(after, timeZone);
  let day = { year: start.year, month: start.month, day: start.day };
  for (let i = 0; i < 400; i++) {
    for (const slot of slotsOn(rule, day, timeZone)) {
      if (slot > after) {
        if (rule.until != null && slot > rule.until) return null;
        return slot;
      }
    }
    day = addDays(day, 1);
  }
  return null;
}

/** (from, to] 之间的发生次数（用于“错过了 N 次”），最多数到 cap */
export function countOccurrences(rule: RecurrenceRule, from: number, to: number, timeZone: string, cap = 999): number {
  let n = 0;
  let cursor = from;
  while (n < cap) {
    const next = nextOccurrence(rule, cursor, timeZone);
    if (next === null || next > to) break;
    n++;
    cursor = next;
  }
  return n;
}

/** 规则是否完整、可用 */
export function validateRule(rule: RecurrenceRule): string | null {
  const okTime = Number.isInteger(rule.hour) && rule.hour >= 0 && rule.hour <= 23 && Number.isInteger(rule.minute) && rule.minute >= 0 && rule.minute <= 59;
  if (rule.kind !== 'interval' && !okTime) return '时刻不正确';
  if (rule.kind === 'weekly' && !(rule.days?.length && rule.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7))) return '请选择星期几';
  if (rule.kind === 'monthly' && !(Number.isInteger(rule.monthDay) && (rule.monthDay as number) >= 1 && (rule.monthDay as number) <= 31)) return '请选择每月几号';
  if (rule.kind === 'interval') {
    const every = rule.everyMinutes ?? 0;
    if (!Number.isInteger(every) || every < INTERVAL_MIN_MINUTES || every > 12 * 60) return `间隔需要在 ${INTERVAL_MIN_MINUTES} 分钟到 12 小时之间`;
    const start = rule.windowStart ?? DEFAULT_WINDOW.start;
    const end = rule.windowEnd ?? DEFAULT_WINDOW.end;
    if (!(start >= 0 && end < 24 * 60 && start < end)) return '时段不正确';
  }
  if (rule.count != null && !(Number.isInteger(rule.count) && rule.count >= 1 && rule.count <= 1000)) return '次数不正确';
  return null;
}
