// 阅读清单：资料、片段、阅读任务、读书卡片的存取。
// 这里只有同步的数据库操作；读取文件、抓网页、请求模型都在 reading/queue.ts 里、在事务之外进行。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import {
  DEFAULT_READING_SETTINGS,
  READ_FAILURE_TEXT,
  type ContentKind,
  type ContentOrigin,
  type ReadFailure,
  type ReadingChunkDto,
  type ReadingItemDto,
  type ReadingSettings,
  type ReadingState,
  type ReadingSummaryDto,
} from '../../shared/contracts/reading';
import { CommandError, defineCommand } from '../application/commands';
import { defineQuery } from '../application/queries';
import type { Database } from '../storage/database';
import { whereOf, type Chunk } from '../reading/chunks';
import { likeConditions, normalizeForSearch, searchTerms } from './text-search';

const SETTINGS_KEY = 'reading.settings';
const DAY = 24 * 60 * 60 * 1000;

export interface ItemRow {
  id: string;
  origin: ContentOrigin;
  kind: ContentKind;
  dedupe_key: string;
  title: string;
  authors: string | null;
  source: string | null;
  published_at: number | null;
  url: string | null;
  file_path: string | null;
  pages: number | null;
  chars: number;
  text: string | null;
  text_expires_at: number | null;
  read_at: number | null;
  deleted_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

export interface JobRow {
  item_id: string;
  state: ReadingState;
  intent: 'read' | 'save';
  depth: 'quick' | 'full';
  failure: ReadFailure | null;
  progress: string | null;
  full_estimate: number | null;
  partials_json: string | null;
  attempts: number;
  queued_at: number;
  updated_at: number;
}

const ITEM_COLUMNS =
  'id, origin, kind, dedupe_key, title, authors, source, published_at, url, file_path, pages, chars, text, text_expires_at, read_at, deleted_at, revision, created_at, updated_at';

export function findItem(db: Database, id: string): ItemRow | undefined {
  return db.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM content_items WHERE id = ?`, id);
}

export function findItemByKey(db: Database, key: string): ItemRow | undefined {
  return db.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM content_items WHERE dedupe_key = ?`, key);
}

export function findJob(db: Database, itemId: string): JobRow | undefined {
  return db.get<JobRow>('SELECT * FROM reading_jobs WHERE item_id = ?', itemId);
}

export function readReadingSettings(db: Database): ReadingSettings {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', SETTINGS_KEY);
  if (!row) return { ...DEFAULT_READING_SETTINGS };
  try {
    return { ...DEFAULT_READING_SETTINGS, ...(JSON.parse(row.value_json) as Partial<ReadingSettings>) };
  } catch {
    return { ...DEFAULT_READING_SETTINGS };
  }
}

function writeSettings(db: Database, settings: ReadingSettings, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    SETTINGS_KEY,
    JSON.stringify(settings),
    now,
  );
}

// ---------- 新建、写入读取结果 ----------

export interface NewItem {
  origin: ContentOrigin;
  dedupeKey: string;
  title: string;
  url: string | null;
  filePath: string | null;
  /** 文字：喂进来时就有正文 */
  text: string | null;
  intent: 'read' | 'save';
}

