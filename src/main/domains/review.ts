// 每周回顾：到了设定的星期和时间，在信箱生成一张本周回顾卡片。本地统计，只进信箱、不弹出。
// 每张覆盖到生成时刻为止的 7 天，相邻两周不重不漏；错过的只补最近一周。
// 内容在生成时写入 payload_json，以后看到的是当时的样子。
// 宠物加一句总结：可选、默认关闭；只把卡片上的本地数据发给模型，不带聊天内容、不提供工具。

import { z } from 'zod';
import type { BriefLine } from '../../shared/contracts/reminders';
import {
  DEFAULT_REVIEW_SETTINGS,
  REVIEW_LIST_MAX,
  REVIEW_SPAN_DAYS,
  REVIEW_SUMMARY_MAX,
  REVIEW_WEEKDAY_TEXT,
  type ReviewSettings,
  type ReviewSummary,
  type WeeklyReviewDto,
} from '../../shared/contracts/review';
import { defineCommand } from '../application/commands';
import { defineQuery } from '../application/queries';
import type { JobHandler } from '../application/scheduler';
import { fromZoned, toZoned } from '../application/time-resolver';
import type { ModelAdapter, ModelEvent } from '../conversation/model-adapter';
import type { Database } from '../storage/database';
import { localDate } from './brief';
import { estimateTokens, recordUsage, usageAllowed } from './usage';

const SETTINGS_KEY = 'review.settings';
/** 最近一次生成的回顾所对应的计划时刻（毫秒）：同一个计划时刻只生成一次 */
const LAST_KEY = 'review.lastSlot';

