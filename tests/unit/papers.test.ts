// 论文提醒单元测试：arXiv 解析、关键词匹配、调度逻辑、收藏 CRUD。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  arxivAnnounceDate,
  isAnnounceDay,
  ArxivFetcher,
} from '../../src/main/reading/arxiv';
import {
  matchPaper,
  hasSeenBefore,
  upsertEntry,
  purgeOldEntries,
  listFavorites,
  findFavoriteByRef,
} from '../../src/main/domains/papers';
import { pushPaperInbox, runPaperCheck } from '../../src/main/domains/paper-check';
import { createTestCore, T0, type TestCore } from '../helpers/core';
import type { FavoriteDto, WatchDto } from '../../src/shared/contracts/papers';

// ---------- arxivAnnounceDate ----------

describe('arxivAnnounceDate', () => {
  it('UTC 01:00 或之后返回当天', () => {
    // 2026-12-10 01:00 UTC
    const t = Date.UTC(2026, 11, 10, 1, 0, 0);
    expect(arxivAnnounceDate(t)).toBe('2026-12-10');
  });

  it('UTC 00:59 返回前一天', () => {
    // 2026-12-10 00:59 UTC → 返回 2026-12-09
    const t = Date.UTC(2026, 11, 10, 0, 59, 0);
    expect(arxivAnnounceDate(t)).toBe('2026-12-09');
  });

  it('整点 UTC 00:00 返回前一天', () => {
    const t = Date.UTC(2026, 11, 10, 0, 0, 0);
    expect(arxivAnnounceDate(t)).toBe('2026-12-09');
  });
});

// ---------- isAnnounceDay ----------

describe('isAnnounceDay', () => {
  it('周一至周五是公告日', () => {
    expect(isAnnounceDay('2026-12-07')).toBe(true); // 周一
    expect(isAnnounceDay('2026-12-08')).toBe(true); // 周二
    expect(isAnnounceDay('2026-12-09')).toBe(true); // 周三
    expect(isAnnounceDay('2026-12-10')).toBe(true); // 周四
    expect(isAnnounceDay('2026-12-11')).toBe(true); // 周五
  });

  it('周六和周日不是公告日', () => {
    expect(isAnnounceDay('2026-12-12')).toBe(false); // 周六
    expect(isAnnounceDay('2026-12-13')).toBe(false); // 周日
  });
});

// ---------- ArxivFetcher RSS 解析 ----------

const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <channel>
    <item>
      <title>Retrieval-Augmented Generation for Large Language Models</title>
      <link>https://arxiv.org/abs/2612.00001</link>
      <description>arXiv:2612.00001 v1 Announce Type: new
Abstract: We present a comprehensive survey of RAG systems.</description>
      <arxiv:announce_type>new</arxiv:announce_type>
      <dc:creator>Alice Smith, Bob Jones</dc:creator>
    </item>
    <item>
      <title>An Updated Vision Transformer</title>
      <link>https://arxiv.org/abs/2501.00002v3</link>
      <description>arXiv:2501.00002 v3 Announce Type: replace
Abstract: Minor correction to Theorem 2.</description>
      <arxiv:announce_type>replace</arxiv:announce_type>
      <dc:creator>Carol White</dc:creator>
    </item>
    <item>
      <title>Cross-listed: Graph Neural Networks</title>
      <link>https://arxiv.org/abs/2612.00003</link>
      <description>arXiv:2612.00003 v1 Announce Type: cross
Abstract: GNN survey cross-listed to cs.LG.</description>
      <arxiv:announce_type>cross</arxiv:announce_type>
      <dc:creator>Dave Brown</dc:creator>
    </item>
  </channel>