/** 喂进来一份：同一份已经有了就返回原来那条；删除过的重新启用 */
export function addItem(db: Database, item: NewItem, now: number, newId: () => string): { id: string; existed: boolean; previousState: ReadingState | null } {
  const existing = findItemByKey(db, item.dedupeKey);
  if (existing && existing.deleted_at === null) {
    return { id: existing.id, existed: true, previousState: findJob(db, existing.id)?.state ?? null };
  }
  if (existing) {
    // 删除过的：清掉旧内容，当作新的一份重新读
    db.run('DELETE FROM content_chunks WHERE item_id = ?', existing.id);
    db.run('DELETE FROM content_summaries WHERE item_id = ?', existing.id);
    db.run(
      `UPDATE content_items SET deleted_at = NULL, title = ?, url = ?, file_path = ?, text = ?, chars = ?, read_at = NULL,
         revision = revision + 1, created_at = ?, updated_at = ? WHERE id = ?`,
      item.title,
      item.url,
      item.filePath,
      item.text,
      item.text?.length ?? 0,
      now,
      now,
      existing.id,
    );
    queueJob(db, existing.id, item.intent, 'quick', now);
    return { id: existing.id, existed: false, previousState: null };
  }
  const id = newId();
  db.run(
    `INSERT INTO content_items (id, origin, kind, dedupe_key, title, url, file_path, chars, text, search_text, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    id,
    item.origin,
    item.origin === 'text' ? 'text' : 'article',
    item.dedupeKey,
    item.title,
    item.url,
    item.filePath,
    item.text?.length ?? 0,
    item.text,
    normalizeForSearch(item.title),
    now,
    now,
  );
  queueJob(db, id, item.intent, 'quick', now);
  return { id, existed: false, previousState: null };
}

export function queueJob(db: Database, itemId: string, intent: 'read' | 'save', depth: 'quick' | 'full', now: number): void {
  db.run(
    `INSERT INTO reading_jobs (item_id, state, intent, depth, attempts, queued_at, updated_at) VALUES (?, 'queued', ?, ?, 0, ?, ?)
     ON CONFLICT (item_id) DO UPDATE SET state = 'queued', intent = excluded.intent, depth = excluded.depth, failure = NULL,
       progress = NULL, partials_json = NULL, attempts = 0, queued_at = excluded.queued_at, updated_at = excluded.updated_at`,
    itemId,
    intent,
    depth,
    now,
    now,
  );
}

export function setJob(db: Database, itemId: string, patch: Partial<Pick<JobRow, 'state' | 'failure' | 'progress' | 'full_estimate' | 'partials_json' | 'attempts' | 'depth' | 'intent'>>, now: number): void {
  const keys = Object.keys(patch) as Array<keyof typeof patch>;
  if (keys.length === 0) return;
  db.run(
    `UPDATE reading_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE item_id = ?`,
    ...keys.map((k) => patch[k] ?? null),
    now,
    itemId,
  );
}

export interface ReadOutput {
  kind: ContentKind;
  title: string;
  authors: string | null;
  source: string | null;
  publishedAt: number | null;
  url: string | null;
  pages: number | null;
  text: string;
  abstract: string | null;
  chunks: Chunk[];
}

/** 写入读取结果：元数据、正文、片段（一个短事务） */
export function saveReadOutput(db: Database, itemId: string, out: ReadOutput, now: number): void {
  const settings = readReadingSettings(db);
  const item = findItem(db, itemId);
  if (!item) return;
  // 网页正文按保留期清理；本地文件和文字跟着记录保留
  const expires = item.origin === 'link' && settings.webTextDays !== null ? now + settings.webTextDays * DAY : null;
  db.transaction(() => {
    db.run('DELETE FROM content_chunks WHERE item_id = ?', itemId);
    for (const c of out.chunks) {
      db.run(
        'INSERT INTO content_chunks (item_id, ord, page, para, heading, text, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
        itemId,
        c.ord,
        c.page,
        c.para,
        c.heading,
        c.text,
        c.searchText,
      );
    }
    const search = normalizeForSearch([out.title, out.authors ?? '', out.source ?? '', out.abstract ?? ''].join(' '));
    db.run(
      `UPDATE content_items SET kind = ?, title = ?, authors = ?, source = ?, published_at = ?, url = COALESCE(?, url), pages = ?, chars = ?,
         text = ?, text_expires_at = ?, search_text = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      out.kind,
      out.title.slice(0, 300),
      out.authors?.slice(0, 500) ?? null,
      out.source?.slice(0, 200) ?? null,
      out.publishedAt,
      out.url,
      out.pages,
      out.text.length,
      out.text,
      expires,
      search,
      now,
      itemId,
    );
  });
}

