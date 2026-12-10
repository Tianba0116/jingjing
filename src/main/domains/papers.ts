// arXiv 论文关注、条目、收藏的数据库操作。
// 匹配完全本地：关键词对标题和摘要做大小写不敏感匹配，不调用模型。

import { z } from 'zod';
import {
  DEFAULT_PAPER_SETTINGS,
  type AnnounceType,
  type CheckResult,
  type FavoriteDto,
  type FavoriteKind,
  type PaperEntryDto,
  type PaperSettings,
  type WatchDto,
} from '../../shared/contracts/papers';
import { CommandError, defineCommand } from '../application/commands';
import { CommandErrorCodes } from '../../shared/contracts/command';
import { defineQuery } from '../application/queries';
import type { Database } from '../storage/database';
import { likeConditions, normalizeForSearch } from './text-search';

const SETTINGS_KEY = 'paper.settings';

// ---------- 设置 ----------

export function readPaperSettings(db: Database): PaperSettings {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', SETTINGS_KEY);
  if (!row) return { ...DEFAULT_PAPER_SETTINGS };
  try {
    const v = JSON.parse(row.value_json) as Partial<PaperSettings>;
    return { ...DEFAULT_PAPER_SETTINGS, ...v };
  } catch {
    return { ...DEFAULT_PAPER_SETTINGS };
  }
}

function writePaperSettings(db: Database, settings: PaperSettings, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    SETTINGS_KEY,
    JSON.stringify(settings),
    now,
  );
}

// ---------- 关注 ----------