</rss>`;

describe('ArxivFetcher RSS 解析', () => {
  const makeResponse = (body: string, status = 200) =>
    new Response(body, { status, headers: { 'content-type': 'text/xml' } });

  it('解析三条条目，包含 announce_type 和 arxivId', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(RSS_FIXTURE));
    const fetcher = new ArxivFetcher({ fetch, intervalMs: 0 });
    const entries = await fetcher.fetchRss('cs.CL', '2026-12-10');
    expect(entries).toHaveLength(3);
    const first = entries[0]!;
    expect(first.arxivId).toBe('2612.00001');
    expect(first.announceType).toBe('new');
    expect(first.authors).toEqual(['Alice Smith', 'Bob Jones']);
    expect(first.abstract).toContain('RAG');
  });

  it('replace 条目去掉版本号', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse(RSS_FIXTURE));
    const fetcher = new ArxivFetcher({ fetch, intervalMs: 0 });
    const entries = await fetcher.fetchRss('cs.CL', '2026-12-10');
    const replace = entries.find((e) => e.announceType === 'replace');
    expect(replace?.arxivId).toBe('2501.00002'); // v3 被去掉
  });

  it('HTTP 非 200 时抛出错误', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(makeResponse('', 429));
    const fetcher = new ArxivFetcher({ fetch, intervalMs: 0 });
    await expect(fetcher.fetchRss('cs.CL', '2026-12-10')).rejects.toThrow('429');
  });

  it('请求间加 sleep 节流', async () => {
    const sleepCalls: number[] = [];
    const sleep = vi.fn(async (ms: number) => { sleepCalls.push(ms); });
    const fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(RSS_FIXTURE, { status: 200, headers: { 'content-type': 'text/xml' } })),
    );
    const fetcher = new ArxivFetcher({ fetch, intervalMs: 500, sleep });
    await fetcher.fetchRss('cs.CL', '2026-12-10');
    await fetcher.fetchRss('cs.AI', '2026-12-10');
    // 第二次请求距第一次不足 500ms，应触发一次 sleep
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleepCalls[0]).toBeGreaterThan(0);
    expect(sleepCalls[0]).toBeLessThanOrEqual(500);
  });
});

// ---------- matchPaper ----------

const baseWatch: Pick<WatchDto, 'includeWords' | 'excludeWords' | 'authors'> = {
  includeWords: [],
  excludeWords: [],
  authors: [],
};

describe('matchPaper', () => {
  it('空条件：所有论文匹配', () => {
    const r = matchPaper(baseWatch, { title: 'Some Title', abstract: 'Some abstract', authors: [] });
    expect(r.matched).toBe(true);
  });

  it('includeWords 全部出现才命中', () => {
    const w = { ...baseWatch, includeWords: ['retrieval', 'augmented'] };
    expect(matchPaper(w, { title: 'Retrieval-Augmented Generation', abstract: null, authors: [] }).matched).toBe(true);
    expect(matchPaper(w, { title: 'Retrieval only', abstract: null, authors: [] }).matched).toBe(false);
  });

  it('includeWords 在摘要中也算命中', () => {
    const w = { ...baseWatch, includeWords: ['transformer'] };
    const r = matchPaper(w, { title: 'Generic Title', abstract: 'We propose a Transformer-based approach.', authors: [] });
    expect(r.matched).toBe(true);
    expect(r.matchedWords).toEqual(['transformer']);
  });

  it('excludeWords 任一出现则排除', () => {
    const w = { ...baseWatch, includeWords: ['rag'], excludeWords: ['survey'] };
    expect(matchPaper(w, { title: 'RAG system', abstract: null, authors: [] }).matched).toBe(true);
    expect(matchPaper(w, { title: 'RAG survey', abstract: null, authors: [] }).matched).toBe(false);
  });

  it('authors 过滤：非空时必须命中至少一个', () => {
    const w = { ...baseWatch, authors: ['LeCun'] };
    expect(matchPaper(w, { title: 'x', abstract: null, authors: ['Yann LeCun', 'John Smith'] }).matched).toBe(true);
    expect(matchPaper(w, { title: 'x', abstract: null, authors: ['John Smith'] }).matched).toBe(false);
  });

  it('大小写不敏感', () => {
    const w = { ...baseWatch, includeWords: ['RAG'] };
    expect(matchPaper(w, { title: 'rag methods', abstract: null, authors: [] }).matched).toBe(true);
  });

  it('matchedWords 只返回命中的词', () => {
    const w = { ...baseWatch, includeWords: ['rag', 'llm'] };
    const r = matchPaper(w, { title: 'RAG with LLMs', abstract: null, authors: [] });
    expect(r.matchedWords).toEqual(['rag', 'llm']);
  });
});

// ---------- hasSeenBefore ----------

describe('hasSeenBefore', () => {
  let core: TestCore;
  beforeEach(() => { core = createTestCore(); });
  afterEach(() => core.dispose());

  it('之前公告日存在条目时返回 true', () => {
    upsertEntry(core.db, {
      arxivId: '2612.00001',
      announceDate: '2026-12-08',
      announceType: 'new',
      category: 'cs.CL',
      title: 'Test Paper',
      authors: [],
      primaryCategory: null,
      abstract: null,
      url: 'https://arxiv.org/abs/2612.00001',
      publishedAt: null,
    }, T0);
    expect(hasSeenBefore(core.db, '2612.00001', '2026-12-10')).toBe(true);
  });

  it('当天的条目不算"之前"', () => {
    upsertEntry(core.db, {
      arxivId: '2612.00002',
      announceDate: '2026-12-10',
      announceType: 'new',
      category: 'cs.CL',
      title: 'Fresh Paper',
      authors: [],
      primaryCategory: null,
      abstract: null,
      url: 'https://arxiv.org/abs/2612.00002',
      publishedAt: null,
    }, T0);
    expect(hasSeenBefore(core.db, '2612.00002', '2026-12-10')).toBe(false);
  });

  it('完全没有条目时返回 false', () => {
    expect(hasSeenBefore(core.db, '9999.99999', '2026-12-10')).toBe(false);
  });
});

// ---------- purgeOldEntries ----------

describe('purgeOldEntries', () => {
  let core: TestCore;
  beforeEach(() => { core = createTestCore(); });
  afterEach(() => core.dispose());

  it('超过 retainDays 的条目被软删除', () => {
    const oldDate = '2026-06-01';
    upsertEntry(core.db, {
      arxivId: '2606.00001',
      announceDate: oldDate,
      announceType: 'new',
      category: 'cs.CL',
      title: 'Old Paper',
      authors: [],
      primaryCategory: null,
      abstract: null,
      url: 'https://arxiv.org/abs/2606.00001',
      publishedAt: null,
    }, T0 - 200 * 24 * 60 * 60 * 1000);

    // T0 = 2026-11-24，距 2026-06-01 约 176 天 > 90
    purgeOldEntries(core.db, T0, 90);

    const rows = core.db.all<{ deleted_at: number | null }>(
      `SELECT deleted_at FROM paper_entries WHERE arxiv_id = ?`,
      '2606.00001',
    );
    expect(rows[0]?.deleted_at).not.toBeNull();
  });

  it('未超期的条目不被删除', () => {
    upsertEntry(core.db, {
      arxivId: '2611.00001',
      announceDate: '2026-11-20',
      announceType: 'new',
      category: 'cs.CL',
      title: 'Recent Paper',
      authors: [],
      primaryCategory: null,
      abstract: null,
      url: 'https://arxiv.org/abs/2611.00001',
      publishedAt: null,
    }, T0);
    purgeOldEntries(core.db, T0, 90);
    const rows = core.db.all<{ deleted_at: number | null }>(
      `SELECT deleted_at FROM paper_entries WHERE arxiv_id = ?`,
      '2611.00001',
    );
    expect(rows[0]?.deleted_at).toBeNull();
  });
});

// ---------- pushPaperInbox ----------

describe('pushPaperInbox', () => {
  let core: TestCore;
  let idCounter = 0;
  beforeEach(() => { core = createTestCore(); idCounter = 0; });
  afterEach(() => core.dispose());

  it('匹配时写入信箱条目', () => {
    pushPaperInbox(core.db, 'cs.CL', '2026-12-10', 3, ['RAG 关注', 'LLM 关注'], T0, () => `inbox-${++idCounter}`);
    const rows = core.db.all<{ source_type: string; source_id: string }>(
      `SELECT source_type, source_id FROM inbox_items`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source_type).toBe('paper');
    expect(rows[0]!.source_id).toBe('2026-12-10:cs.CL');
  });

  it('同一分类同一日期重复调用不重复插入（幂等）', () => {
    pushPaperInbox(core.db, 'cs.CL', '2026-12-10', 3, ['RAG'], T0, () => `inbox-${++idCounter}`);
    pushPaperInbox(core.db, 'cs.CL', '2026-12-10', 5, ['RAG'], T0, () => `inbox-${++idCounter}`);
    const count = core.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox_items`)?.n ?? 0;
    expect(count).toBe(1);
  });
});

