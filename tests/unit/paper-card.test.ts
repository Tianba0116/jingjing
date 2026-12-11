// 桌面上的“今天的论文”：每篇的状态、卡片上放哪几篇、小签、少存、卡片开着时早上只说一句。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BubbleChannel } from '../../src/main/application/presenter';
import { ProactiveRunner } from '../../src/main/conversation/proactive-runner';
import { ProactiveHost } from '../../src/main/desktop/proactive-host';
import { runPaperCheck } from '../../src/main/domains/paper-check';
import { papersCardLine, readDigest, saveDigest } from '../../src/main/domains/paper-digest';
import { paperUrl, readingKey, upsertEntry } from '../../src/main/domains/papers';
import type { ProactiveSignals } from '../../src/main/domains/proactive';
import type { PaperSource, RssEntry } from '../../src/main/reading/arxiv';
import { CARD_PICKS, type PaperCardDto, type PaperDayDto, type PaperDigestDto, type WatchDto, type WatchPreviewDto } from '../../src/shared/contracts/papers';
import type { BubbleItem, InboxItemDto } from '../../src/shared/contracts/reminders';
import { papersTag } from '../../src/shared/desk-tags';
import { ManualClock } from '../../src/main/application/clock';
import { createTestCore as createCore, T0, type TestCore } from '../helpers/core';

/** 上海 11 月 25 日 09:00（周三）：最近一次公告是 11 月 24 日的（前一天下午出来的） */
const C0 = T0 + 24 * 60 * 60_000;
const createTestCore = (): TestCore => createCore(undefined, new ManualClock(C0));

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const DATE = '2026-11-24';

function entry(id: string, title: string, options: Partial<RssEntry> = {}): RssEntry {
  return {
    arxivId: id,
    announceDate: DATE,
    announceType: 'new',
    category: 'cs.CL',
    title,
    authors: ['Ada'],
    primaryCategory: 'cs.CL',
    abstract: null,
    url: `https://arxiv.org/abs/${id}`,
    publishedAt: null,
    ...options,
  };
}

class FakeBubble implements BubbleChannel {
  items: BubbleItem[] = [];
  show(items: BubbleItem[]): void {
    this.items = items;
  }
  hide(): void {
    this.items = [];
  }
  get visibleIds(): string[] {
    return this.items.map((i) => i.inboxId);
  }
}

let n = 0;
const newId = (): string => `c-${++n}`;

/** 七篇和“检索”有关：标题里命中的五篇在前（编号大的先），只在摘要里命中的两篇在后；另有一篇无关的 */
function seed(core: TestCore): void {
  core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL'], includeWords: ['retrieval'] });
  for (let i = 1; i <= 5; i++) upsertEntry(core.db, entry(`2611.0000${i}`, `Retrieval paper ${i}`), C0);
  upsertEntry(core.db, entry('2611.00006', 'Abstract only A', { abstract: 'we study retrieval' }), C0);
  upsertEntry(core.db, entry('2611.00007', 'Abstract only B', { abstract: 'about retrieval too' }), C0);
  upsertEntry(core.db, entry('2611.00009', 'Unrelated vision paper', { abstract: 'pixels', authors: ['Bob'] }), C0);
  core.db.transaction(() => saveDigest(core.db, DATE, C0, newId));
}

