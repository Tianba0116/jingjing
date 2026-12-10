// 论文提醒调度任务：在 arXiv 每次公告后自动查一次，把匹配的条目写入数据库，
// 在信箱里为每个关注创建一条提醒，宠物头顶说一句话。
// 只有工作日（周一～周五）自动查；周六日跳过；手动触发不受限。

import type { JobHandler } from '../application/scheduler';
import type { Database } from '../storage/database';
import type { RawFetch } from '../reading/fetcher';
import {
  listWatches,
  matchPaper,
  readPaperSettings,
  upsertCheck,
  upsertEntry,
  hasSeenBefore,
  purgeOldEntries,
} from '../domains/papers';
import {
  ArxivFetcher,
  arxivAnnounceDate,
  isAnnounceDay,
  type RssEntry,
} from '../reading/arxiv';
import { localDate } from '../domains/brief';

const SETTINGS_KEY = 'paper.lastCheck';
const MAX_PER_WATCH = 20;

interface LastCheck {
  date: string;
}

function readLastCheck(db: Database): string | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', SETTINGS_KEY);
  try { return row ? (JSON.parse(row.value_json) as LastCheck).date : null; } catch { return null; }
}

function writeLastCheck(db: Database, date: string, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    SETTINGS_KEY,
    JSON.stringify({ date }),
    now,
  );
}

export interface PaperJobCallbacks {
  say: (text: string) => void;
  pushInbox: (category: string, announceDate: string, matchedCount: number, watchNames: string[], newId: () => string) => void;
  broadcast: () => void;
}

/**
 * 执行一次论文检查（每天一次；manual=true 时绕过日期检查）。
 * 返回总匹配数。
 */
export async function runPaperCheck(opts: {
  db: Database;
  now: number;
  timeZone: string;
  newId: () => string;
  fetch: RawFetch;
  callbacks: PaperJobCallbacks;
  manual?: boolean;
}): Promise<number> {
  const { db, now, timeZone, newId, callbacks } = opts;
  const settings = readPaperSettings(db);
  if (!settings.enabled && !opts.manual) return 0;

  const announceDate = arxivAnnounceDate(now);
  if (!isAnnounceDay(announceDate) && !opts.manual) return 0;
  if (readLastCheck(db) === announceDate && !opts.manual) return 0;

  const watches = listWatches(db).filter((w) => w.enabled);
  if (watches.length === 0) return 0;

  // 所有关注用到的分类（去重）
  const categories = [...new Set(watches.flatMap((w) => w.categories))];
  const fetcher = new ArxivFetcher({ fetch: opts.fetch });

  let totalMatched = 0;

  for (const category of categories) {
    let entries: RssEntry[];
    let failure: string | null = null;
    try {
      entries = await fetcher.fetchRss(category, announceDate);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      entries = [];
    }

    // 本分类匹配的关注名称（用于信箱摘要）
    const matchedWatchNames: string[] = [];
    let matchedCount = 0;

    db.transaction(() => {
      for (const entry of entries) {
        // 写入条目（ON CONFLICT 幂等）
        upsertEntry(db, {
          arxivId: entry.arxivId,
          announceDate: entry.announceDate,
          announceType: entry.announceType,
          category: entry.category,
          title: entry.title,
          authors: entry.authors,
          primaryCategory: entry.primaryCategory,
          abstract: entry.abstract,
          url: entry.url,
          publishedAt: entry.publishedAt,
        }, now);
      }

      // 匹配：每条对所有关注跑一遍
      for (const watch of watches) {
        if (!watch.categories.includes(category)) continue;
        let watchMatched = 0;
        for (const entry of entries) {
          if (!watch.includeReplace && (entry.announceType === 'replace' || entry.announceType === 'replace-cross')) continue;
          if (hasSeenBefore(db, entry.arxivId, announceDate)) continue;
          const m = matchPaper(watch, {
            title: entry.title,
            abstract: entry.abstract,
            authors: entry.authors,
          });
          if (m.matched) watchMatched++;
          if (watchMatched >= MAX_PER_WATCH) break;
        }
        if (watchMatched > 0) {
          matchedCount += watchMatched;
          matchedWatchNames.push(watch.name);
        }
      }

      upsertCheck(db, announceDate, category, {
        fetchedAt: now,
        total: entries.length,
        matched: matchedCount,
        failure,
      });
    });

    if (matchedCount > 0) {
      totalMatched += matchedCount;
      callbacks.pushInbox(category, announceDate, matchedCount, matchedWatchNames, newId);
    }
  }

  db.transaction(() => {
    writeLastCheck(db, announceDate, now);
    purgeOldEntries(db, now);
  });

  if (totalMatched > 0) {
    const names = watches.map((w) => w.name).slice(0, 2).join('、');
    callbacks.say(`今天 arXiv 有 ${totalMatched} 篇和"${names}"有关的论文`);
  }
  callbacks.broadcast();
  return totalMatched;
}

/** 推进信箱：每个分类每个公告日最多一条，幂等 */
export function pushPaperInbox(
  db: Database,
  category: string,
  announceDate: string,
  matchedCount: number,
  watchNames: string[],
  now: number,
  newId: () => string,
): void {
  const sourceId = `${announceDate}:${category}`;
  db.run(
    `INSERT OR IGNORE INTO inbox_items
       (id, source_type, source_id, source_revision, category, status, due_at, created_at, popup_skipped_at, payload_json)
     VALUES (?, 'paper', ?, 1, 'paper', 'unread', ?, ?, ?, ?)`,
    newId(),
    sourceId,
    now,
    now,
    now, // 只进信箱，气泡另发
    JSON.stringify({ category, announceDate, matchedCount, watchNames }),
  );
}

/** 调度器接口：每天在设定时间触发一次 */
export function paperCheckJob(
  opts: {
    timeZone: string;
    newId: () => string;
    fetch: RawFetch;
    callbacks: PaperJobCallbacks;
  },
  runAsync: (fn: () => Promise<number>) => void,
): JobHandler {
  return {
    kind: 'paper.check',

    nextDue(db: Database): number | null {
      const settings = readPaperSettings(db);
      if (!settings.enabled) return null;
      const now = Date.now();
      const announceDate = arxivAnnounceDate(now);
      if (!isAnnounceDay(announceDate)) return null;
      if (readLastCheck(db) === announceDate) return null;
      // 今天还没查过：在 checkHour:00 触发
      const d = new Date(now);
      const target = new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), settings.checkHour - 8, 0, 0),
      ); // checkHour 是本地时；粗略用 UTC+8 偏移
      return target.getTime();
    },

    run(db: Database, now: number): number {
      const settings = readPaperSettings(db);
      if (!settings.enabled) return 0;
      const announceDate = arxivAnnounceDate(now);
      if (!isAnnounceDay(announceDate)) return 0;
      if (readLastCheck(db) === announceDate) return 0;
      runAsync(() =>
        runPaperCheck({
          db,
          now,
          timeZone: opts.timeZone,
          newId: opts.newId,
          fetch: opts.fetch,
          callbacks: opts.callbacks,
        }),
      );
      return 0; // 异步完成后由 broadcast 通知
    },
  };
}