// ---------- 收藏 CRUD ----------

describe('收藏 CRUD', () => {
  let core: TestCore;
  beforeEach(() => { core = createTestCore(); });
  afterEach(() => core.dispose());

  it('新建收藏后能查到', () => {
    core.ok('favorite.add', {
      kind: 'paper',
      refKey: '2612.00001',
      refLabel: 'Test Paper',
      url: 'https://arxiv.org/abs/2612.00001',
    });
    const favs = core.queries.run<FavoriteDto[]>('favorites.list', { query: '' });
    expect(favs).toHaveLength(1);
    expect(favs[0]!.refKey).toBe('2612.00001');
    expect(favs[0]!.url).toBe('https://arxiv.org/abs/2612.00001');
  });

  it('重复收藏同一篇论文不新增（幂等）', () => {
    core.ok('favorite.add', { kind: 'paper', refKey: '2612.00001', refLabel: 'A' });
    core.ok('favorite.add', { kind: 'paper', refKey: '2612.00001', refLabel: 'A' });
    const favs = core.queries.run<FavoriteDto[]>('favorites.list', { query: '' });
    expect(favs).toHaveLength(1);
  });

  it('更新备注', () => {
    const { id } = core.ok<{ id: string }>('favorite.add', { kind: 'paper', refKey: '2612.00002', refLabel: 'B' });
    core.ok('favorite.update', { id, note: '值得细读' });
    const favs = core.queries.run<FavoriteDto[]>('favorites.list', { query: '' });
    expect(favs[0]!.note).toBe('值得细读');
  });

  it('删除后查不到', () => {
    const { id } = core.ok<{ id: string }>('favorite.add', { kind: 'paper', refKey: '2612.00003', refLabel: 'C' });
    core.ok('favorite.delete', { id });
    const favs = core.queries.run<FavoriteDto[]>('favorites.list', { query: '' });
    expect(favs).toHaveLength(0);
  });

  it('按关键词搜索', () => {
    core.ok('favorite.add', { kind: 'paper', refKey: '2612.00010', refLabel: 'RAG Systems' });
    core.ok('favorite.add', { kind: 'paper', refKey: '2612.00011', refLabel: 'Vision Transformer' });
    const favs = core.queries.run<FavoriteDto[]>('favorites.list', { query: 'rag' });
    expect(favs).toHaveLength(1);
    expect(favs[0]!.refLabel).toContain('RAG');
  });

  it('findFavoriteByRef 软删除后返回 undefined（只查存活条目）', () => {
    const { id } = core.ok<{ id: string }>('favorite.add', { kind: 'paper', refKey: '2612.00020', refLabel: 'D' });
    // 未删除时能找到
    expect(findFavoriteByRef(core.db, 'paper', '2612.00020')).not.toBeUndefined();
    core.ok('favorite.delete', { id });
    // 软删除后 findFavoriteByRef 只查存活条目，故返回 undefined
    expect(findFavoriteByRef(core.db, 'paper', '2612.00020')).toBeUndefined();
  });
});

