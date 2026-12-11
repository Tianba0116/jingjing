// 论文检查：arXiv 每次公告后查一次，把条目写进数据库，做好这一天的“今天的论文”。
// 以页面上写的公告日为准：arXiv 还没更新（或者连不上）时每 30 分钟再看一次，最多 12 次，之后今天不再自动查。
// 启动时补查最近一次公告（周末补周五的）；更早的不补。手动“立即查一次”不受这些限制，结果直接在论文页看。
// 没查到时记下原因的种类（连不上、arXiv 出错、还没更新……），论文页据此说明是怎么回事、可以做什么。
// 网络请求都在事务外；每个分类查完后在一个事务里写入条目和检查记录。

import { z } from 'zod';
import type { PaperCheckStatus, PaperFailure, PaperProblem } from '../../shared/contracts/papers';
import { defineQuery } from '../application/queries';
import type { JobHandler } from '../application/scheduler';
import type { Database } from '../storage/database';
import type { RawFetch } from '../reading/fetcher';
import { fetchedCategories, listWatches, readPaperSettings, upsertCheck, upsertEntry, purgeOldEntries, slimOldEntries } from '../domains/papers';
import { ArxivFetcher, PaperFetchError, announcementTime, arxivAnnounceDate, nextAnnounceDate, type Announcement, type PaperSource } from '../reading/arxiv';
import { saveDigest } from './paper-digest';

const STATE_KEY = 'paper.lastCheck';
export const RETRY_INTERVAL_MS = 30 * 60_000;
/** 一次公告最多自动查几次（第一次加上之后的再看） */
export const MAX_ATTEMPTS = 12;
/** 正在查的记录超过这么久还没结束（应用在查的时候退出了）：重新查 */
const CHECKING_STALE_MS = 10 * 60_000;

interface CheckState extends Omit<PaperCheckStatus, 'updatesAt'> {
  /** 已经查完的分类 */
  done: string[];
}

/** 以前的版本只记了一句话：按说法认出是哪种原因 */
export function legacyProblem(reason: string | null | undefined): PaperProblem | null {
  if (!reason) return null;
  const base = { categories: [], manual: false, pageDate: null };
  if (reason.includes('假日')) return { ...base, kind: 'no_update', detail: null };
  if (reason.startsWith('arXiv 还没更新')) return { ...base, kind: 'stale', detail: null };
  return { ...base, kind: 'offline', detail: reason.replace(/^连不上 arXiv：/, '') };
}

export function readCheckState(db: Database): CheckState | null {
  const row = db.get<{ value_json: string; updated_at: number }>('SELECT value_json, updated_at FROM app_settings WHERE key = ?', STATE_KEY);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value_json) as Partial<CheckState> & { date?: string; reason?: string | null };
    // 旧版本只记了日期：当作那天已经查完
    if (!v.announceDate && v.date) {
      return { announceDate: v.date, state: 'done', attempts: 1, nextAt: null, problem: null, updatedAt: row.updated_at, done: [] };
    }
    if (!v.announceDate || !v.state) return null;
    return {
      announceDate: v.announceDate,
      state: v.state,
      attempts: v.attempts ?? 0,
      nextAt: v.nextAt ?? null,
      problem: v.problem !== undefined ? v.problem : legacyProblem(v.reason),
      updatedAt: v.updatedAt ?? row.updated_at,
      done: v.done ?? [],
    };
  } catch {
    return null;
  }
}

function writeCheckState(db: Database, state: CheckState): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    STATE_KEY,
    JSON.stringify(state),
    state.updatedAt,
  );
}

/** 论文页顶上显示的状态：只给最近一次公告的 */
export function paperCheckStatus(db: Database, now: number): PaperCheckStatus | null {
  const state = readCheckState(db);
  if (!state || state.announceDate !== arxivAnnounceDate(now)) return null;
  const { done: _done, ...status } = state;
  return { ...status, updatesAt: announcementTime(state.announceDate) };
}

export const paperCheckQueries = [
  defineQuery({
    name: 'paper.status',
    input: z.object({}),
    run: ({ db, now }) => paperCheckStatus(db, now),
  }),
] as const;

export interface PaperJobCallbacks {
  /** 数据变了：论文页、信箱刷新；有新的“今天的论文”时看看能不能送 */
  changed: () => void;
}

export interface PaperCheckResult {
  state: PaperCheckStatus['state'] | 'skipped';
  matched: number;
}

type FetchFailure = PaperFetchError['kind'];

type Outcome =
  | { kind: 'ok'; category: string; announcement: Announcement }
  | { kind: 'stale'; category: string; date: string | null }
  | { kind: 'failed'; category: string; failure: FetchFailure; detail: string };

