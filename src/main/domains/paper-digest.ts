// 每个公告日一份“今天的论文”：去重后的篇数和最相关的几篇，送到你面前一次。
// 排序完全在本地：标题里命中的比只在摘要里命中的靠前，命中的关注多的靠前，新论文先于跨分类的；
// 前几篇里每个关注先各占一个位置，免得一个宽泛的关注把别的都挤掉。
// 送出的时机由简报和桌面上的间隙决定；这里只管内容和“送过没有”。

import { z } from 'zod';
import { ARXIV_CATEGORIES, type PaperDayDto, type PaperDigestDto, type PaperPick, type WatchDto, type WatchPreviewDto } from '../../shared/contracts/papers';
import { defineQuery } from '../application/queries';
import type { BriefLine, BubbleItem } from '../../shared/contracts/reminders';
import { fromZoned, toZoned } from '../application/time-resolver';
import { arxivAnnounceDate } from '../reading/arxiv';
import type { Database } from '../storage/database';
import { fetchedCategories, hasSeenBefore, listChecks, listWatches, matchedEntriesForDay, matchPaper, normalizeForMatch, readPaperSettings, withStates } from './papers';

export const TOP_PICKS = 3;
const TITLE_MAX = 60;

export type DeliveredVia = 'brief' | 'bubble' | 'card' | 'page';

interface EntryRow {
  arxiv_id: string;
  category: string;
  announce_type: string;
  title: string;
  abstract: string | null;
  authors: string;
  url: string;
}

interface Candidate {
  arxivId: string;
  title: string;
  url: string;
  typeRank: number;
  /** 命中的关注 id，按关注的顺序 */
  watchIds: Set<string>;
  titleHit: boolean;
  /** 每个命中的关注：标题里命中的词、只在摘要里命中的词 */
  hits: Map<string, { inTitle: string[]; inAbstract: string[] }>;
}

const TYPE_RANK: Record<string, number> = { new: 0, cross: 1, replace: 2, 'replace-cross': 3 };

function parseAuthors(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    return [];
  }
}

/** 这个公告日和关注有关的论文（同一篇跨分类只算一次；之前公告日出现过的不算新） */
function candidatesFor(db: Database, date: string, watches: WatchDto[]): Candidate[] {
  const rows = db.all<EntryRow>(
    `SELECT arxiv_id, category, announce_type, title, abstract, authors, url FROM paper_entries
     WHERE announce_date = ? AND deleted_at IS NULL`,
    date,
  );
  const byId = new Map<string, Candidate>();
  for (const row of rows) {
    const replace = row.announce_type === 'replace' || row.announce_type === 'replace-cross';
    for (const watch of watches) {
      if (!watch.enabled || !watch.categories.includes(row.category)) continue;
      if (replace && !watch.includeReplace) continue;
      const m = matchPaper(watch, { title: row.title, abstract: row.abstract, authors: parseAuthors(row.authors) });
      if (!m.matched) continue;
      let c = byId.get(row.arxiv_id);
      if (!c) {
        if (hasSeenBefore(db, row.arxiv_id, date)) break;
        c = {
          arxivId: row.arxiv_id,
          title: row.title,
          url: row.url,
          typeRank: TYPE_RANK[row.announce_type] ?? 9,
          watchIds: new Set(),
          titleHit: false,
          hits: new Map(),
        };
        byId.set(row.arxiv_id, c);
      }
      c.typeRank = Math.min(c.typeRank, TYPE_RANK[row.announce_type] ?? 9);
      c.watchIds.add(watch.id);
      const title = normalizeForMatch(row.title);
      const inTitle = m.matchedWords.filter((w) => title.includes(normalizeForMatch(w)));
      const inAbstract = m.matchedWords.filter((w) => !title.includes(normalizeForMatch(w)));
      if (inTitle.length > 0) c.titleHit = true;
      c.hits.set(watch.id, { inTitle, inAbstract });
    }
  }
  return [...byId.values()];
}

function compare(a: Candidate, b: Candidate): number {
  if (a.titleHit !== b.titleHit) return a.titleHit ? -1 : 1;
  if (a.watchIds.size !== b.watchIds.size) return b.watchIds.size - a.watchIds.size;
  if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
  // 编号大的是更晚提交的
  return a.arxivId < b.arxivId ? 1 : a.arxivId > b.arxivId ? -1 : 0;
}

/** 排在前面的几篇：每个关注先各占一个位置，再按总的顺序补满 */
export function pickTop<T extends { watchIds: Set<string> }>(sorted: T[], watchOrder: string[], n = TOP_PICKS): T[] {
  const picked = new Set<T>();
  for (const watchId of watchOrder) {
    if (picked.size >= n) break;
    const best = sorted.find((c) => !picked.has(c) && c.watchIds.has(watchId));
    if (best) picked.add(best);
  }
  for (const c of sorted) {
    if (picked.size >= n) break;
    picked.add(c);
  }
  return sorted.filter((c) => picked.has(c));
}