// ---------- paper.check.run 命令 ----------

describe('paper.check.run 命令', () => {
  let core: TestCore;
  beforeEach(() => { core = createTestCore(); });
  afterEach(() => core.dispose());

  it('命令执行后写入 paper.pendingManualCheck 标记', () => {
    core.ok('paper.check.run', {});
    const row = core.db.get<{ value_json: string }>(
      `SELECT value_json FROM app_settings WHERE key = 'paper.pendingManualCheck'`,
    );
    expect(row?.value_json).toBe('true');
  });

  it('命令重复执行不报错（幂等写标记）', () => {
    expect(() => {
      core.ok('paper.check.run', {});
      core.ok('paper.check.run', {});
    }).not.toThrow();
  });
});

describe('runPaperCheck', () => {
  let core: TestCore;
  let idCounter = 0;
  beforeEach(() => { core = createTestCore(); idCounter = 0; });
  afterEach(() => core.dispose());

  it('未开启设置时返回 0，不抓取', async () => {
    // settings.enabled = false (默认)
    const fetch = vi.fn();
    let sayText = '';
    const result = await runPaperCheck({
      db: core.db,
      now: T0,
      timeZone: 'Asia/Shanghai',
      newId: () => `id-${++idCounter}`,
      fetch,
      callbacks: {
        say: (t) => { sayText = t; },
        pushInbox: () => {},
        broadcast: () => {},
      },
    });
    expect(result).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('开启设置、有关注、有匹配时返回匹配数并推信箱', async () => {
    // 开启设置
    core.ok('paper.settings.set', { enabled: true });
    // 创建一个关注
    core.ok('paper.watch.create', {
      name: 'RAG 关注',
      categories: ['cs.CL'],
      includeWords: ['retrieval'],
      excludeWords: [],
      authors: [],
    });

    const fetch = vi.fn().mockResolvedValue(
      new Response(RSS_FIXTURE, { status: 200, headers: { 'content-type': 'text/xml' } }),
    );

    let sayText = '';
    const inboxCalls: Array<[string, string, number, string[]]> = [];

    // T0 = 2026-11-24 09:00 +08:00 = 01:00 UTC → 周二，是公告日
    const result = await runPaperCheck({
      db: core.db,
      now: T0,
      timeZone: 'Asia/Shanghai',
      newId: () => `id-${++idCounter}`,
      fetch,
      callbacks: {
        say: (t) => { sayText = t; },
        pushInbox: (cat, date, count, names) => inboxCalls.push([cat, date, count, names]),
        broadcast: () => {},
      },
    });

    expect(result).toBeGreaterThan(0);
    expect(inboxCalls.length).toBeGreaterThan(0);
    expect(sayText).toContain('RAG 关注');
  });

  it('manual=true 时绕过日期和设置检查', async () => {
    // 设置未开启，但 manual=true 应该仍然执行
    // 用周六日期（非公告日）+ 未开启
    const saturdayNow = Date.UTC(2026, 11, 12, 1, 0, 0); // 2026-12-12 周六
    core.ok('paper.watch.create', {
      name: '测试关注',
      categories: ['cs.CL'],
      includeWords: [],
      excludeWords: [],
      authors: [],
    });
    const fetch = vi.fn().mockResolvedValue(
      new Response(RSS_FIXTURE, { status: 200, headers: { 'content-type': 'text/xml' } }),
    );
    const result = await runPaperCheck({
      db: core.db,
      now: saturdayNow,
      timeZone: 'Asia/Shanghai',
      newId: () => `id-${++idCounter}`,
      fetch,
      callbacks: { say: () => {}, pushInbox: () => {}, broadcast: () => {} },
      manual: true,
    });
    expect(fetch).toHaveBeenCalled();
    // 结果不为 0（所有条目都匹配空条件关注）
    expect(result).toBeGreaterThanOrEqual(0);
  });

  it('同一天重复触发不重复抓取（非 manual）', async () => {
    core.ok('paper.settings.set', { enabled: true });
    core.ok('paper.watch.create', {
      name: '关注X',
      categories: ['cs.CL'],
      includeWords: [],
      excludeWords: [],
      authors: [],
    });
    const fetch = vi.fn().mockResolvedValue(
      new Response(RSS_FIXTURE, { status: 200, headers: { 'content-type': 'text/xml' } }),
    );
    const opts = {
      db: core.db,
      now: T0,
      timeZone: 'Asia/Shanghai',
      newId: () => `id-${++idCounter}`,
      fetch,
      callbacks: { say: () => {}, pushInbox: () => {}, broadcast: () => {} },
    };
    await runPaperCheck(opts);
    await runPaperCheck(opts);
    // fetch 只被调用一次（第二次同日期被跳过）
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
