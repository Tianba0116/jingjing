// 每日简报：每个本地日期第一次可交互时汇总今天。本地生成，不调用模型。
// 简报内容在生成时写入信箱（payload_json），以后查看的是当时的样子，不随后来的修改变化。

import { formatClock } from '../../shared/format-time';
import { daysBetween } from '../../shared/contracts/countdowns';
import type { BriefLine } from '../../shared/contracts/reminders';
import { formatInZone, fromZoned, toZoned } from '../application/time-resolver';
import type { Database } from '../storage/database';
import { briefPaperLine, markDigestDelivered } from './paper-digest';

export type BriefMode = 'popup' | 'inbox' | 'off';

const LAST_DATE_KEY = 'brief.lastDate';
/** 到了这个钟点门禁还一直不通过，就只进信箱 */
const INBOX_ONLY_AFTER_HOUR = 20;
const MAX_ITEMS = 5;

export function localDate(now: number, timeZone: string): string {
  const z = toZoned(now, timeZone);
  return `${z.year}-${String(z.month).padStart(2, '0')}-${String(z.day).padStart(2, '0')}`;
}

function dayRange(date: string, timeZone: string): { start: number; end: number } {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const start = fromZoned(y, m, d, 0, 0, timeZone);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return { start, end: fromZoned(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, timeZone) };
}

/** 今天的内容；没有任何内容时返回空数组 */
export function buildBrief(db: Database, now: number, timeZone: string): BriefLine[] {
  const { end } = dayRange(localDate(now, timeZone), timeZone);
  const lines: BriefLine[] = [];
  // 倒数日：当天和前一天说一声
  const today = localDate(now, timeZone);
  const soon = db.all<{ title: string; target_date: string }>(
    `SELECT title, target_date FROM countdowns WHERE deleted_at IS NULL AND target_date >= ? ORDER BY target_date LIMIT 20`,
    today,
  );
  for (const c of soon) {
    const days = daysBetween(today, c.target_date);
    if (days === 0) lines.push({ text: `今天就是“${c.title}”`, view: 'tasks' });
    else if (days === 1) lines.push({ text: `明天就是“${c.title}”啦`, view: 'tasks' });
  }
  // 今天还没到的提醒和跟进；健康提醒不列（太多、意义不大）
  const planned = db.all<{ kind: string; content: string; due_at: number }>(
    `SELECT kind, content, due_at FROM scheduled_actions
     WHERE status = 'scheduled' AND due_at > ? AND due_at < ? AND (category IS NULL OR category NOT LIKE 'health:%')
     ORDER BY due_at`,
    now,
    end,
  );
  for (const p of planned.slice(0, MAX_ITEMS)) {
    lines.push({
      text: `${formatClock(p.due_at)} ${p.kind === 'follow_up' ? `来问：${p.content}` : p.content}`,
      view: 'reminders',
    });
  }
  if (planned.length > MAX_ITEMS) lines.push({ text: `还有 ${planned.length - MAX_ITEMS} 个提醒`, view: 'reminders' });
  const tasks = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'open' AND deleted_at IS NULL`)?.n ?? 0;
  if (tasks > 0) lines.push({ text: `${tasks} 件待办还没完成`, view: 'tasks' });
  const topics = db
    .all<{ title: string }>(
      `SELECT title FROM topics WHERE status = 'active' AND forgotten_at IS NULL ORDER BY updated_at DESC LIMIT 4`,
    )
    .map((t) => t.title);
  if (topics.length > 0) {
    lines.push({ text: `正在进行：${topics.slice(0, 3).join('、')}${topics.length > 3 ? ' 等' : ''}`, view: 'topics' });
  }
  return lines;
}

function readLastDate(db: Database): string | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', LAST_DATE_KEY);
  try {
    return row ? String(JSON.parse(row.value_json)) : null;
  } catch {
    return null;
  }
}

function writeLastDate(db: Database, date: string, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    LAST_DATE_KEY,
    JSON.stringify(date),
    now,
  );
}

export type BriefResult = 'popup' | 'inbox' | 'empty' | 'deferred' | 'done' | 'off';

/**
 * 每天第一次可交互时调用（启动、解锁、唤醒，以及每分钟一次的检查）。
 * gateOpen：现在能弹出气泡（不在安静、专注、全屏、隐藏、锁屏，且用户在电脑前）。
 */
export function maybeCreateBrief(
  db: Database,
  now: number,
  timeZone: string,
  options: { mode: BriefMode; gateOpen: boolean },
  newId: () => string,
): BriefResult {
  if (options.mode === 'off') return 'off';
  const date = localDate(now, timeZone);
  return db.transaction(() => {
    if (readLastDate(db) === date) return 'done';
    const base = buildBrief(db, now, timeZone);
    const late = toZoned(now, timeZone).hour >= INBOX_ONLY_AFTER_HOUR;
    const inboxOnly = options.mode === 'inbox' || !options.gateOpen;
    // 今天的论文已经可以送了：简报正好弹出就并进一行，不再另外弹气泡
    const paper = inboxOnly ? null : briefPaperLine(db, now, timeZone);
    const lines = paper ? [...base, paper.line] : base;
    if (lines.length === 0) {
      writeLastDate(db, date, now);
      return 'empty';
    }
    if (options.mode === 'popup' && !options.gateOpen && !late) return 'deferred';
    if (paper) markDigestDelivered(db, paper.date, 'brief', now);
    db.run(
      `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at,
         payload_json, popup_skipped_at)
       VALUES (?, 'brief', ?, 1, 'brief', 'unread', ?, ?, ?, ?)`,
      newId(),
      date,
      now,
      now,
      JSON.stringify({ lines, title: formatInZone(now, timeZone).replace(/\s\d{2}:\d{2}$/, '') }),
      inboxOnly ? now : null,
    );
    writeLastDate(db, date, now);
    return inboxOnly ? 'inbox' : 'popup';
  });
}

interface BriefPayload {
  lines: BriefLine[];
  title: string;
}

function payload(db: Database, date: string): BriefPayload | null {
  const row = db.get<{ payload_json: string | null }>(
    `SELECT payload_json FROM inbox_items WHERE source_type = 'brief' AND source_id = ?`,
    date,
  );
  try {
    return row?.payload_json ? (JSON.parse(row.payload_json) as BriefPayload) : null;
  } catch {
    return null;
  }
}

export function briefLines(db: Database, date: string): BriefLine[] {
  return payload(db, date)?.lines ?? [];
}

export function briefSummaryText(db: Database, date: string): string {
  return `${payload(db, date)?.title ?? date} 的简报`;
}