interface WatchRow {
  id: string;
  name: string;
  categories: string;
  include_words: string;
  exclude_words: string;
  authors: string;
  include_replace: number;
  enabled: number;
  deleted_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

function rowToWatch(r: WatchRow): WatchDto {
  return {
    id: r.id,
    name: r.name,
    categories: tryJson(r.categories, []),
    includeWords: tryJson(r.include_words, []),
    excludeWords: tryJson(r.exclude_words, []),
    authors: tryJson(r.authors, []),
    includeReplace: r.include_replace !== 0,
    enabled: r.enabled !== 0,
    revision: r.revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listWatches(db: Database): WatchDto[] {
  return db
    .all<WatchRow>('SELECT * FROM paper_watches WHERE deleted_at IS NULL ORDER BY created_at')
    .map(rowToWatch);
}

export function getWatch(db: Database, id: string): WatchRow | undefined {
  return db.get<WatchRow>('SELECT * FROM paper_watches WHERE id = ?', id);
}

// ---------- 匹配 ----------

export interface MatchResult {
  matched: boolean;
  matchedWords: string[];
}

/**
 * 本地关键词匹配：include_words 全部命中，exclude_words 一个不命中，authors 至少一个命中（若非空）。
 * 大小写不敏感；中英文按词/字符切分后检查子串。
 */
export function matchPaper(
  watch: Pick<WatchDto, 'includeWords' | 'excludeWords' | 'authors'>,
  paper: { title: string; abstract: string | null; authors: string[] },
): MatchResult {
  const haystack = `${paper.title} ${paper.abstract ?? ''}`.toLowerCase();
  const authorsText = paper.authors.join(' ').toLowerCase();

  // exclude 优先
  for (const word of watch.excludeWords) {
    if (word && haystack.includes(word.toLowerCase())) return { matched: false, matchedWords: [] };
  }

  const matchedWords: string[] = [];

  // include 全部要命中
  for (const word of watch.includeWords) {
    if (!word) continue;
    const lw = word.toLowerCase();
    if (haystack.includes(lw)) {
      matchedWords.push(word);
    } else {
      return { matched: false, matchedWords: [] };
    }
  }

  // 作者过滤（有的话必须命中至少一个）
  if (watch.authors.length > 0) {
    const authorHit = watch.authors.some((a) => a && authorsText.includes(a.toLowerCase()));
    if (!authorHit) return { matched: false, matchedWords: [] };
  }

  return { matched: true, matchedWords };
}

// ---------- 条目 ----------

interface EntryRow {
  arxiv_id: string;
  announce_date: string;
  announce_type: AnnounceType;
  category: string;
  title: string;
  authors: string;
  primary_category: string | null;
  abstract: string | null;
  url: string;
  published_at: number | null;
  seen_at: number | null;
  created_at: number;
}

function rowToEntry(r: EntryRow, matchedWatches: string[] = [], matchedWords: string[] = []): PaperEntryDto {
  return {
    arxivId: r.arxiv_id,
    announceDate: r.announce_date,
    announceType: r.announce_type,
    category: r.category,
    title: r.title,
    authors: tryJson(r.authors, []),
    primaryCategory: r.primary_category,
    abstract: r.abstract,
    url: r.url,
    publishedAt: r.published_at,
    seenAt: r.seen_at,
    matchedWatches,
    matchedWords,
  };
}

export function upsertEntry(
  db: Database,
  entry: Omit<PaperEntryDto, 'matchedWatches' | 'matchedWords' | 'seenAt'>,
  now: number,
): void {
  db.run(
    `INSERT INTO paper_entries
       (arxiv_id, announce_date, announce_type, category, title, authors, primary_category, abstract, url, published_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (arxiv_id, announce_date, category) DO UPDATE SET
       announce_type = excluded.announce_type,
       title = excluded.title,
       authors = excluded.authors,
       primary_category = excluded.primary_category,
       abstract = excluded.abstract,
       url = excluded.url,
       published_at = excluded.published_at`,
    entry.arxivId,
    entry.announceDate,
    entry.announceType,
    entry.category,
    entry.title,
    JSON.stringify(entry.authors),
    entry.primaryCategory,
    entry.abstract,
    entry.url,
    entry.publishedAt,
    now,
  );
}

export function markEntrySeen(db: Database, arxivId: string, announceDate: string, now: number): void {
  db.run(
    `UPDATE paper_entries SET seen_at = ? WHERE arxiv_id = ? AND announce_date = ? AND seen_at IS NULL`,
    now,
    arxivId,
    announceDate,
  );
}

/** 某日期之前是否已出现过这个 arXiv ID（版本无关）的条目 */
export function hasSeenBefore(db: Database, arxivId: string, beforeDate: string): boolean {
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM paper_entries WHERE arxiv_id = ? AND announce_date < ? AND deleted_at IS NULL`,
    arxivId,
    beforeDate,
  );
  return (row?.n ?? 0) > 0;
}

// ---------- 检查记录 ----------

export function upsertCheck(
  db: Database,
  announceDate: string,
  category: string,
  result: { fetchedAt: number; total: number; matched: number; failure: string | null },
): void {
  db.run(
    `INSERT INTO paper_checks (announce_date, category, fetched_at, total, matched, failure)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (announce_date, category) DO UPDATE SET
       fetched_at = excluded.fetched_at,
       total = excluded.total,
       matched = excluded.matched,
       failure = excluded.failure`,
    announceDate,
    category,
    result.fetchedAt,
    result.total,
    result.matched,
    result.failure,
  );
}

export function listChecks(db: Database, announceDate: string): CheckResult[] {
  return db
    .all<{ announce_date: string; category: string; fetched_at: number | null; total: number; matched: number; failure: string | null }>(
      `SELECT * FROM paper_checks WHERE announce_date = ?`,
      announceDate,
    )
    .map((r) => ({
      announceDate: r.announce_date,
      category: r.category,
      fetchedAt: r.fetched_at,
      total: r.total,
      matched: r.matched,
      failure: r.failure,
    }));
}

/** 某日的全部匹配条目（by watches），按匹配数权重排序 */
export function matchedEntriesForDay(
  db: Database,
  announceDate: string,
  watches: WatchDto[],
  includeUnmatched = false,
): PaperEntryDto[] {
  const rows = db.all<EntryRow>(
    `SELECT * FROM paper_entries WHERE announce_date = ? AND deleted_at IS NULL ORDER BY title`,
    announceDate,
  );

  const result: Array<{ entry: PaperEntryDto; score: number }> = [];
  for (const row of rows) {
    const matchedWatches: string[] = [];
    const matchedWordsSet = new Set<string>();
    for (const watch of watches) {
      if (!watch.enabled) continue;
      if (!watch.categories.includes(row.category)) continue;
      if (!watch.includeReplace && (row.announce_type === 'replace' || row.announce_type === 'replace-cross')) continue;
      const m = matchPaper(watch, {
        title: row.title,
        abstract: row.abstract,
        authors: tryJson(row.authors, []),
      });
      if (m.matched) {
        matchedWatches.push(watch.id);
        m.matchedWords.forEach((w) => matchedWordsSet.add(w));
      }
    }
    if (matchedWatches.length > 0 || includeUnmatched) {
      result.push({
        entry: rowToEntry(row, matchedWatches, [...matchedWordsSet]),
        score: matchedWatches.length,
      });
    }
  }
  result.sort((a, b) => b.score - a.score);
  return result.map((r) => r.entry);
}

/** 清理超过 retainDays 天且未收藏的旧条目 */
export function purgeOldEntries(db: Database, now: number, retainDays = 90): void {
  const cutoff = new Date(now - retainDays * 24 * 60 * 60 * 1000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  // 收藏的不清理
  const favIds = new Set(
    db.all<{ ref_key: string }>(`SELECT ref_key FROM favorites WHERE kind = 'paper' AND deleted_at IS NULL`).map((r) => r.ref_key),
  );
  const old = db.all<{ arxiv_id: string }>(
    `SELECT DISTINCT arxiv_id FROM paper_entries WHERE announce_date < ? AND deleted_at IS NULL`,
    cutoffDate,
  );
  for (const { arxiv_id } of old) {
    if (!favIds.has(arxiv_id)) {
      db.run(`UPDATE paper_entries SET deleted_at = ? WHERE arxiv_id = ? AND deleted_at IS NULL`, now, arxiv_id);
    }
  }
  // 旧的 check 记录也清一下
  db.run(`DELETE FROM paper_checks WHERE announce_date < ?`, cutoffDate);
}

// ---------- 收藏 ----------

interface FavoriteRow {
  id: string;
  kind: FavoriteKind;
  ref_key: string;
  ref_label: string;
  note: string;
  tags: string;
  url: string | null;
  deleted_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

function rowToFavorite(r: FavoriteRow): FavoriteDto {
  return {
    id: r.id,
    kind: r.kind,
    refKey: r.ref_key,
    refLabel: r.ref_label,
    note: r.note,
    tags: tryJson(r.tags, []),
    url: r.url,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listFavorites(db: Database, query = ''): FavoriteDto[] {
  if (!query.trim()) {
    return db
      .all<FavoriteRow>(`SELECT * FROM favorites WHERE deleted_at IS NULL ORDER BY created_at DESC`)
      .map(rowToFavorite);
  }
  const terms = searchTerms(query).map((t) => normalizeForSearch(t));
  if (terms.length === 0) return [];
  const { sql, params } = likeConditions('search_text', terms);
  return db
    .all<FavoriteRow>(`SELECT * FROM favorites WHERE deleted_at IS NULL AND (${sql}) ORDER BY created_at DESC`, ...params)
    .map(rowToFavorite);
}

function searchTerms(query: string): string[] {
  return query.trim().split(/\s+/).filter(Boolean);
}

export function getFavorite(db: Database, id: string): FavoriteRow | undefined {
  return db.get<FavoriteRow>('SELECT * FROM favorites WHERE id = ?', id);
}

export function findFavoriteByRef(db: Database, kind: FavoriteKind, refKey: string): FavoriteRow | undefined {
  return db.get<FavoriteRow>(`SELECT * FROM favorites WHERE kind = ? AND ref_key = ? AND deleted_at IS NULL`, kind, refKey);
}

// ---------- 命令 ----------

const WatchInputSchema = z.object({
  name: z.string().min(1).max(60),
  categories: z.array(z.string().min(1).max(20)).min(1).max(10),
  includeWords: z.array(z.string().max(60)).max(10).default([]),
  excludeWords: z.array(z.string().max(60)).max(10).default([]),
  authors: z.array(z.string().max(80)).max(10).default([]),
  includeReplace: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

export const paperCommands = [
  defineCommand({
    name: 'paper.watch.create',
    input: WatchInputSchema,
    execute(ctx, input) {
      const id = ctx.newId();
      ctx.db.run(
        `INSERT INTO paper_watches (id, name, categories, include_words, exclude_words, authors, include_replace, enabled, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        id,
        input.name,
        JSON.stringify(input.categories),
        JSON.stringify(input.includeWords),
        JSON.stringify(input.excludeWords),
        JSON.stringify(input.authors),
        input.includeReplace ? 1 : 0,
        input.enabled ? 1 : 0,
        ctx.now,
        ctx.now,
      );
      return { id };
    },
    invalidates: ['settings'],
  }),