export function loadChunks(db: Database, itemId: string): Chunk[] {
  return db
    .all<{ ord: number; page: number | null; para: number | null; heading: string | null; text: string; search_text: string }>(
      'SELECT ord, page, para, heading, text, search_text FROM content_chunks WHERE item_id = ? ORDER BY ord',
      itemId,
    )
    .map((r) => ({ ord: r.ord, page: r.page, para: r.para, heading: r.heading, text: r.text, searchText: r.search_text }));
}

export function saveSummary(db: Database, itemId: string, summary: Omit<ReadingSummaryDto, 'createdAt'>, promptVersion: number, now: number, newId: () => string): void {
  db.transaction(() => {
    db.run(
      `INSERT INTO content_summaries (id, item_id, depth, prompt_version, output_json, truncated_at, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      itemId,
      summary.depth,
      promptVersion,
      JSON.stringify({ oneLine: summary.oneLine, points: summary.points, keywords: summary.keywords }),
      summary.truncatedAt,
      summary.model,
      now,
    );
    const item = findItem(db, itemId);
    if (item) {
      const text = [item.title, item.authors ?? '', item.source ?? '', summary.oneLine, ...summary.points.map((p) => p.text), ...summary.keywords].join(' ');
      db.run('UPDATE content_items SET search_text = ?, revision = revision + 1, updated_at = ? WHERE id = ?', normalizeForSearch(text), now, itemId);
    }
    setJob(db, itemId, { state: 'done', failure: null, progress: null, partials_json: null }, now);
  });
}

export function latestSummary(db: Database, itemId: string): ReadingSummaryDto | null {
  const row = db.get<{ depth: 'quick' | 'full'; output_json: string; truncated_at: number | null; model: string | null; created_at: number }>(
    'SELECT depth, output_json, truncated_at, model, created_at FROM content_summaries WHERE item_id = ? ORDER BY created_at DESC LIMIT 1',
    itemId,
  );
  if (!row) return null;
  try {
    const out = JSON.parse(row.output_json) as Pick<ReadingSummaryDto, 'oneLine' | 'points' | 'keywords'>;
    return { depth: row.depth, oneLine: out.oneLine, points: out.points, keywords: out.keywords ?? [], truncatedAt: row.truncated_at, model: row.model, createdAt: row.created_at };
  } catch {
    return null;
  }
}

// ---------- 查询 ----------

export function toItemDto(db: Database, row: ItemRow, fileExists: (path: string) => boolean = () => true): ReadingItemDto {
  const job = findJob(db, row.id);
  const failure = job?.failure ?? null;
  return {
    id: row.id,
    origin: row.origin,
    kind: row.kind,
    title: row.title,
    authors: row.authors,
    source: row.source,
    publishedAt: row.published_at,
    url: row.url,
    filePath: row.file_path,
    fileExists: row.file_path ? fileExists(row.file_path) : null,
    pages: row.pages,
    chars: row.chars,
    hasText: !!db.get('SELECT 1 FROM content_chunks WHERE item_id = ? LIMIT 1', row.id),
    state: job?.state ?? 'saved',
    failure,
    failureText: failure ? READ_FAILURE_TEXT[failure] : null,
    progress: job?.progress ?? null,
    summary: latestSummary(db, row.id),
    fullEstimate: job?.full_estimate ?? null,
    readAt: row.read_at,
    addedAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function readingItemDto(db: Database, id: string, fileExists?: (path: string) => boolean): ReadingItemDto | null {
  const row = findItem(db, id);
  return row && row.deleted_at === null ? toItemDto(db, row, fileExists) : null;
}

export function listItems(db: Database, query: string, fileExists?: (path: string) => boolean): ReadingItemDto[] {
  const terms = searchTerms(query);
  if (terms.length === 0) {
    return db
      .all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM content_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 300`)
      .map((r) => toItemDto(db, r, fileExists));
  }
  // 标题、作者、要点里有，或者正文片段里有
  const meta = likeConditions('i.search_text', terms);
  const chunk = likeConditions('c.search_text', terms);
  return db
    .all<ItemRow>(
      `SELECT ${ITEM_COLUMNS.split(', ').map((c) => `i.${c}`).join(', ')} FROM content_items i
       WHERE i.deleted_at IS NULL AND ((${meta.sql}) OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.item_id = i.id AND ${chunk.sql}))
       ORDER BY i.created_at DESC LIMIT 100`,
      ...meta.params,
      ...chunk.params,
    )
    .map((r) => toItemDto(db, r, fileExists));
}

/** 追问时找最相关的几段：按查询里的字词命中数排序，中文按两字一组切 */
export function relevantChunks(db: Database, itemId: string, question: string, limit = 6): Chunk[] {
  const chunks = loadChunks(db, itemId);
  const q = normalizeForSearch(question);
  const terms = new Set<string>();
  for (const word of q.split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    if (/^[\p{Script=Han}]+$/u.test(word)) {
      if (word.length === 1) terms.add(word);
      for (let i = 0; i + 1 < word.length; i++) terms.add(word.slice(i, i + 2));
    } else if (word.length >= 3) {
      terms.add(word);
    }
  }
  if (terms.size === 0) return chunks.slice(0, limit);
  const scored = chunks.map((c) => {
    let score = 0;
    for (const t of terms) if (c.searchText.includes(t)) score += t.length >= 4 ? 2 : 1;
    return { c, score };
  });
  const top = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.c.ord - b.c.ord).slice(0, limit);
  return (top.length > 0 ? top.map((s) => s.c) : chunks.slice(0, Math.min(limit, 3))).sort((a, b) => a.ord - b.ord);
}