async function fetchCategory(source: PaperSource, category: string, expected: string): Promise<Outcome> {
  try {
    const announcement = await source.fetchAnnouncement(category, expected);
    // 页面上的公告日比预期的旧：arXiv 还没更新（或者今天没有公告）
    if (!announcement.date || announcement.date < expected) return { kind: 'stale', category, date: announcement.date };
    return { kind: 'ok', category, announcement };
  } catch (err) {
    if (err instanceof PaperFetchError) return { kind: 'failed', category, failure: err.kind, detail: err.detail };
    return { kind: 'failed', category, failure: 'offline', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 这个分类没查到，后面的还要不要接着查：连不上、arXiv 出错、还没更新时别的分类也一样，
 * 不再一个个等 15 秒去试；只有这个分类本身的问题（没有这个分类、认不出页面）才接着查别的。
 */
function stopsRound(outcome: Outcome): boolean {
  return outcome.kind === 'stale' || (outcome.kind === 'failed' && outcome.failure !== 'not_found' && outcome.failure !== 'unreadable');
}

/** 这一轮没查到的情况：先说出错的，再说还没更新的；giveUp 时还没更新算作“这一天没有新论文” */
function problemOf(outcomes: Outcome[], pending: string[], manual: boolean, giveUp: boolean): PaperProblem | null {
  if (pending.length === 0) return null;
  const failed = outcomes.find((o): o is Extract<Outcome, { kind: 'failed' }> => o.kind === 'failed');
  if (failed) {
    const own = failed.failure === 'not_found' || failed.failure === 'unreadable';
    const categories = own ? outcomes.filter((o) => o.kind === 'failed' && o.failure === failed.failure).map((o) => o.category) : pending;
    return { kind: failed.failure, categories, detail: failed.detail, manual, pageDate: null };
  }
  const stale = outcomes.find((o): o is Extract<Outcome, { kind: 'stale' }> => o.kind === 'stale');
  return { kind: giveUp ? 'no_update' : 'stale', categories: pending, detail: null, manual, pageDate: stale?.date ?? null };
}

function detailOf(problem: PaperProblem): string | null {
  if (problem.detail) return problem.detail;
  return problem.pageDate ? `页面上还是 ${problem.pageDate} 的公告` : null;
}

function saveCategory(db: Database, date: string, category: string, announcement: Announcement, now: number): void {
  db.transaction(() => {
    for (const entry of announcement.entries) {
      // 页面比预期的新只可能是本机时钟不准：仍按这次要查的公告日记
      upsertEntry(db, { ...entry, announceDate: date }, now);
    }
    upsertCheck(db, date, category, { fetchedAt: now, total: announcement.entries.length, matched: 0, failure: null, failureDetail: null });
  });
}

function failureRow(problem: PaperProblem, at: number): { fetchedAt: number; total: number; matched: number; failure: PaperFailure; failureDetail: string | null } {
  return { fetchedAt: at, total: 0, matched: 0, failure: problem.kind, failureDetail: detailOf(problem) };
}

/**
 * 查一次。manual：你点了“立即查一次”，不看开关和今天的进度，查到的结果记为你已经看到（不再送）。
 * now 是函数：抓取要几十秒，写入的时间用当时的时间。
 */
export async function runPaperCheck(opts: {
  db: Database;
  now: () => number;
  newId: () => string;
  source: PaperSource;
  callbacks: PaperJobCallbacks;
  manual?: boolean;
}): Promise<PaperCheckResult> {
  const { db, now, newId, source, callbacks, manual = false } = opts;
  const settings = readPaperSettings(db);
  if (!settings.enabled && !manual) return { state: 'skipped', matched: 0 };

  const date = arxivAnnounceDate(now());
  const previous = readCheckState(db);
  const sameDay = previous?.announceDate === date ? previous : null;
  const watches = listWatches(db).filter((w) => w.enabled);
  const categories = [...new Set(watches.flatMap((w) => w.categories))];
  if (categories.length === 0) return { state: 'skipped', matched: 0 };

  // 查完以后又加了新分类的关注：自动查也把新分类补上；放弃了的这一天不再试
  if (!manual && sameDay?.state === 'done' && !hasNewCategories(sameDay, categories)) return { state: 'skipped', matched: 0 };
  if (!manual && sameDay?.state === 'gave_up') return { state: 'skipped', matched: 0 };
  if (!manual && sameDay?.state === 'waiting' && sameDay.nextAt !== null && now() < sameDay.nextAt) return { state: 'skipped', matched: 0 };
  if (!manual && sameDay?.state === 'checking' && now() - sameDay.updatedAt < CHECKING_STALE_MS) return { state: 'skipped', matched: 0 };

  // 这一次公告已经查到的分类不再查（包括上次查到一半应用退出了的），失败也不会盖掉已经查到的
  const done = new Set([...(sameDay?.done ?? []), ...fetchedCategories(db, date)]);
  // 查完以后补新分类：重新数次数
  const attempts = (sameDay?.state === 'done' ? 0 : (sameDay?.attempts ?? 0)) + (manual ? 0 : 1);
  if (!manual) {
    writeCheckState(db, {
      announceDate: date,
      state: 'checking',
      attempts: attempts - 1,
      nextAt: null,
      problem: sameDay?.problem ?? null,
      updatedAt: now(),
      done: [...done],
    });
    callbacks.changed();
  }

  const outcomes: Outcome[] = [];
  for (const category of categories) {
    if (done.has(category)) continue;
    const outcome = await fetchCategory(source, category, date);
    outcomes.push(outcome);
    if (outcome.kind === 'ok') {
      saveCategory(db, date, category, outcome.announcement, now());
      done.add(category);
    } else if (stopsRound(outcome)) {
      break;
    }
  }

  const pending = categories.filter((c) => !done.has(c));
  const allDone = pending.length === 0;
  const finished = allDone || attempts >= MAX_ATTEMPTS;
  const at = now();
  let matched = 0;
  let state: PaperCheckStatus['state'];
  db.transaction(() => {
    if (allDone || (finished && done.size > 0) || (manual && done.size > 0)) {
      matched = saveDigest(db, date, at, newId, manual ? 'page' : undefined)?.matched ?? 0;
    }
    if (manual) {
      // 手动查：如实写进那一天的检查记录和顶上的状态；都查到了，今天的自动检查就不用再做了。
      // 没查完时自动检查照旧（还没开始的话，开着自动查就 30 分钟后再看）
      const problem = problemOf(outcomes, pending, true, false);
      if (problem) for (const category of pending) upsertCheck(db, date, category, failureRow(problem, at));
      // 没查完时：原来在等的照旧等；原来查完了（后来加了新分类）或还没开始的，开着自动查就 30 分钟后再看
      const keep = sameDay?.state === 'waiting' || sameDay?.state === 'gave_up';
      state = allDone ? 'done' : keep ? sameDay.state : 'waiting';
      const nextAt = allDone ? null : keep ? sameDay.nextAt : settings.enabled ? at + RETRY_INTERVAL_MS : null;
      writeCheckState(db, { announceDate: date, state, attempts, nextAt, problem, updatedAt: at, done: [...done] });
    } else if (allDone) {
      state = 'done';
      writeCheckState(db, { announceDate: date, state, attempts, nextAt: null, problem: null, updatedAt: at, done: [...done] });
    } else if (finished) {
      state = 'gave_up';
      const problem = problemOf(outcomes, pending, false, !outcomes.some((o) => o.kind === 'failed'));
      for (const category of pending) if (problem) upsertCheck(db, date, category, failureRow(problem, at));
      writeCheckState(db, { announceDate: date, state, attempts, nextAt: null, problem, updatedAt: at, done: [...done] });
    } else {
      state = 'waiting';
      const problem = problemOf(outcomes, pending, false, false);
      writeCheckState(db, { announceDate: date, state, attempts, nextAt: at + RETRY_INTERVAL_MS, problem, updatedAt: at, done: [...done] });
    }
    purgeOldEntries(db, at);
    // 这一次的查完了：之前公告里和关注无关的条目只留编号和标题
    if (state === 'done' || state === 'gave_up') slimOldEntries(db, date);
  });
  callbacks.changed();
  return { state: state!, matched };
}

/** 查完以后又加了新分类。旧版本没记查了哪些分类：当作都查过 */
function hasNewCategories(state: CheckState, categories: string[]): boolean {
  return state.done.length > 0 && categories.some((c) => !state.done.includes(c));
}

function enabledCategories(db: Database): string[] {
  return [...new Set(listWatches(db).filter((w) => w.enabled).flatMap((w) => w.categories))];
}

/** 调度器接口：公告发布后、或者该再看一次时触发；抓取在事务外异步进行 */
export function paperCheckJob(
  opts: { newId: () => string; fetch: RawFetch; callbacks: PaperJobCallbacks; now: () => number },
  runAsync: (fn: () => Promise<PaperCheckResult>) => void,
): JobHandler {
  const source = new ArxivFetcher({ fetch: opts.fetch });
  const nextDue = (db: Database, now: number): number | null => {
    if (!readPaperSettings(db).enabled) return null;
    const date = arxivAnnounceDate(now);
    const state = readCheckState(db);
    if (state?.announceDate !== date) return now;
    if (state.state === 'waiting') return state.nextAt ?? now;
    if (state.state === 'checking') return state.updatedAt + CHECKING_STALE_MS;
    // 查完以后又加了新分类的关注：现在就补上
    if (state.state === 'done' && hasNewCategories(state, enabledCategories(db))) return now;
    // 这一次的查完了：下一次公告发布的时候
    return announcementTime(nextAnnounceDate(date));
  };
  return {
    kind: 'paper.check',
    nextDue: (db) => nextDue(db, opts.now()),
    run(db: Database, now: number): number {
      const due = nextDue(db, now);
      if (due === null || due > now) return 0;
      runAsync(() => runPaperCheck({ db, now: opts.now, newId: opts.newId, source, callbacks: opts.callbacks }));
      return 0;
    },
  };
}
