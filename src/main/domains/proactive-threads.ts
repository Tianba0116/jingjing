// 她惦记的事：从你自己的记录里整理出来的几件事，以及每件事现在该不该说、该说哪一拍。
// 来源只有你写下的记录：倒数日、带日期或期限的记忆、你允许她问的事项，以及和这些事有关的收藏、读过的文章。
// 全部在本地算，不用模型；“为什么”的文字也在这里生成，列出关联的记录。

import { daysBetween } from '../../shared/contracts/countdowns';
import {
  BEAT_LABELS,
  type CompanionTarget,
  type ProactiveBeat,
  type ProactiveFeedback,
  type ProactiveKind,
  type ProactiveSettings,
  type ProactiveThreadDto,
} from '../../shared/contracts/proactive';
import { shortTitle } from '../../shared/desk-tags';
import { toZoned } from '../application/time-resolver';
import type { Database } from '../storage/database';
import { localDate } from './brief';
import { normalizeForSearch } from './text-search';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** 收藏满 1 天、读完 2～60 天的才分享；同一条 30 天内不重复 */
export const FAVORITE_MIN_AGE_MS = DAY;
export const READING_MIN_AGE_MS = 2 * DAY;
export const READING_MAX_AGE_MS = 60 * DAY;
export const SHARE_REPEAT_MS = 30 * DAY;
/** 事项 2 天没有新进展问一次，3 天内不再问；完成后 3 天内道一次喜 */
export const TOPIC_QUIET_MS = 2 * DAY;
export const TOPIC_REPEAT_MS = 3 * DAY;
export const CONGRATS_WINDOW_MS = 3 * DAY;
/** 有日期的事：过了之后的 1～2 天里问问怎么样 */
export const AFTER_DAYS = 2;
/** 有期限的近况：记下满 1 天后、到期前 2 小时之前问一次 */
export const MIDWAY_MIN_AGE_MS = DAY;
export const MIDWAY_END_MARGIN_MS = 2 * HOUR;
/** 设成“少一点”的一类每 7 天最多 1 次 */
export const LESS_INTERVAL_MS = 7 * DAY;
export const MAX_CANDIDATES = 3;
/** 接着她的问话回答：只认 12 小时内、紧接着的那一次 */
export const CHECKIN_REPLY_MS = 12 * HOUR;

/** 同时有几件可以说时先说哪一拍：当天的最要紧，分享最不要紧 */
const BEAT_ORDER: ProactiveBeat[] = ['dayof', 'before', 'after', 'congrats', 'midway', 'checkin', 'share'];

export interface ProactiveCandidate {
  /** 给模型看的编号，例如 c1 */
  key: string;
  kind: ProactiveKind;
  beat: ProactiveBeat;
  target: CompanionTarget;
  /** 本地记录里的标题（记忆是那句话） */
  title: string;
  /** 为什么出现：由本地记录生成 */
  reason: string;
  /** 给模型的补充：日子、事项的最新进展、收藏的备注 */
  detail: string;
  /** 关联的事项：接着她的问话回答时，回答记为这个事项的进展 */
  topicId: string | null;
}

interface Due {
  beat: ProactiveBeat;
  reason: string;
  detail: string;
}

interface Thread {
  kind: ProactiveKind;
  target: CompanionTarget;
  title: string;
  source: string;
  /** 用来找有关的收藏的文字 */
  text: string;
  topicId: string | null;
  due: Due | null;
  next: string | null;
  /** 页面上的顺序：现在该说的在前，其余按下次的日期 */
  order: string;
  muted: boolean;
}

// ---------- 小工具 ----------

function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function dateText(key: string): string {
  const [, m, d] = key.split('-').map(Number) as [number, number, number];
  return `${m} 月 ${d} 日`;
}

function msDateText(ms: number, timeZone: string): string {
  const z = toZoned(ms, timeZone);
  return `${z.month} 月 ${z.day} 日`;
}

/** 太常见、连不出关系的两字组 */
const STOP_GRAMS = new Set(
  '一个 我们 你们 他们 这个 那个 什么 今天 明天 昨天 时候 自己 没有 可以 准备 一下 还是 就是 有点 这周 下周 最近 开始 已经 知道 觉得 需要 记得 记住 进展 事情 一点 一些 不是 东西 问题 这样 怎么 因为 所以 但是 如果 然后 还有 时间 每天 一直 现在 出来 起来'.split(
    ' ',
  ),
);
const LATIN_STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'you', 'your', 'how', 'what']);
const HAN = /\p{Script=Han}/u;