function quote(word: string): string {
  return `“${word}”`;
}

/** 为什么排在前面：本地生成 */
function whyText(c: Candidate, watches: WatchDto[]): string {
  const watch = watches.find((w) => c.hits.get(w.id)?.inTitle.length) ?? watches.find((w) => c.watchIds.has(w.id));
  if (!watch) return '';
  const hit = c.hits.get(watch.id);
  const where = hit?.inTitle.length
    ? `标题里有${hit.inTitle.slice(0, 2).map(quote).join('、')}`
    : hit?.inAbstract.length
      ? `摘要里有${hit.inAbstract.slice(0, 2).map(quote).join('、')}`
      : '';
  const others = c.watchIds.size > 1 ? ` 等 ${c.watchIds.size} 个关注` : '';
  // 关注就叫这个词（没起名字时默认用第一个关键词）：括号里不再重复一遍
  const words = [...(hit?.inTitle ?? []), ...(hit?.inAbstract ?? [])].map((w) => w.toLowerCase());
  const named = words.includes(watch.name.trim().toLowerCase());
  if (where && named) return others ? `${where}（${others.trim()}）` : where;
  return where ? `${where}（${watch.name}${others}）` : `关注“${watch.name}”${others}`;
}

export interface RankedPaper {
  arxivId: string;
  title: string;
  url: string;
  why: string;
  watchIds: Set<string>;
}

/** 这一天和关注有关的新论文，按相关度排好（桌面卡片、气泡、论文页用同一个顺序） */
export function rankDay(db: Database, date: string): RankedPaper[] {
  const watches = listWatches(db).filter((w) => w.enabled);
  return candidatesFor(db, date, watches)
    .sort(compare)
    .map((c) => ({ arxivId: c.arxivId, title: c.title, url: c.url, why: whyText(c, watches), watchIds: c.watchIds }));
}

/** 预览时最多列几篇 */
export const PREVIEW_PICKS = 5;

/**
 * 正在编辑的关注按本机最近一次查到的公告会命中哪些：和真正查完后的匹配、排序是同一套，只在本机算。
 * 最近一次公告的条目都还是全文（之前的才会去掉摘要），所以预览和第二天真正查到的结果一致。
 */
export function previewWatch(db: Database, draft: Omit<WatchDto, 'id' | 'name' | 'enabled' | 'revision' | 'createdAt' | 'updatedAt'> & { name?: string }): WatchPreviewDto {
  // 以本机存着的条目为准：最近一次有论文的公告日，那天有条目的分类算查过
  const latest = db.get<{ d: string | null }>(`SELECT MAX(announce_date) AS d FROM paper_entries WHERE deleted_at IS NULL`)?.d ?? null;
  const categories = draft.categories.filter((id) => ARXIV_CATEGORIES.some((c) => c.id === id));
  if (!latest) return { announceDate: null, total: 0, matched: 0, top: [], unchecked: categories };
  const fetched = fetchedCategories(db, latest);
  for (const r of db.all<{ category: string }>(`SELECT DISTINCT category FROM paper_entries WHERE announce_date = ? AND deleted_at IS NULL`, latest)) fetched.add(r.category);
  const watch: WatchDto = { ...draft, categories, id: 'draft', name: draft.name?.trim() || '这个关注', enabled: true, revision: 0, createdAt: 0, updatedAt: 0 };
  const sorted = categories.length > 0 ? candidatesFor(db, latest, [watch]).sort(compare) : [];
  const total =
    categories.length > 0
      ? (db.get<{ n: number }>(
          `SELECT COUNT(DISTINCT arxiv_id) AS n FROM paper_entries WHERE announce_date = ? AND deleted_at IS NULL AND category IN (${categories.map(() => '?').join(', ')})`,
          latest,
          ...categories,
        )?.n ?? 0)
      : 0;
  return {
    announceDate: latest,
    total,
    matched: sorted.length,
    // 只有正在编辑的这一个关注：不用写是哪个关注
    top: sorted.slice(0, PREVIEW_PICKS).map((c) => ({ arxivId: c.arxivId, title: c.title, why: whyText(c, [watch]).replace(/（[^（）]*）$/, '') })),
    unchecked: categories.filter((c) => !fetched.has(c)),
  };
}

/** 已启用关注的顺序：每个关注先各占一个位置时用 */
export function watchOrder(db: Database): string[] {
  return listWatches(db)
    .filter((w) => w.enabled)
    .map((w) => w.id);
}