describe('每篇论文的状态', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    seed(core);
  });
  afterEach(() => core.dispose());

  const day = (): PaperDayDto => core.queries.run<PaperDayDto>('paper.day', { date: DATE });
  const paper = (id: string) => day().papers.find((p) => p.arxivId === id);

  it('收藏：标题和链接来自本机记录；再收藏一次不重复', () => {
    core.ok('paper.save', { arxivId: '2611.00001' });
    core.ok('paper.save', { arxivId: '2611.00001' });
    expect(paper('2611.00001')).toMatchObject({ saved: true, mark: null });
    const favs = core.queries.run<Array<{ refKey: string; refLabel: string; url: string | null }>>('favorites.list', {});
    expect(favs).toEqual([expect.objectContaining({ refKey: '2611.00001', refLabel: 'Retrieval paper 1', url: 'https://arxiv.org/abs/2611.00001' })]);
  });

  it('交给她读：进阅读清单（和喂 arXiv 链接是同一份），第二次说之前就有了', () => {
    const first = core.ok<{ itemId: string; existed: boolean; title: string }>('paper.read', { arxivId: '2611.00002' });
    expect(first).toMatchObject({ existed: false, title: 'Retrieval paper 2' });
    expect(core.db.get<{ dedupe_key: string }>('SELECT dedupe_key FROM content_items WHERE id = ?', first.itemId)?.dedupe_key).toBe(
      readingKey('2611.00002'),
    );
    expect(core.db.get<{ state: string }>('SELECT state FROM reading_jobs WHERE item_id = ?', first.itemId)?.state).toBe('queued');
    expect(core.ok<{ existed: boolean }>('paper.read', { arxivId: '2611.00002' }).existed).toBe(true);
    expect(paper('2611.00002')?.readingId).toBe(first.itemId);
  });

  it('看过、不看了可以恢复；看过不会盖掉不看了', () => {
    core.ok('paper.mark', { arxivId: '2611.00003', mark: 'dismissed' });
    core.ok('paper.mark', { arxivId: '2611.00003', mark: 'seen' });
    expect(paper('2611.00003')?.mark).toBe('dismissed');
    core.ok('paper.mark', { arxivId: '2611.00003', mark: null });
    expect(paper('2611.00003')?.mark).toBeNull();
    core.ok('paper.mark', { arxivId: '2611.00003', mark: 'seen' });
    expect(paper('2611.00003')).toMatchObject({ mark: 'seen', seenAt: expect.any(Number) });
  });

  it('本机没有记录的论文：收藏、交给她读都不做，也不给打开的地址', () => {
    expect(core.commands.run('paper.save', { arxivId: '2612.99999' }, { operationId: 'op-x1', origin: 'ui' })).toMatchObject({ ok: false });
    expect(core.commands.run('paper.read', { arxivId: '2612.99999' }, { operationId: 'op-x2', origin: 'ui' })).toMatchObject({ ok: false });
    expect(paperUrl(core.db, '2612.99999', false)).toBeNull();
    expect(paperUrl(core.db, '2611.00001', true)).toBe('https://arxiv.org/pdf/2611.00001');
  });

  it('论文页：只列和关注有关的，按卡片的顺序，带上为什么排在前面', () => {
    const d = day();
    expect(d).toMatchObject({ matched: 7, total: 8 });
    expect(d.papers.map((p) => p.arxivId)).toEqual([
      '2611.00005',
      '2611.00004',
      '2611.00003',
      '2611.00002',
      '2611.00001',
      '2611.00007',
      '2611.00006',
    ]);
    expect(d.papers[0]?.why).toBe('标题里有“retrieval”（检索）');
    expect(d.papers[6]?.why).toBe('摘要里有“retrieval”（检索）');
  });
});

describe('卡片上放哪几篇', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore(); // 上海 11 月 25 日 09:00（周三）
    seed(core);
  });
  afterEach(() => core.dispose());

  const card = (): PaperCardDto => core.queries.run<PaperCardDto>('paper.card', {});

  it(`最相关的 ${CARD_PICKS} 篇，其余的算“还有几篇”；刚到的没读过`, () => {
    const c = card();
    expect(c).toMatchObject({ enabled: false, hasWatches: true, announceDate: DATE, matched: 7, remaining: 2, weekend: false, unread: true });
    expect(c.items.map((p) => p.arxivId)).toEqual(['2611.00005', '2611.00004', '2611.00003', '2611.00002', '2611.00001']);
  });

  it('处理过的拿下来，后面的顶上；处理的方式分别计数，每篇只算一次', () => {
    core.ok('paper.save', { arxivId: '2611.00005' });
    core.ok('paper.mark', { arxivId: '2611.00005', mark: 'seen' });
    core.ok('paper.read', { arxivId: '2611.00004' });
    core.ok('paper.mark', { arxivId: '2611.00003', mark: 'dismissed' });
    const c = card();
    expect(c.items.map((p) => p.arxivId)).toEqual(['2611.00002', '2611.00001', '2611.00007', '2611.00006']);
    expect(c.remaining).toBe(0);
    expect(c.done).toEqual({ saved: 1, reading: 1, seen: 0, dismissed: 1 });
  });

  it('全处理完：没有可放的，篇数还在；恢复一篇又放回来', () => {
    for (const p of card().items.concat()) core.ok('paper.mark', { arxivId: p.arxivId, mark: 'seen' });
    for (const p of card().items.concat()) core.ok('paper.mark', { arxivId: p.arxivId, mark: 'seen' });
    expect(card()).toMatchObject({ items: [], remaining: 0, matched: 7, done: { seen: 7 } });
    core.ok('paper.mark', { arxivId: '2611.00006', mark: null });
    expect(card().items.map((p) => p.arxivId)).toEqual(['2611.00006']);
  });

  it('展开卡片记为已读：信箱里那一条就是这一天的', () => {
    const c = card();
    core.ok('inbox.markRead', { ids: [c.inboxItemId] });
    expect(card().unread).toBe(false);
  });

  it('今天的还没查到：仍然放上一次的，状态说在等；周末放周五的', () => {
    core.clock.set(C0 + 24 * 60 * MIN); // 11 月 25 日的公告已经发布，还没查
    expect(card()).toMatchObject({ announceDate: DATE, matched: 7 });
    core.clock.set(Date.UTC(2026, 10, 29, 4, 0)); // 上海 11 月 29 日周日中午
    expect(card().weekend).toBe(true);
  });

  it('没有关注：什么都不放', () => {
    const other = createTestCore();
    expect(other.queries.run<PaperCardDto>('paper.card', {})).toMatchObject({ hasWatches: false, announceDate: null, items: [] });
    other.dispose();
  });
});