  defineCommand({
    name: 'paper.watch.update',
    input: z.object({ id: z.string(), revision: z.number().int().optional() }).merge(WatchInputSchema.partial()),
    execute(ctx, input) {
      const { id, revision, ...patch } = input;
      const row = getWatch(ctx.db, id);
      if (!row || row.deleted_at != null) throw new CommandError(CommandErrorCodes.notFound);
      if (revision !== undefined && row.revision !== revision) throw new CommandError(CommandErrorCodes.revisionConflict);
      const fields: string[] = [];
      const vals: Array<string | number> = [];
      if (patch.name !== undefined) { fields.push('name = ?'); vals.push(patch.name); }
      if (patch.categories !== undefined) { fields.push('categories = ?'); vals.push(JSON.stringify(patch.categories)); }
      if (patch.includeWords !== undefined) { fields.push('include_words = ?'); vals.push(JSON.stringify(patch.includeWords)); }
      if (patch.excludeWords !== undefined) { fields.push('exclude_words = ?'); vals.push(JSON.stringify(patch.excludeWords)); }
      if (patch.authors !== undefined) { fields.push('authors = ?'); vals.push(JSON.stringify(patch.authors)); }
      if (patch.includeReplace !== undefined) { fields.push('include_replace = ?'); vals.push(patch.includeReplace ? 1 : 0); }
      if (patch.enabled !== undefined) { fields.push('enabled = ?'); vals.push(patch.enabled ? 1 : 0); }
      if (fields.length === 0) return { id };
      fields.push('revision = revision + 1', 'updated_at = ?');
      vals.push(ctx.now, id);
      ctx.db.run(`UPDATE paper_watches SET ${fields.join(', ')} WHERE id = ?`, ...vals);
      return { id };
    },
    invalidates: ['settings'],
  }),