export function chunkDtos(db: Database, itemId: string, ords: number[]): ReadingChunkDto[] {
  const wanted = new Set(ords);
  return loadChunks(db, itemId)
    .filter((c) => wanted.has(c.ord))
    .map((c) => ({ ord: c.ord, where: whereOf(c), text: c.text }));
}

/**
 * 正文到期：正文和片段一起清掉（片段拼起来就是全文），卡片、标题、链接保留。
 * 正在读的不清（读完后再清）。之后要追问或重读，会重新打开原文。
 */
export function purgeExpiredText(db: Database, now: number): number {
  const expired = db.all<{ id: string }>(
    `SELECT i.id FROM content_items i LEFT JOIN reading_jobs j ON j.item_id = i.id
     WHERE i.text_expires_at IS NOT NULL AND i.text_expires_at <= ?
       AND (i.text IS NOT NULL OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.item_id = i.id))
       AND (j.state IS NULL OR j.state NOT IN ('queued', 'reading', 'summarizing'))`,
    now,
  );
  for (const { id } of expired) {
    db.run('DELETE FROM content_chunks WHERE item_id = ?', id);
    db.run('UPDATE content_items SET text = NULL WHERE id = ?', id);
  }
  return expired.length;
}

// ---------- 命令 ----------

const Id = z.string().min(1).max(100);

function mustItem(db: Database, id: string): ItemRow {
  const row = findItem(db, id);
  if (!row || row.deleted_at !== null) throw new CommandError(CommandErrorCodes.notFound);
  return row;
}

export const markItemRead = defineCommand({
  name: 'reading.markRead',
  input: z.object({ id: Id, read: z.boolean() }),
  invalidates: ['reading'],
  execute({ db, now }, input): { id: string } {
    mustItem(db, input.id);
    db.run('UPDATE content_items SET read_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?', input.read ? now : null, now, input.id);
    return { id: input.id };
  },
});

export const deleteItem = defineCommand({
  name: 'reading.delete',
  input: z.object({ id: Id }),
  invalidates: ['reading'],
  execute({ db }, input): { id: string } {
    mustItem(db, input.id);
    // 删除：资料、读出的文字、片段、读书卡片、阅读任务、相关通知全部删掉，不留标题、链接和文件位置。
    // 以前在“问问这篇”里记下的记忆保留（那是你要求记住的），只是不再显示来自哪份资料。
    db.transaction(() => {
      db.run('DELETE FROM content_chunks WHERE item_id = ?', input.id);
      db.run('DELETE FROM content_summaries WHERE item_id = ?', input.id);
      db.run('DELETE FROM reading_jobs WHERE item_id = ?', input.id);
      db.run(`DELETE FROM inbox_items WHERE source_type = 'reading' AND source_id = ?`, input.id);
      db.run('UPDATE turns SET reading_item_id = NULL WHERE reading_item_id = ?', input.id);
      db.run('DELETE FROM content_items WHERE id = ?', input.id);
    });
    return { id: input.id };
  },
});