describe('论文卡片折起来的小签', () => {
  const base: PaperCardDto = {
    enabled: true,
    hasWatches: true,
    announceDate: DATE,
    status: null,
    weekend: false,
    matched: 7,
    items: [],
    remaining: 0,
    done: { saved: 0, reading: 0, seen: 0, dismissed: 0 },
    inboxItemId: 'i1',
    unread: false,
  };
  const items = (k: number): PaperCardDto['items'] =>
    Array.from({ length: k }, (_, i) => ({
      arxivId: `2611.0000${i}`,
      announceDate: DATE,
      announceType: 'new' as const,
      category: 'cs.CL',
      title: 't',
      authors: [],
      primaryCategory: null,
      abstract: null,
      url: '',
      publishedAt: null,
      matchedWatches: [],
      matchedWords: [],
      seenAt: null,
      why: '',
      saved: false,
      readingId: null,
      mark: null,
    }));

  it('还有几篇没处理；刚到、还没展开看过时亮起来', () => {
    expect(papersTag({ ...base, items: items(5), remaining: 2, unread: true })).toMatchObject({ text: '论文 7', tone: 'active' });
    expect(papersTag({ ...base, items: items(3) })).toMatchObject({ text: '论文 3', tone: 'calm' });
  });

  it('都处理过了是 ✓；在等 arXiv 是 …；没有关注就只写“论文”', () => {
    expect(papersTag(base).text).toBe('论文 ✓');
    const waiting = { announceDate: '2026-11-25', state: 'waiting' as const, attempts: 1, nextAt: C0, problem: null, updatedAt: C0, updatesAt: C0 };
    expect(papersTag({ ...base, status: waiting }).text).toBe('论文 …');
    expect(papersTag({ ...base, hasWatches: false }).text).toBe('论文');
    expect(papersTag({ ...base, matched: 0 }).text).toBe('论文 0');
  });
});

describe('少存：查完之后，之前公告里和关注无关的只留编号和标题', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.ok('paper.settings.set', { enabled: true });
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL'], includeWords: ['retrieval'] });
  });
  afterEach(() => core.dispose());

  it('无关的变瘦，有关的和这一次的不动；篇数照旧', async () => {
    const old = '2026-11-23';
    upsertEntry(core.db, entry('2611.10001', 'Old retrieval', { announceDate: old, abstract: 'keep me', authors: ['A'] }), C0);
    upsertEntry(core.db, entry('2611.10002', 'Old vision', { announceDate: old, abstract: 'drop me', authors: ['B'] }), C0);
    const source: PaperSource = {
      id: 'fake',
      fetchAnnouncement: async () => ({ date: DATE, entries: [entry('2611.20001', 'New vision', { abstract: 'today', authors: ['C'] })], source: 'list' }),
    };
    await runPaperCheck({ db: core.db, now: () => core.clock.now(), newId, source, callbacks: { changed: vi.fn() } });
    const row = (id: string) => core.db.get<{ abstract: string | null; authors: string; title: string }>('SELECT abstract, authors, title FROM paper_entries WHERE arxiv_id = ?', id);
    expect(row('2611.10001')).toMatchObject({ abstract: 'keep me', authors: '["A"]' });
    expect(row('2611.10002')).toMatchObject({ abstract: null, authors: '[]', title: 'Old vision' });
    expect(row('2611.20001')).toMatchObject({ abstract: 'today' });
    expect(core.queries.run<PaperDayDto>('paper.day', { date: old }).total).toBe(2);
  });
});