function readJson<T>(db: Database, key: string): T | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', key);
  try {
    return row ? (JSON.parse(row.value_json) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(db: Database, key: string, value: unknown, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    key,
    JSON.stringify(value),
    now,
  );
}

const SettingsSchema = z.object({
  enabled: z.boolean(),
  weekday: z.number().int().min(1).max(7),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  modelSummary: z.boolean(),
});

export function readReviewSettings(db: Database): ReviewSettings {
  const parsed = SettingsSchema.partial().safeParse(readJson(db, SETTINGS_KEY) ?? {});
  return { ...DEFAULT_REVIEW_SETTINGS, ...(parsed.success ? parsed.data : {}) };
}

// ---------- 时间窗口 ----------

function addDays(d: { year: number; month: number; day: number }, n: number) {
  const x = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return { year: x.getUTCFullYear(), month: x.getUTCMonth() + 1, day: x.getUTCDate() };
}

/** 不晚于 now 的最近一个计划时刻（本地的“周日 20:00”）；在 IANA 时区里计算，跨夏令时也是本地时刻 */
export function latestSlot(settings: ReviewSettings, now: number, timeZone: string): number {
  const z0 = toZoned(now, timeZone);
  let day = { year: z0.year, month: z0.month, day: z0.day };
  // 往回找到设定的星期几（最多 7 天），再看那一天的时刻是否已过
  for (let i = 0; i < 8; i++) {
    const wd = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay() || 7;
    if (wd === settings.weekday) {
      const slot = fromZoned(day.year, day.month, day.day, settings.hour, settings.minute, timeZone);
      if (slot <= now) return slot;
    }
    day = addDays(day, -1);
  }
  // 今天就是设定的那天但时刻未到：取上周的
  const back = addDays({ year: z0.year, month: z0.month, day: z0.day }, -7);
  return fromZoned(back.year, back.month, back.day, settings.hour, settings.minute, timeZone);
}

/** 计划时刻往前 7 个本地日（同一时刻） */
function weekBefore(slot: number, settings: ReviewSettings, timeZone: string): number {
  const z = toZoned(slot, timeZone);
  const d = addDays({ year: z.year, month: z.month, day: z.day }, -REVIEW_SPAN_DAYS);
  return fromZoned(d.year, d.month, d.day, settings.hour, settings.minute, timeZone);
}

/** 下一个计划时刻（给调度器排定时器） */
export function nextSlot(settings: ReviewSettings, now: number, timeZone: string): number {
  const last = latestSlot(settings, now, timeZone);
  const z = toZoned(last, timeZone);
  const d = addDays({ year: z.year, month: z.month, day: z.day }, REVIEW_SPAN_DAYS);
  return fromZoned(d.year, d.month, d.day, settings.hour, settings.minute, timeZone);
}

// ---------- 内容 ----------

function minutesText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

function listText(titles: string[], total: number): string {
  const shown = titles.slice(0, REVIEW_LIST_MAX).map((t) => `“${t}”`).join('、');
  return total > REVIEW_LIST_MAX ? `${shown} 等 ${total} 件` : shown;
}

/** [from, to) 之间的回顾内容；全部为空时返回空数组 */
export function buildReview(db: Database, from: number, to: number): BriefLine[] {
  const lines: BriefLine[] = [];
  const doneTasks = db.all<{ title: string }>(
    `SELECT title FROM tasks WHERE status = 'done' AND deleted_at IS NULL AND completed_at >= ? AND completed_at < ?
     ORDER BY completed_at`,
    from,
    to,
  );
  if (doneTasks.length > 0) {
    lines.push({ text: `完成了 ${doneTasks.length} 件待办：${listText(doneTasks.map((t) => t.title), doneTasks.length)}`, view: 'tasks' });
  }
  // 专注：按结束时间统计已结算的各次（含番茄钟的各轮），计入时长以计划为上限
  const focus = db.get<{ n: number; ms: number | null; rounds: number }>(
    `SELECT COUNT(*) AS n, SUM(counted_ms) AS ms, SUM(CASE WHEN cycle_id IS NOT NULL THEN 1 ELSE 0 END) AS rounds
     FROM focus_sessions WHERE status IN ('completed', 'expired', 'finished') AND ended_at >= ? AND ended_at < ?`,
    from,
    to,
  );
  if (focus && focus.n > 0) {
    const rounds = focus.rounds > 0 ? `（其中番茄钟 ${focus.rounds} 轮）` : '';
    lines.push({ text: `专注了 ${focus.n} 次，共 ${minutesText(focus.ms ?? 0)}${rounds}`, view: 'focus' });
  }
  // 有进展的事项和待办：只显示最新一条进展（事项的进展历史不在）
  const topicProgress = db.all<{ title: string; note: string }>(
    `SELECT title, progress_note AS note FROM topics
     WHERE forgotten_at IS NULL AND progress_updated_at >= ? AND progress_updated_at < ? AND progress_note != ''
     ORDER BY progress_updated_at DESC LIMIT ?`,
    from,
    to,
    REVIEW_LIST_MAX,
  );
  for (const t of topicProgress) lines.push({ text: `“${t.title}”有进展：${t.note.slice(0, 60)}`, view: 'topics' });
  const taskProgress = db.all<{ title: string; note: string }>(
    `SELECT title, progress_note AS note FROM tasks
     WHERE deleted_at IS NULL AND progress_updated_at >= ? AND progress_updated_at < ? AND progress_note != ''
     ORDER BY progress_updated_at DESC LIMIT ?`,
    from,
    to,
    REVIEW_LIST_MAX,
  );
  for (const t of taskProgress) lines.push({ text: `待办“${t.title}”有进展：${t.note.slice(0, 60)}`, view: 'tasks' });
  const doneTopics = db.all<{ title: string }>(
    `SELECT title FROM topics WHERE status = 'done' AND forgotten_at IS NULL AND completed_at >= ? AND completed_at < ?
     ORDER BY completed_at`,
    from,
    to,
  );
  if (doneTopics.length > 0) {
    lines.push({ text: `完成的事项：${listText(doneTopics.map((t) => t.title), doneTopics.length)}`, view: 'topics' });
  }
  return lines;
}

interface ReviewPayload {
  title: string;
  from: number;
  to: number;
  lines: BriefLine[];
  summary: ReviewSummary;
}

/** 每张回顾的标识：计划时刻的本地日期和时刻（同一天改了时间也不会和前一张冲突） */
function slotKey(slot: number, timeZone: string): string {
  const z = toZoned(slot, timeZone);
  return `${localDate(slot, timeZone)} ${String(z.hour).padStart(2, '0')}:${String(z.minute).padStart(2, '0')}`;
}

function titleFor(slot: number, timeZone: string): string {
  const z = toZoned(slot, timeZone);
  return `${z.month}月${z.day}日 这一周的回顾`;
}

export type ReviewResult = 'created' | 'empty' | 'done' | 'off' | 'not_yet';

/**
 * 到了计划时刻就生成（调度器、启动、解锁、唤醒时调用）。错过的只补最近一周：
 * 只看不晚于现在的最近一个计划时刻，它生成过就不再生成。
 */
export function maybeCreateReview(db: Database, now: number, timeZone: string, newId: () => string): ReviewResult {
  const settings = readReviewSettings(db);
  if (!settings.enabled) return 'off';
  return db.transaction(() => {
    const slot = latestSlot(settings, now, timeZone);
    const last = readJson<number>(db, LAST_KEY);
    // 第一次运行（升级或新装）：只记下起点，从下一个计划时刻开始，不一打开就补出上周的
    if (last === null) {
      writeJson(db, LAST_KEY, slot, now);
      return 'not_yet';
    }
    if (last >= slot) return 'done';
    // 覆盖 [上一次的计划时刻, 这一次)；中间错过多周时只覆盖最近 7 天
    const weekStart = weekBefore(slot, settings, timeZone);
    const from = last > weekStart ? last : weekStart;
    const lines = buildReview(db, from, slot);
    writeJson(db, LAST_KEY, slot, now);
    if (lines.length === 0) return 'empty';
    const payload: ReviewPayload = {
      title: titleFor(slot, timeZone),
      from,
      to: slot,
      lines,
      summary: settings.modelSummary ? { status: 'pending', attempts: 0 } : { status: 'off' },
    };
    // 只进信箱、不弹出：popup_skipped_at 在入箱时就写上
    db.run(
      `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at,
         payload_json, popup_skipped_at)
       VALUES (?, 'review', ?, 1, 'weekly_review', 'unread', ?, ?, ?, ?)`,
      newId(),
      slotKey(slot, timeZone),
      slot,
      now,
      JSON.stringify(payload),
      now,
    );
    return 'created';
  });
}

function payloadOf(db: Database, key: string): ReviewPayload | null {
  const row = db.get<{ payload_json: string | null }>(
    `SELECT payload_json FROM inbox_items WHERE source_type = 'review' AND source_id = ?`,
    key,
  );
  try {
    return row?.payload_json ? (JSON.parse(row.payload_json) as ReviewPayload) : null;
  } catch {
    return null;
  }
}

export function reviewDto(db: Database, key: string): WeeklyReviewDto | null {
  const p = payloadOf(db, key);
  return p ? { key, title: p.title, from: p.from, to: p.to, lines: p.lines, summary: p.summary } : null;
}

export function reviewTitle(db: Database, key: string): string {
  return payloadOf(db, key)?.title ?? '本周回顾';
}

function setSummary(db: Database, key: string, summary: ReviewSummary): void {
  const p = payloadOf(db, key);
  if (!p) return;
  db.run(
    `UPDATE inbox_items SET payload_json = ? WHERE source_type = 'review' AND source_id = ?`,
    JSON.stringify({ ...p, summary }),
    key,
  );
}

// ---------- 宠物加一句总结 ----------

const SUMMARY_TIMEOUT_MS = 30_000;
const SUMMARY_MAX_ATTEMPTS = 2;

/** 发给模型的内容：只有卡片上的本地数据 */
export function summaryPrompt(lines: BriefLine[]): string {
  return [
    '下面是用户这一周在本地记录的回顾，每行一项：',
    ...lines.map((l) => `- ${l.text}`),
    '',
    `请用一两句温和、具体的话总结这一周（不超过 ${REVIEW_SUMMARY_MAX / 2} 个字）。`,
    '只根据上面列出的内容说，不要编造没有列出的事情，不要提建议清单，不要用 Markdown。',
  ].join('\n');
}

export interface SummaryDeps {
  db: Database;
  now: () => number;
  timeZone: string;
  newId: () => string;
  /** 当前配置的模型；没配置时为 null */
  createAdapter: () => { adapter: ModelAdapter; label: string } | null;
}

/**
 * 给还在等待总结的回顾生成一句话。不在事务里等网络：读出 → 请求 → 短事务写回。
 * 没配模型、到了每日上限时记为 skipped（卡片照常显示）；失败重试一次后记为 failed。
 */
export async function fillPendingSummaries(deps: SummaryDeps): Promise<number> {
  const rows = deps.db.all<{ source_id: string }>(
    `SELECT source_id FROM inbox_items WHERE source_type = 'review' AND payload_json LIKE '%"status":"pending"%'`,
  );
  let filled = 0;
  for (const { source_id: key } of rows) {
    const p = payloadOf(deps.db, key);
    if (!p || p.summary.status !== 'pending') continue;
    const attempts = p.summary.attempts;
    const built = deps.createAdapter();
    if (!built) {
      setSummary(deps.db, key, { status: 'skipped', reason: '没有配置模型' });
      continue;
    }
    if (!usageAllowed(deps.db, deps.now(), deps.timeZone)) {
      setSummary(deps.db, key, { status: 'skipped', reason: '今天的模型用量到了上限' });
      continue;
    }
    const prompt = summaryPrompt(p.lines);
    const result = await requestSummary(built.adapter, prompt);
    if (result.reached) {
      recordUsage(
        deps.db,
        {
          source: 'review',
          model: built.label,
          promptTokens: result.usage?.prompt ?? estimateTokens(prompt),
          completionTokens: result.usage?.completion ?? estimateTokens(result.text),
          estimated: !result.usage,
        },
        deps.now(),
        deps.timeZone,
        deps.newId,
      );
    }
    const text = result.text.replace(/\s+/g, ' ').trim().slice(0, REVIEW_SUMMARY_MAX);
    if (result.ok && text) {
      setSummary(deps.db, key, { status: 'done', text });
      filled++;
    } else if (attempts + 1 < SUMMARY_MAX_ATTEMPTS) {
      setSummary(deps.db, key, { status: 'pending', attempts: attempts + 1 });
    } else {
      setSummary(deps.db, key, { status: 'failed', reason: '宠物这次没想好怎么说' });
    }
  }
  return filled;
}

async function requestSummary(
  adapter: ModelAdapter,
  prompt: string,
): Promise<{ ok: boolean; text: string; reached: boolean; usage: { prompt: number; completion: number } | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS);
  let text = '';
  let reached = false;
  let usage: { prompt: number; completion: number } | null = null;
  try {
    // 不提供工具：回顾的总结只是一句话，不能触发任何操作
    for await (const event of adapter.stream({ messages: [{ role: 'user', content: prompt }], maxTokens: 160 }, controller.signal) as AsyncIterable<ModelEvent>) {
      if (event.type === 'text_delta') {
        reached = true;
        text += event.text;
      } else if (event.type === 'usage') {
        reached = true;
        usage = { prompt: event.promptTokens, completion: event.completionTokens };
      } else if (event.type === 'end') {
        reached = true;
        return { ok: true, text, reached, usage };
      } else if (event.type === 'error') {
        return { ok: false, text, reached, usage };
      }
    }
    return { ok: false, text, reached, usage };
  } catch {
    return { ok: false, text, reached, usage };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 命令与查询 ----------

export const setReviewSettings = defineCommand({
  name: 'review.setSettings',
  input: SettingsSchema.extend({ timeZone: z.string().min(1).max(64) }),
  invalidates: ['settings'],
  execute({ db, now }, input): ReviewSettings {
    const before = readReviewSettings(db);
    const { timeZone, ...settings } = input;
    writeJson(db, SETTINGS_KEY, settings, now);
    // 重新开启，或者改了星期和时间：新的计划从现在起算，不因为改设置而立刻补出一张
    const changed = !before.enabled || before.weekday !== settings.weekday || before.hour !== settings.hour || before.minute !== settings.minute;
    // 只往后移：已经覆盖过的时间不会再算进下一张
    if (settings.enabled && changed) {
      const last = readJson<number>(db, LAST_KEY);
      writeJson(db, LAST_KEY, Math.max(last ?? 0, latestSlot(settings, now, timeZone)), now);
    }
    return readReviewSettings(db);
  },
});

export const reviewCommands = [setReviewSettings];

export const reviewQueries = [
  defineQuery({
    name: 'review.settings',
    input: z.object({ timeZone: z.string().min(1).max(64) }),
    run: ({ db, now }, input): ReviewSettings & { nextAt: number | null; weekdayText: string } => {
      const s = readReviewSettings(db);
      return { ...s, nextAt: s.enabled ? nextSlot(s, now, input.timeZone) : null, weekdayText: REVIEW_WEEKDAY_TEXT[s.weekday] ?? '' };
    },
  }),
];

/** 调度器扩展点：到了计划时刻生成回顾 */
export function reviewJob(newId: () => string, timeZone: string, now: () => number): JobHandler {
  return {
    kind: 'review',
    nextDue: (db) => {
      const s = readReviewSettings(db);
      return s.enabled ? nextSlot(s, now(), timeZone) : null;
    },
    run: (db, at) => (maybeCreateReview(db, at, timeZone, newId) === 'created' ? 1 : 0),
  };
}