/** 论文页的一天：和关注有关的论文，按相关度排，带状态；同一篇跨分类只算一次 */
export function paperDay(db: Database, date: string): PaperDayDto {
  const watches = listWatches(db);
  const order = new Map(rankDay(db, date).map((c, i) => [c.arxivId, { i, why: c.why }]));
  const rank = (id: string): number => order.get(id)?.i ?? Number.MAX_SAFE_INTEGER;
  const papers = withStates(
    db,
    matchedEntriesForDay(db, date, watches, false).map((e) => ({ ...e, why: order.get(e.arxivId)?.why ?? '' })),
  ).sort((a, b) => rank(a.arxivId) - rank(b.arxivId));
  const total = db.get<{ n: number }>(`SELECT COUNT(DISTINCT arxiv_id) AS n FROM paper_entries WHERE announce_date = ? AND deleted_at IS NULL`, date)?.n ?? 0;
  return { date, total, matched: papers.length, papers, checks: listChecks(db, date) };
}

export const paperDayQueries = [
  defineQuery({
    name: 'paper.days',
    input: z.object({ limit: z.number().int().min(1).max(60).default(14) }),
    run({ db }, { limit }) {
      const dates = db
        .all<{ announce_date: string }>(
          `SELECT announce_date FROM paper_entries WHERE deleted_at IS NULL
           UNION SELECT announce_date FROM paper_checks
           ORDER BY announce_date DESC LIMIT ?`,
          limit,
        )
        .map((r) => r.announce_date);
      return dates.map((date) => paperDay(db, date));
    },
  }),
  defineQuery({
    name: 'paper.watch.preview',
    input: z.object({
      name: z.string().max(60).optional(),
      categories: z.array(z.string().max(20)).max(10),
      includeWords: z.array(z.string().max(60)).max(10),
      excludeWords: z.array(z.string().max(60)).max(10),
      authors: z.array(z.string().max(80)).max(10),
      includeReplace: z.boolean().default(false),
    }),
    run: ({ db }, draft) => previewWatch(db, draft),
  }),
  defineQuery({
    name: 'paper.day',
    input: z.object({ date: z.string().max(10) }),
    run: ({ db }, { date }) => paperDay(db, date),
  }),
] as const;

/** 计算这一天的“今天的论文”；没有任何匹配时返回 null */
export function computeDigest(db: Database, date: string): PaperDigestDto | null {
  const watches = listWatches(db).filter((w) => w.enabled);
  const sorted = rankDay(db, date);
  if (sorted.length === 0) return null;
  const top: PaperPick[] = pickTop(sorted, watches.map((w) => w.id)).map((c) => ({
    arxivId: c.arxivId,
    title: c.title,
    url: c.url,
    why: c.why,
  }));
  const hitWatches = new Set(sorted.flatMap((c) => [...c.watchIds]));
  return {
    announceDate: date,
    matched: sorted.length,
    top,
    watchNames: watches.filter((w) => hitWatches.has(w.id)).map((w) => w.name),
  };
}

/**
 * 写入（或更新）这一天的“今天的论文”和信箱里的一条；调用方负责事务。
 * via = 'page'：你自己在论文页查的，已经看到了，不再送。
 */
export function saveDigest(db: Database, date: string, now: number, newId: () => string, via?: 'page'): PaperDigestDto | null {
  const digest = computeDigest(db, date);
  if (!digest) return null;
  const payload = JSON.stringify(digest);
  const inboxId = newId();
  db.run(
    `INSERT OR IGNORE INTO inbox_items
       (id, source_type, source_id, source_revision, category, status, due_at, created_at, popup_skipped_at, payload_json)
     VALUES (?, 'paper', ?, 1, 'paper', 'unread', ?, ?, ?, ?)`,
    inboxId,
    date,
    now,
    now,
    now, // 不走提醒的弹出；什么时候送由简报和间隙决定
    payload,
  );
  db.run(`UPDATE inbox_items SET payload_json = ? WHERE source_type = 'paper' AND source_id = ?`, payload, date);
  const inboxItemId = db.get<{ id: string }>(`SELECT id FROM inbox_items WHERE source_type = 'paper' AND source_id = ?`, date)?.id ?? null;
  db.run(
    `INSERT INTO paper_digests (announce_date, matched, top_json, watch_names_json, inbox_item_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (announce_date) DO UPDATE SET
       matched = excluded.matched, top_json = excluded.top_json, watch_names_json = excluded.watch_names_json,
       inbox_item_id = excluded.inbox_item_id, updated_at = excluded.updated_at`,
    date,
    digest.matched,
    JSON.stringify(digest.top),
    JSON.stringify(digest.watchNames),
    inboxItemId,
    now,
    now,
  );
  if (via) markDigestDelivered(db, date, via, now);
  return digest;
}

interface DigestRow {
  announce_date: string;
  matched: number;
  top_json: string;
  watch_names_json: string;
  inbox_item_id: string | null;
  delivered_via: DeliveredVia | null;
  delivered_at: number | null;
  created_at: number;
}