describe('卡片开着时，早上她只说一句', () => {
  let core: TestCore;
  let bubble: FakeBubble;
  const announce = vi.fn<(digest: PaperDigestDto) => void>();
  let cardOn = true;
  const signals: Omit<ProactiveSignals, 'startedAt'> = {
    locked: false,
    asleep: false,
    focusing: false,
    quietMode: false,
    petVisible: true,
    fullscreen: false,
    typing: false,
    idleMs: 10_000,
    bubbleVisible: false,
  };
  const host = (): ProactiveHost =>
    new ProactiveHost({
      db: core.db,
      clock: core.clock,
      settings: core.settings,
      commands: core.commands,
      runner: new ProactiveRunner({ db: core.db, clock: core.clock, queries: core.queries, newId, timeZone: TZ }),
      bubble,
      timeZone: TZ,
      newId,
      signals: () => signals,
      model: () => null,
      onInboxChanged: () => {},
      papersCard: { on: () => cardOn, announce },
    });

  beforeEach(() => {
    core = createTestCore();
    seed(core);
    bubble = new FakeBubble();
    announce.mockReset();
    cardOn = true;
    core.clock.set(C0 + 30 * MIN);
    core.ok('proactive.setLevel', { level: 'off' });
  });
  afterEach(() => core.dispose());

  it('不弹气泡，记为送到卡片上；信箱里那条等你展开卡片才算读了', async () => {
    await host().tick();
    expect(bubble.items).toEqual([]);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(papersCardLine(announce.mock.calls[0]![0])).toBe('今天有 7 篇和“检索”有关的新论文，最相关的放在卡片上啦');
    expect(readDigest(core.db, DATE)?.deliveredVia).toBe('card');
    const inbox = core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.category === 'paper');
    expect(inbox?.status).toBe('unread');
  });

  it('卡片关着：照旧用气泡', async () => {
    cardOn = false;
    await host().tick();
    expect(announce).not.toHaveBeenCalled();
    expect(bubble.items[0]?.kind).toBe('papers');
  });

  it('关注不止一个时这样说', () => {
    expect(papersCardLine({ announceDate: DATE, matched: 3, top: [], watchNames: ['检索', '智能体'] })).toBe(
      '今天有 3 篇和“检索”等关注有关的新论文，最相关的放在卡片上啦',
    );
  });
});

describe('加关注、改关注', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    seed(core);
  });
  afterEach(() => core.dispose());

  const preview = (draft: Partial<{ categories: string[]; includeWords: string[]; excludeWords: string[]; authors: string[] }>): WatchPreviewDto =>
    core.queries.run<WatchPreviewDto>('paper.watch.preview', { categories: ['cs.CL'], includeWords: [], excludeWords: [], authors: [], ...draft });

  it('预览：按本机最近一次公告算会命中几篇、最相关的几篇，和真正查到时同一个顺序', () => {
    const p = preview({ includeWords: ['retrieval'] });
    expect(p).toMatchObject({ announceDate: DATE, total: 8, matched: 7, unchecked: [] });
    expect(p.top.map((t) => t.arxivId)).toEqual(['2611.00005', '2611.00004', '2611.00003', '2611.00002', '2611.00001']);
    expect(p.top[0]?.why).toBe('标题里有“retrieval”');
  });

  it('关键词是短语：整个出现才算；排除词去掉命中的', () => {
    expect(preview({ includeWords: ['retrieval paper'] }).matched).toBe(5);
    expect(preview({ includeWords: ['paper retrieval'] }).matched).toBe(0);
    // 连字符和空格算一样
    upsertEntry(core.db, entry('2611.00010', 'Retrieval-Augmented Generation at Scale'), C0);
    expect(preview({ includeWords: ['retrieval augmented generation'] }).top.map((t) => t.arxivId)).toEqual(['2611.00010']);
    expect(preview({ includeWords: ['Retrieval-augmented'] }).matched).toBe(1);
    expect(preview({ excludeWords: ['vision'] }).matched).toBe(8);
  });

  it('还没查过的分类写明；本机一次公告都没有时也能预览', () => {
    expect(preview({ categories: ['cs.CL', 'cs.RO'] }).unchecked).toEqual(['cs.RO']);
    const empty = createTestCore();
    expect(empty.queries.run<WatchPreviewDto>('paper.watch.preview', { categories: ['cs.CV'], includeWords: [], excludeWords: [], authors: [] })).toEqual({
      announceDate: null,
      total: 0,
      matched: 0,
      top: [],
      unchecked: ['cs.CV'],
    });
    empty.dispose();
  });

  it('只能选列表里的分类', () => {
    expect(core.commands.run('paper.watch.create', { name: 'x', categories: ['cs.CL/../x'] }, { operationId: 'op-bad-category', origin: 'ui' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    core.ok('paper.watch.create', { name: 'y', categories: ['quant-ph', 'physics.comp-ph'] });
  });

  it('删除后可以撤销', () => {
    const watch = core.queries.run<WatchDto[]>('paper.watches', {})[0]!;
    core.ok('paper.watch.delete', { id: watch.id, revision: watch.revision });
    expect(core.queries.run<WatchDto[]>('paper.watches', {})).toEqual([]);
    core.ok('paper.watch.restore', { id: watch.id });
    expect(core.queries.run<WatchDto[]>('paper.watches', {}).map((w) => w.name)).toEqual(['检索']);
  });
});