/** 用来判断两段文字有没有关系：相邻两个汉字（去掉常见的）和 3 个字母以上的英文词 */
export function linkGrams(text: string): Set<string> {
  const norm = normalizeForSearch(text);
  const grams = new Set<string>();
  const chars = Array.from(norm);
  for (let i = 0; i + 1 < chars.length; i++) {
    const a = chars[i] as string;
    const b = chars[i + 1] as string;
    if (HAN.test(a) && HAN.test(b) && !STOP_GRAMS.has(a + b)) grams.add(a + b);
  }
  for (const word of norm.match(/[a-z][a-z0-9]{2,}/g) ?? []) if (!LATIN_STOP.has(word)) grams.add(word);
  return grams;
}

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const g of a) if (b.has(g)) n++;
  return n;
}

/** 这一拍有没有真的用掉过（她决定不说的不算） */
function beatUsedAt(db: Database, target: CompanionTarget, beat: ProactiveBeat): number | null {
  return (
    db.get<{ at: number | null }>(
      `SELECT MAX(created_at) AS at FROM proactive_deliveries
       WHERE state != 'skipped' AND target_type = ? AND target_id = ? AND beat = ?`,
      target.type,
      target.id,
      beat,
    )?.at ?? null
  );
}

function mutedKeys(db: Database): Set<string> {
  return new Set(db.all<{ k: string }>(`SELECT target_type || ':' || target_id AS k FROM proactive_mutes`).map((r) => r.k));
}

const keyOf = (t: CompanionTarget): string => `${t.type}:${t.id}`;

// ---------- 有日期的事：前一天、当天、之后 ----------

const DATED_BEATS: Array<{ beat: ProactiveBeat; from: number; to: number }> = [
  { beat: 'before', from: -1, to: -1 },
  { beat: 'dayof', from: 0, to: 0 },
  { beat: 'after', from: 1, to: AFTER_DAYS },
];

const NOW_ORDER = '0000-00-00';
const LAST_ORDER = '9999-99-99';

function datedState(
  db: Database,
  target: CompanionTarget,
  eventDate: string,
  today: string,
): { due: ProactiveBeat | null; next: string | null; order: string } {
  let due: ProactiveBeat | null = null;
  for (const { beat, from, to } of DATED_BEATS) {
    if (beatUsedAt(db, target, beat) !== null) continue;
    const start = addDays(eventDate, from);
    const end = addDays(eventDate, to);
    if (today > end) continue;
    if (today >= start) {
      due ??= beat;
      continue;
    }
    return due
      ? { due, next: '今天，在你忙完一段的时候', order: NOW_ORDER }
      : { due, next: `${dateText(start)}：${BEAT_LABELS[beat]}`, order: start };
  }
  return due ? { due, next: '今天，在你忙完一段的时候', order: NOW_ORDER } : { due, next: null, order: LAST_ORDER };
}

function datedSuffix(beat: ProactiveBeat, eventDate: string, today: string): string {
  if (beat === 'before') return '，明天就到了';
  if (beat === 'dayof') return '，就是今天';
  return `，已经过去 ${daysBetween(eventDate, today)} 天了`;
}

function datedDetail(eventDate: string, today: string): string {
  const days = daysBetween(today, eventDate);
  const when = days === 0 ? '今天' : days === 1 ? '明天' : days > 0 ? `还有 ${days} 天` : `${-days} 天前`;
  return `日子：${dateText(eventDate)}（${when}）`;
}

// ---------- 整理出她惦记的事 ----------

interface TopicRow {
  id: string;
  title: string;
  status: 'active' | 'done' | 'archived';
  progress_note: string;
  progress_updated_at: number | null;
  completed_at: number | null;
  checkin_allowed: number;
  created_at: number;
}