  defineCommand({
    name: 'paper.watch.delete',
    input: z.object({ id: z.string(), revision: z.number().int().optional() }),
    execute(ctx, input) {
      const row = getWatch(ctx.db, input.id);
      if (!row || row.deleted_at != null) throw new CommandError(CommandErrorCodes.notFound);
      if (input.revision !== undefined && row.revision !== input.revision) throw new CommandError(CommandErrorCodes.revisionConflict);
      ctx.db.run(`UPDATE paper_watches SET deleted_at = ?, updated_at = ? WHERE id = ?`, ctx.now, ctx.now, input.id);
      return {};
    },
    invalidates: ['settings'],
  }),

  defineCommand({
    name: 'paper.entry.markSeen',
    input: z.object({ arxivId: z.string(), announceDate: z.string() }),
    execute(ctx, input) {
      markEntrySeen(ctx.db, input.arxivId, input.announceDate, ctx.now);
      return {};
    },
    invalidates: ['reading'],
  }),

  defineCommand({
    name: 'paper.settings.set',
    input: z.object({ enabled: z.boolean().optional(), checkHour: z.number().int().min(0).max(23).optional() }),
    execute(ctx, input) {
      const current = readPaperSettings(ctx.db);
      writePaperSettings(ctx.db, { ...current, ...input }, ctx.now);
      return {};
    },
    invalidates: ['settings'],
  }),