/** 重新读、补上总结、升级为细读（细读先估计用量，等你确认） */
export const rereadItem = defineCommand({
  name: 'reading.reread',
  input: z.object({ id: Id, depth: z.enum(['quick', 'full']).default('quick'), confirmed: z.boolean().default(false) }),
  invalidates: ['reading'],
  execute({ db, now }, input): { id: string; state: ReadingState } {
    mustItem(db, input.id);
    const job = findJob(db, input.id);
    if (job && (job.state === 'reading' || job.state === 'summarizing' || job.state === 'queued')) {
      throw new CommandError(CommandErrorCodes.invalidState, '这份还在读');
    }
    queueJob(db, input.id, 'read', input.depth, now);
    // 细读没确认过用量：先停在等确认（估计由队列在读取后算出）
    if (input.depth === 'full' && !input.confirmed) setJob(db, input.id, { state: 'queued' }, now);
    if (input.depth === 'full' && input.confirmed) setJob(db, input.id, { full_estimate: -1 }, now);
    return { id: input.id, state: 'queued' };
  },
});

export const stopItem = defineCommand({
  name: 'reading.stop',
  input: z.object({ id: Id.optional() }),
  invalidates: ['reading'],
  execute({ db, now }, input): { stopped: number } {
    const where = input.id ? 'AND item_id = ?' : '';
    const params = input.id ? [input.id] : [];
    const r = db.run(
      `UPDATE reading_jobs SET state = 'stopped', progress = NULL, updated_at = ? WHERE state IN ('queued', 'reading', 'summarizing', 'waiting_confirm', 'waiting_consent') ${where}`,
      now,
      ...params,
    );
    return { stopped: Number(r.changes) };
  },
});

/** 第一次把本地文件发给模型前的选择：always 以后都可以；once 只这次；never 本地文件只保存不总结 */
export const answerConsent = defineCommand({
  name: 'reading.consent',
  input: z.object({ id: Id, answer: z.enum(['always', 'once', 'never']) }),
  invalidates: ['reading', 'settings'],
  execute({ db, now }, input): { id: string } {
    mustItem(db, input.id);
    const settings = readReadingSettings(db);
    if (input.answer !== 'once') writeSettings(db, { ...settings, fileConsent: input.answer }, now);
    if (input.answer === 'never') setJob(db, input.id, { state: 'saved', progress: null }, now);
    else setJob(db, input.id, { state: 'queued', progress: null, attempts: input.answer === 'once' ? -1 : 0 }, now);
    return { id: input.id };
  },
});

/** 细读前确认用量 */
export const confirmFull = defineCommand({
  name: 'reading.confirmFull',
  input: z.object({ id: Id, go: z.boolean() }),
  invalidates: ['reading'],
  execute({ db, now }, input): { id: string } {
    mustItem(db, input.id);
    const job = findJob(db, input.id);
    if (!job || job.state !== 'waiting_confirm') throw new CommandError(CommandErrorCodes.invalidState, '没有在等确认');
    if (input.go) setJob(db, input.id, { state: 'queued', full_estimate: -Math.abs(job.full_estimate ?? 1) }, now);
    else setJob(db, input.id, { state: latestSummary(db, input.id) ? 'done' : 'saved', depth: 'quick', progress: null }, now);
    return { id: input.id };
  },
});