/** 和一段文字最有关系的进行中的事项 */
function linkedTopic(topics: TopicRow[], text: string): TopicRow | null {
  const grams = linkGrams(text);
  let best: { row: TopicRow; n: number } | null = null;
  for (const row of topics) {
    if (row.status !== 'active') continue;
    const n = overlap(grams, linkGrams(row.title));
    if (n > 0 && (!best || n > best.n)) best = { row, n };
  }
  return best?.row ?? null;
}

function topicNote(topic: TopicRow | null): string {
  return topic ? `；和事项“${shortTitle(topic.title, 12)}”有关` : '';
}

function collectThreads(db: Database, now: number, timeZone: string): Thread[] {
  const today = localDate(now, timeZone);
  const muted = mutedKeys(db);
  const threads: Thread[] = [];
  const topics = db.all<TopicRow>(
    `SELECT id, title, status, progress_note, progress_updated_at, completed_at, checkin_allowed, created_at FROM topics
     WHERE forgotten_at IS NULL AND status != 'archived'`,
  );

  const countdowns = db.all<{ id: string; title: string; target_date: string }>(
    `SELECT id, title, target_date FROM countdowns WHERE deleted_at IS NULL AND target_date >= ? ORDER BY target_date`,
    addDays(today, -AFTER_DAYS),
  );
  for (const c of countdowns) {
    const target: CompanionTarget = { type: 'countdown', id: c.id };
    const topic = linkedTopic(topics, c.title);
    const state = datedState(db, target, c.target_date, today);
    const base = `你的倒数日“${shortTitle(c.title, 16)}”是 ${dateText(c.target_date)}`;
    threads.push({
      kind: 'event',
      target,
      title: c.title,
      source: `倒数日 · ${dateText(c.target_date)}`,
      text: c.title,
      topicId: topic?.id ?? null,
      due: state.due
        ? { beat: state.due, reason: base + datedSuffix(state.due, c.target_date, today) + topicNote(topic), detail: datedDetail(c.target_date, today) }
        : null,
      next: state.next,
      order: state.order,
      muted: muted.has(keyOf(target)),
    });
  }

  const memories = db.all<{ id: string; content: string; event_date: string | null; expires_at: number | null; created_at: number }>(
    `SELECT id, content, event_date, expires_at, created_at FROM memories
     WHERE forgotten_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       AND ((event_date IS NOT NULL AND event_date >= ?) OR (event_date IS NULL AND expires_at IS NOT NULL))
     ORDER BY created_at`,
    now,
    addDays(today, -AFTER_DAYS),
  );
  for (const m of memories) {
    const target: CompanionTarget = { type: 'memory', id: m.id };
    const topic = linkedTopic(topics, m.content);
    const said = `你 ${msDateText(m.created_at, timeZone)}让她记住“${shortTitle(m.content, 20)}”`;
    if (m.event_date) {
      // 同一天、说的是同一件事的倒数日已经在了：不重复惦记
      const grams = linkGrams(m.content);
      if (countdowns.some((c) => c.target_date === m.event_date && overlap(grams, linkGrams(c.title)) > 0)) continue;
      const state = datedState(db, target, m.event_date, today);
      threads.push({
        kind: 'event',
        target,
        title: m.content,
        source: `你让她记住的 · ${dateText(m.event_date)}`,
        text: m.content,
        topicId: topic?.id ?? null,
        due: state.due
          ? {
              beat: state.due,
              reason: `${said}，日子是 ${dateText(m.event_date)}${datedSuffix(state.due, m.event_date, today)}${topicNote(topic)}`,
              detail: datedDetail(m.event_date, today),
            }
          : null,
        next: state.next,
        order: state.order,
        muted: muted.has(keyOf(target)),
      });
      continue;
    }
    // 有期限的近况（“这周都在出差”）：中途问一次
    const expiresAt = m.expires_at as number;
    const from = m.created_at + MIDWAY_MIN_AGE_MS;
    const until = expiresAt - MIDWAY_END_MARGIN_MS;
    if (from >= until) continue;
    const used = beatUsedAt(db, target, 'midway') !== null;
    const due = !used && now >= from && now < until;
    threads.push({
      kind: 'event',
      target,
      title: m.content,
      source: `你让她记住的 · 到 ${msDateText(expiresAt - 1, timeZone)}`,
      text: m.content,
      topicId: topic?.id ?? null,
      due: due
        ? { beat: 'midway', reason: `${said}，到 ${msDateText(expiresAt - 1, timeZone)}为止${topicNote(topic)}`, detail: '' }
        : null,
      next: used ? null : due ? '今天，在你忙完一段的时候' : `${msDateText(from, timeZone)}以后：${BEAT_LABELS.midway}`,
      order: used ? LAST_ORDER : due ? NOW_ORDER : localDate(from, timeZone),
      muted: muted.has(keyOf(target)),
    });
  }

  for (const t of topics) {
    if (t.checkin_allowed !== 1) continue;
    const target: CompanionTarget = { type: 'topic', id: t.id };
    const base = { kind: 'topic_checkin' as const, target, title: t.title, text: t.title, topicId: t.id, muted: muted.has(keyOf(target)) };
    if (t.status === 'done') {
      if (t.completed_at === null || now - t.completed_at > CONGRATS_WINDOW_MS) continue;
      const used = beatUsedAt(db, target, 'congrats') !== null;
      threads.push({
        ...base,
        source: `事项 · ${msDateText(t.completed_at, timeZone)}完成`,
        due: used ? null : { beat: 'congrats', reason: `你允许她问问这件事；${msDateText(t.completed_at, timeZone)}标成了完成`, detail: t.progress_note ? `最后的进展：${t.progress_note.slice(0, 80)}` : '' },
        next: used ? null : '今天，在你忙完一段的时候',
        order: used ? LAST_ORDER : NOW_ORDER,
      });
      continue;
    }
    const since = t.progress_updated_at ?? t.created_at;
    const asked = beatUsedAt(db, target, 'checkin');
    const earliest = Math.max(since + TOPIC_QUIET_MS, asked === null ? 0 : asked + TOPIC_REPEAT_MS);
    const days = Math.floor((now - since) / DAY);
    threads.push({
      ...base,
      source: '事项 · 你允许她问问进展',
      due:
        now >= earliest
          ? {
              beat: 'checkin',
              reason: `你允许她问问这件事；${t.progress_updated_at ? `上次进展是 ${msDateText(since, timeZone)}` : '还没有记过进展'}，已经 ${days} 天了`,
              detail: t.progress_note ? `上次的进展：${t.progress_note.slice(0, 80)}` : '',
            }
          : null,
      next: now >= earliest ? '今天，在你忙完一段的时候' : `${msDateText(earliest, timeZone)}以后：${BEAT_LABELS.checkin}（期间记了进展就再往后推）`,
      order: now >= earliest ? NOW_ORDER : localDate(earliest, timeZone),
    });
  }
  return threads;
}