  defineCommand({
    name: 'favorite.add',
    input: z.object({
      kind: z.enum(['paper', 'reading_item', 'reading_point', 'text', 'link']),
      refKey: z.string().min(1).max(200),
      refLabel: z.string().min(1).max(200),
      note: z.string().max(500).default(''),
      tags: z.array(z.string().max(40)).max(10).default([]),
      url: z.string().url().optional(),
    }),
    execute(ctx, input) {
      const existing = findFavoriteByRef(ctx.db, input.kind, input.refKey);
      if (existing && existing.deleted_at == null) return { id: existing.id };
      const id = existing?.id ?? ctx.newId();
      const searchText = normalizeForSearch(`${input.refLabel} ${input.note} ${input.tags.join(' ')}`);
      if (existing) {
        ctx.db.run(
          `UPDATE favorites SET deleted_at = NULL, ref_label = ?, note = ?, tags = ?, url = ?, search_text = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
          input.refLabel, input.note, JSON.stringify(input.tags), input.url ?? null, searchText, ctx.now, id,
        );
      } else {
        ctx.db.run(
          `INSERT INTO favorites (id, kind, ref_key, ref_label, note, tags, url, search_text, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          id, input.kind, input.refKey, input.refLabel, input.note,
          JSON.stringify(input.tags), input.url ?? null, searchText, ctx.now, ctx.now,
        );
      }
      return { id };
    },
    invalidates: ['reading'],
  }),

  defineCommand({
    name: 'favorite.update',
    input: z.object({
      id: z.string(),
      note: z.string().max(500).optional(),
      tags: z.array(z.string().max(40)).max(10).optional(),
    }),
    execute(ctx, input) {
      const row = getFavorite(ctx.db, input.id);
      if (!row || row.deleted_at != null) throw new CommandError(CommandErrorCodes.notFound);
      const note = input.note ?? row.note;
      const tags = input.tags ?? tryJson<string[]>(row.tags, []);
      const searchText = normalizeForSearch(`${row.ref_label} ${note} ${tags.join(' ')}`);
      ctx.db.run(
        `UPDATE favorites SET note = ?, tags = ?, search_text = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
        note, JSON.stringify(tags), searchText, ctx.now, input.id,
      );
      return { id: input.id };
    },
    invalidates: ['reading'],
  }),

  defineCommand({
    name: 'favorite.delete',
    input: z.object({ id: z.string() }),
    tool: {
      description: '删除一条收藏。只有用户明确要求删除时调用；不知道是哪条时先用 lookup_favorites 查。执行前用户要在卡片上确认。',
      parameters: z.object({ id: z.string().max(100).describe('收藏 id，来自 lookup_favorites 的结果') }),
      risk: 'destructive',
      prepare(raw, ctx) {
        const args = raw as { id: string };
        const row = getFavorite(ctx.db, args.id);
        if (!row || row.deleted_at != null) {
          return { kind: 'needs_input', missing: ['target'], question: '要删哪一条收藏呢？我没找到。', partial: args };
        }
        return { kind: 'ready', input: { id: row.id } };
      },
      approval: {
        question: (db, input) => `要删除收藏“${getFavorite(db, (input as { id: string }).id)?.ref_label ?? ''}”吗？`,
        label: '删除收藏',
      },
      summarize: (result) => `已删除收藏“${(result as { label?: string }).label ?? ''}”`,
      card(db, result) {
        const row = getFavorite(db, (result as { id: string }).id);
        return { favorite: row ? { id: row.id, label: row.ref_label, deleted: row.deleted_at != null } : null };
      },
    },
    execute(ctx, input) {
      const row = getFavorite(ctx.db, input.id);
      if (!row || row.deleted_at != null) throw new CommandError(CommandErrorCodes.notFound);
      ctx.db.run(`UPDATE favorites SET deleted_at = ?, updated_at = ? WHERE id = ?`, ctx.now, ctx.now, input.id);
      return { id: input.id, label: row.ref_label };
    },
    invalidates: ['reading'],
  }),

  defineCommand({
    name: 'paper.check.run',
    input: z.object({}),
    execute(ctx) {
      // 在事务内写一个待处理标记；宿主在 onCommitted 后异步触发实际抓取
      ctx.db.run(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        'paper.pendingManualCheck',
        'true',
        ctx.now,
      );
      return {};
    },
    invalidates: ['papers'],
  }),
] as const;

// ---------- 查询 ----------

export const paperQueries = [
  defineQuery({
    name: 'paper.watches',
    input: z.object({}),
    run({ db }) {
      return listWatches(db);
    },
  }),

  defineQuery({
    name: 'paper.settings',
    input: z.object({}),
    run({ db }) {
      return readPaperSettings(db);
    },
  }),

  defineQuery({
    name: 'paper.days',
    input: z.object({ limit: z.number().int().min(1).max(60).default(14) }),
    run({ db }, { limit }) {
      const watches = listWatches(db);
      const dates = db
        .all<{ announce_date: string }>(`SELECT DISTINCT announce_date FROM paper_entries WHERE deleted_at IS NULL ORDER BY announce_date DESC LIMIT ?`, limit)
        .map((r) => r.announce_date);
      return dates.map((date) => {
        const checks = listChecks(db, date);
        const total = checks.reduce((s, c) => s + c.total, 0);
        const matched = checks.reduce((s, c) => s + c.matched, 0);
        const papers = matchedEntriesForDay(db, date, watches, true);
        return { date, total, matched, papers, checks };
      });
    },
  }),

  defineQuery({
    name: 'paper.day',
    input: z.object({ date: z.string() }),
    run({ db }, { date }) {
      const watches = listWatches(db);
      const checks = listChecks(db, date);
      const total = checks.reduce((s, c) => s + c.total, 0);
      const matched = checks.reduce((s, c) => s + c.matched, 0);
      const papers = matchedEntriesForDay(db, date, watches, true);
      return { date, total, matched, papers, checks };
    },
  }),

  defineQuery({
    name: 'favorites.list',
    input: z.object({ query: z.string().default('') }),
    run({ db }, { query }) {
      return listFavorites(db, query);
    },
  }),
] as const;

// ---------- 工具函数 ----------

function tryJson<T>(s: string, fallback: T): T {
  try { return JSON.parse(s) as T; } catch { return fallback; }
}