function toDto(row: DigestRow): PaperDigestDto {
  const parse = <T>(s: string, fallback: T): T => {
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  };
  return {
    announceDate: row.announce_date,
    matched: row.matched,
    top: parse<PaperPick[]>(row.top_json, []),
    watchNames: parse<string[]>(row.watch_names_json, []),
  };
}

export function readDigest(db: Database, date: string): (PaperDigestDto & { inboxItemId: string | null; deliveredVia: DeliveredVia | null }) | null {
  const row = db.get<DigestRow>('SELECT * FROM paper_digests WHERE announce_date = ?', date);
  return row ? { ...toDto(row), inboxItemId: row.inbox_item_id, deliveredVia: row.delivered_via } : null;
}

/** 在这一刻之后才告诉你：做好那天的“早上几点”；做好时已经过了就是做好的时候 */
export function deliverAfter(createdAt: number, deliverHour: number, timeZone: string): number {
  const z = toZoned(createdAt, timeZone);
  return Math.max(createdAt, fromZoned(z.year, z.month, z.day, deliverHour, 0, timeZone));
}

/** 现在可以送出的那一份：最近一次公告的、还没送过、信箱里还没读、到了“早上几点以后” */
export function readyDigest(db: Database, now: number, timeZone: string): (PaperDigestDto & { inboxItemId: string }) | null {
  const date = arxivAnnounceDate(now);
  const row = db.get<DigestRow>(
    `SELECT d.* FROM paper_digests d JOIN inbox_items i ON i.id = d.inbox_item_id
     WHERE d.announce_date = ? AND d.delivered_at IS NULL AND i.status = 'unread'`,
    date,
  );
  if (!row?.inbox_item_id) return null;
  if (now < deliverAfter(row.created_at, readPaperSettings(db).deliverHour, timeZone)) return null;
  return { ...toDto(row), inboxItemId: row.inbox_item_id };
}

/** 记为已送出；已经被别的出口送过时返回 false */
export function markDigestDelivered(db: Database, date: string, via: DeliveredVia, now: number): boolean {
  return (
    db.run(
      `UPDATE paper_digests SET delivered_via = ?, delivered_at = ?, updated_at = ? WHERE announce_date = ? AND delivered_at IS NULL`,
      via,
      now,
      now,
      date,
    ).changes > 0
  );
}

function shortTitle(title: string): string {
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

/** 并进简报的一行（调用方在简报真的弹出时记为已送出） */
export function briefPaperLine(db: Database, now: number, timeZone: string): { line: BriefLine; date: string } | null {
  const digest = readyDigest(db, now, timeZone);
  if (!digest) return null;
  const first = digest.top[0];
  const text = `arXiv 新论文：${digest.matched} 篇和你的关注有关${first ? `，最相关的是《${shortTitle(first.title)}》` : ''}`;
  return { line: { text, view: 'papers' }, date: digest.announceDate };
}

/** 论文卡片开着时她在头顶说的那一句 */
export function papersCardLine(digest: PaperDigestDto): string {
  const [first, ...rest] = digest.watchNames;
  const about = first ? `和“${first}”${rest.length > 0 ? '等关注' : ''}有关的` : '和你的关注有关的';
  return `今天有 ${digest.matched} 篇${about}新论文，最相关的放在卡片上啦`;
}

/** 气泡里的一项 */
export function papersBubbleItem(digest: PaperDigestDto & { inboxItemId: string }, now: number): BubbleItem {
  return {
    inboxId: digest.inboxItemId,
    kind: 'papers',
    papers: { announceDate: digest.announceDate, matched: digest.matched, top: digest.top, watchNames: digest.watchNames },
    reminderId: digest.announceDate,
    content: `${digest.matched} 篇和你的关注有关`,
    dueAt: now,
  };
}

/** 信箱里的一条：新的每天一条；旧版本按分类各一条的只显示当时的篇数 */
export function paperInbox(db: Database, sourceId: string): { text: string; paper: PaperDigestDto | null } {
  const digest = readDigest(db, sourceId);
  if (digest) {
    return {
      text: `${digest.matched} 篇和你的关注有关`,
      paper: { announceDate: digest.announceDate, matched: digest.matched, top: digest.top, watchNames: digest.watchNames },
    };
  }
  const row = db.get<{ payload_json: string | null }>(
    `SELECT payload_json FROM inbox_items WHERE source_type = 'paper' AND source_id = ?`,
    sourceId,
  );
  try {
    const p = JSON.parse(row?.payload_json ?? '{}') as { category?: string; matchedCount?: number };
    return { text: `${p.category ?? 'arXiv'} 有 ${p.matchedCount ?? 0} 篇和你的关注有关`, paper: null };
  } catch {
    return { text: 'arXiv 有和你的关注有关的论文', paper: null };
  }
}