/** 和某件惦记的事有关的收藏、读过的文章 */
function shareCandidates(db: Database, threads: Thread[], now: number, timeZone: string): Array<Omit<ProactiveCandidate, 'key'> & { at: number }> {
  const muted = mutedKeys(db);
  const anchors = threads.filter((t) => !t.muted).map((t) => ({ thread: t, grams: linkGrams(t.text) }));
  if (anchors.length === 0) return [];
  const favorites = db
    .all<{ id: string; ref_label: string; note: string; created_at: number }>(
      `SELECT id, ref_label, note, created_at FROM favorites WHERE deleted_at IS NULL AND created_at <= ? ORDER BY created_at DESC LIMIT 50`,
      now - FAVORITE_MIN_AGE_MS,
    )
    .map((f) => ({
      target: { type: 'favorite' as const, id: f.id },
      title: f.ref_label,
      text: `${f.ref_label} ${f.note}`,
      said: `你 ${msDateText(f.created_at, timeZone)}收藏了这条`,
      detail: f.note ? `你的备注：${f.note.slice(0, 80)}` : '',
      at: f.created_at,
    }));
  const readings = db
    .all<{ id: string; title: string; read_at: number }>(
      `SELECT id, title, read_at FROM content_items WHERE deleted_at IS NULL AND read_at IS NOT NULL AND read_at <= ? AND read_at >= ?
       ORDER BY read_at DESC LIMIT 50`,
      now - READING_MIN_AGE_MS,
      now - READING_MAX_AGE_MS,
    )
    .map((r) => ({
      target: { type: 'reading' as const, id: r.id },
      title: r.title,
      text: r.title,
      said: `你 ${msDateText(r.read_at, timeZone)}读完了这篇`,
      detail: '',
      at: r.read_at,
    }));
  const out: Array<Omit<ProactiveCandidate, 'key'> & { at: number }> = [];
  for (const item of [...favorites, ...readings]) {
    if (muted.has(keyOf(item.target))) continue;
    const used = beatUsedAt(db, item.target, 'share');
    if (used !== null && now - used < SHARE_REPEAT_MS) continue;
    const grams = linkGrams(item.text);
    let best: { thread: Thread; n: number } | null = null;
    for (const a of anchors) {
      const n = overlap(grams, a.grams);
      if (n > 0 && (!best || n > best.n)) best = { thread: a.thread, n };
    }
    if (!best) continue;
    const about = shortTitle(best.thread.title, 12);
    out.push({
      kind: 'interest_share',
      beat: 'share',
      target: item.target,
      title: item.title,
      reason: `${item.said}；和“${about}”有关`,
      detail: [item.detail, `有关的事：${best.thread.title.slice(0, 40)}`].filter(Boolean).join('；'),
      topicId: best.thread.topicId,
      at: item.at,
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** 某一类最近一次真的被用掉 */
function kindUsedAt(db: Database, kind: ProactiveKind): number | null {
  return db.get<{ at: number | null }>(`SELECT MAX(created_at) AS at FROM proactive_deliveries WHERE state != 'skipped' AND kind = ?`, kind)?.at ?? null;
}

function kindAllowed(db: Database, settings: ProactiveSettings, kind: ProactiveKind, now: number): boolean {
  const setting = settings.kinds[kind];
  if (setting === 'off') return false;
  if (setting === 'normal') return true;
  const last = kindUsedAt(db, kind);
  return last === null || now - last >= LESS_INTERVAL_MS;
}

/** 现在可以说的几件，最多 3 个，最要紧的在前 */
export function proactiveCandidates(db: Database, settings: ProactiveSettings, now: number, timeZone: string): ProactiveCandidate[] {
  const threads = collectThreads(db, now, timeZone);
  const due: Array<Omit<ProactiveCandidate, 'key'>> = threads
    .filter((t) => t.due && !t.muted && kindAllowed(db, settings, t.kind, now))
    .map((t) => {
      const d = t.due as Due;
      return { kind: t.kind, beat: d.beat, target: t.target, title: t.title, reason: d.reason, detail: d.detail, topicId: t.topicId };
    });
  if (kindAllowed(db, settings, 'interest_share', now)) due.push(...shareCandidates(db, threads, now, timeZone));
  // 稳定排序：同一拍里保持原来的顺序（倒数日按日期，事项按多久没进展）
  const ranked = due.map((c, i) => ({ c, i })).sort((a, b) => BEAT_ORDER.indexOf(a.c.beat) - BEAT_ORDER.indexOf(b.c.beat) || a.i - b.i);
  return ranked.slice(0, MAX_CANDIDATES).map(({ c }, i) => ({
    key: `c${i + 1}`,
    kind: c.kind,
    beat: c.beat,
    target: c.target,
    title: c.title,
    reason: c.reason,
    detail: c.detail,
    topicId: c.topicId,
  }));
}

// ---------- 页面 ----------

interface LastRow {
  text: string;
  at: number;
  feedback: ProactiveFeedback | null;
  message_id: string | null;
  message_at: number | null;
}

function lastSaid(db: Database, target: CompanionTarget): ProactiveThreadDto['last'] {
  const row = db.get<LastRow>(
    `SELECT d.text, COALESCE(d.shown_at, d.created_at) AS at, d.feedback, d.message_id, m.created_at AS message_at
     FROM proactive_deliveries d LEFT JOIN messages m ON m.id = d.message_id
     WHERE d.target_type = ? AND d.target_id = ? AND d.state IN ('shown', 'unknown') AND d.text IS NOT NULL
     ORDER BY d.created_at DESC LIMIT 1`,
    target.type,
    target.id,
  );
  if (!row) return null;
  const replied =
    row.message_at !== null &&
    db.get(`SELECT 1 FROM messages WHERE role = 'user' AND created_at >= ? LIMIT 1`, row.message_at) !== undefined;
  return { text: row.text, at: row.at, feedback: row.feedback, replied };
}

function mutedTitle(db: Database, target: CompanionTarget): string | null {
  const sql: Record<CompanionTarget['type'], string> = {
    countdown: 'SELECT title AS t FROM countdowns WHERE id = ? AND deleted_at IS NULL',
    memory: 'SELECT content AS t FROM memories WHERE id = ? AND forgotten_at IS NULL',
    topic: 'SELECT title AS t FROM topics WHERE id = ? AND forgotten_at IS NULL',
    favorite: 'SELECT ref_label AS t FROM favorites WHERE id = ? AND deleted_at IS NULL',
    reading: 'SELECT title AS t FROM content_items WHERE id = ? AND deleted_at IS NULL',
  };
  return db.get<{ t: string }>(sql[target.type], target.id)?.t ?? null;
}

const SOURCE_OF_MUTED: Record<CompanionTarget['type'], string> = {
  countdown: '倒数日',
  memory: '你让她记住的',
  topic: '事项',
  favorite: '收藏',
  reading: '读过的文章',
};

const KIND_OF_TARGET: Record<CompanionTarget['type'], ProactiveKind> = {
  countdown: 'event',
  memory: 'event',
  topic: 'topic_checkin',
  favorite: 'interest_share',
  reading: 'interest_share',
};

/** “她惦记的事”：每一件来自哪里、下次大概什么时候、上次说了什么；别再提的也列出来，可以恢复 */
export function proactiveThreads(db: Database, settings: ProactiveSettings, now: number, timeZone: string): ProactiveThreadDto[] {
  const threads = collectThreads(db, now, timeZone).sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  const listed = new Set(threads.map((t) => keyOf(t.target)));
  const result: ProactiveThreadDto[] = threads.map((t) => ({
    target: t.target,
    kind: t.kind,
    title: t.title,
    source: t.source,
    next: t.muted ? null : settings.kinds[t.kind] === 'off' ? '这一类设成了“不要”' : t.next,
    last: lastSaid(db, t.target),
    muted: t.muted,
  }));
  // 别再提的收藏、文章，以及已经不在清单里（例如事项关了开关）但还记着“别再提”的
  for (const row of db.all<{ target_type: CompanionTarget['type']; target_id: string }>(
    'SELECT target_type, target_id FROM proactive_mutes ORDER BY created_at DESC',
  )) {
    const target = { type: row.target_type, id: row.target_id };
    if (listed.has(keyOf(target))) continue;
    const title = mutedTitle(db, target);
    if (title === null) continue;
    result.push({ target, kind: KIND_OF_TARGET[target.type], title, source: SOURCE_OF_MUTED[target.type], next: null, last: lastSaid(db, target), muted: true });
  }
  return result;
}

/** 一件事的标题（别再提的卡片、撤销说明用）；记录已经不在时为 null */
export function targetTitle(db: Database, target: CompanionTarget): string | null {
  return mutedTitle(db, target);
}

/**
 * 正在等你回答的那一问：她的话经“去聊聊”接进了对话，之后你只说了这一句（12 小时内）。
 * 这时回答直接记为关联事项的进展，不用再说“记一下”。
 */
export function pendingCheckin(db: Database, now: number): { topicId: string; title: string; text: string } | null {
  // 最近接进对话的那一次：它没有关联事项，就不算在回答别的事
  const row = db.get<{ topic_id: string | null; text: string | null; message_at: number; title: string | null }>(
    `SELECT d.topic_id, d.text, m.created_at AS message_at, t.title FROM proactive_deliveries d
     JOIN messages m ON m.id = d.message_id
     LEFT JOIN topics t ON t.id = d.topic_id AND t.forgotten_at IS NULL AND t.status = 'active'
     ORDER BY m.created_at DESC LIMIT 1`,
  );
  if (!row || row.topic_id === null || row.title === null || row.text === null) return null;
  if (now - row.message_at > CHECKIN_REPLY_MS) return null;
  const later = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE role = 'user' AND created_at >= ?`, row.message_at)?.n ?? 0;
  // 本轮的这一句已经存进去了：只允许这一句
  if (later > 1) return null;
  return { topicId: row.topic_id, title: row.title, text: row.text };
}