export const setReadingSettings = defineCommand({
  name: 'reading.setSettings',
  input: z.object({ fileConsent: z.enum(['ask', 'always', 'never']), webTextDays: z.number().int().min(0).max(3650).nullable() }),
  invalidates: ['settings', 'reading'],
  execute({ db, now }, input): ReadingSettings {
    writeSettings(db, input, now);
    // 改了保留期：重新计算网页正文的到期时间
    if (input.webTextDays === null) db.run(`UPDATE content_items SET text_expires_at = NULL WHERE origin = 'link'`);
    else db.run(`UPDATE content_items SET text_expires_at = created_at + ? WHERE origin = 'link'`, input.webTextDays * DAY);
    purgeExpiredText(db, now);
    return readReadingSettings(db);
  },
});

export const readingCommands = [markItemRead, deleteItem, rereadItem, stopItem, answerConsent, confirmFull, setReadingSettings];

export const readingQueries = [
  defineQuery({
    name: 'reading.list',
    input: z.object({ query: z.string().max(200).default('') }),
    run: ({ db }, input): ReadingItemDto[] => listItems(db, input.query),
  }),
  defineQuery({
    name: 'reading.item',
    input: z.object({ id: Id }),
    run: ({ db }, input): ReadingItemDto | null => readingItemDto(db, input.id),
  }),
  defineQuery({
    name: 'reading.chunks',
    input: z.object({ id: Id, ords: z.array(z.number().int().min(1)).max(10) }),
    run: ({ db }, input): ReadingChunkDto[] => chunkDtos(db, input.id, input.ords),
  }),
  defineQuery({
    name: 'reading.settings',
    input: z.object({}).strict(),
    run: ({ db }): ReadingSettings => readReadingSettings(db),
  }),
];

/** 问问这篇：读书卡片 + 与问题最相关的几段原文 */
export function readingContextFor(
  db: Database,
  itemId: string,
  question: string,
): { title: string; authors: string | null; source: string | null; card: string | null; chunks: Array<{ where: string; text: string }> } | null {
  const item = findItem(db, itemId);
  if (!item || item.deleted_at !== null) return null;
  const summary = latestSummary(db, itemId);
  const card = summary
    ? [summary.oneLine, ...summary.points.map((p) => `${p.label ? `${p.label}：` : ''}${p.text}（${p.where}）`)].join('；')
    : null;
  return {
    title: item.title,
    authors: item.authors,
    source: item.source,
    card,
    chunks: relevantChunks(db, itemId, question, 6).map((c) => ({ where: whereOf(c), text: c.text })),
  };
}

/**
 * 读完、读不了、需要你回应时进信箱：只进信箱不弹提醒气泡，提示由宠物头顶说。
 * 每次结果一条（source_revision 用时间），信箱里看到的是这份资料的当前状态。
 */
export function pushReadingInbox(db: Database, itemId: string, now: number, newId: () => string): void {
  db.run(
    `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at, popup_skipped_at)
     VALUES (?, 'reading', ?, ?, 'reading', 'unread', ?, ?, ?)`,
    newId(),
    itemId,
    now,
    now,
    now,
    now,
  );
  // 同一份之前的结果已经过时了：标为已读
  db.run(
    `UPDATE inbox_items SET status = 'read', read_at = ? WHERE source_type = 'reading' AND source_id = ? AND source_revision < ? AND status = 'unread'`,
    now,
    itemId,
    now,
  );
}

export function readingInboxText(db: Database, itemId: string): string {
  const item = findItem(db, itemId);
  if (!item) return '这份资料已经删除了';
  const job = findJob(db, itemId);
  switch (job?.state) {
    case 'done':
      return `读完了《${item.title}》`;
    case 'failed':
      return `《${item.title}》没读成：${job.failure ? READ_FAILURE_TEXT[job.failure] : '出了点问题'}`;
    case 'waiting_consent':
      return `《${item.title}》是本地文件，发给模型总结前想问问你`;
    case 'waiting_confirm':
      return `《${item.title}》细读大约要 ${job.full_estimate ?? '?'} tokens，等你确认`;
    case 'saved':
      return `存下了《${item.title}》${job.progress ? `（${job.progress}）` : ''}`;
    default:
      return `《${item.title}》`;
  }
}
