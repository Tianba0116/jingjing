// 每天早上的论文：以公告日为准的检查和再看、列表页解析、本地排序、并进简报、在间隙里用气泡送出。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BubbleChannel } from '../../src/main/application/presenter';
import { ProactiveRunner } from '../../src/main/conversation/proactive-runner';
import { ProactiveHost } from '../../src/main/desktop/proactive-host';
import { maybeCreateBrief } from '../../src/main/domains/brief';
import { MAX_ATTEMPTS, RETRY_INTERVAL_MS, legacyProblem, paperCheckJob, readCheckState, runPaperCheck } from '../../src/main/domains/paper-check';
import { computeDigest, pickTop, readDigest, readyDigest, saveDigest } from '../../src/main/domains/paper-digest';
import { readPaperSettings, upsertCheck, upsertEntry } from '../../src/main/domains/papers';
import type { ProactiveSignals } from '../../src/main/domains/proactive';
import { bubbleItemById } from '../../src/main/domains/reminders';
import {
  ArxivFetcher,
  announcementTime,
  arxivAnnounceDate,
  nextAnnounceDate,
  PaperFetchError,
  parseListing,
  type Announcement,
  type PaperSource,
  type RssEntry,
} from '../../src/main/reading/arxiv';
import type { PaperCheckStatus, PaperDayDto } from '../../src/shared/contracts/papers';
import type { BubbleItem, InboxItemDto } from '../../src/shared/contracts/reminders';
import { ManualClock } from '../../src/main/application/clock';
import { createTestCore, T0, type TestCore } from '../helpers/core';

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 60 * MIN;

// ---------- 公告日 ----------

describe('arXiv 的公告日', () => {
  it('页面在公告日美东 0:20 前后换成这一天的（冬令时、夏令时都对）', () => {
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 11, 1, 0))).toBe('2026-12-10'); // 周四 20:00 EST，上海周五 09:00：页面上还是周四的
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 11, 5, 19))).toBe('2026-12-10'); // 周五 00:19 EST
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 11, 5, 20))).toBe('2026-12-11'); // 周五 00:20 EST，上海 13:20
    expect(arxivAnnounceDate(Date.UTC(2026, 6, 9, 4, 19))).toBe('2026-07-08'); // 周四 00:19 EDT
    expect(arxivAnnounceDate(Date.UTC(2026, 6, 9, 4, 20))).toBe('2026-07-09'); // 周四 00:20 EDT，上海 12:20
  });

  it('周五 0:20 到周一 0:20 之间，最近一次是周五的', () => {
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 12, 2, 0))).toBe('2026-12-11'); // 周五 21:00 EST
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 13, 12, 0))).toBe('2026-12-11'); // 周日上午
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 14, 1, 0))).toBe('2026-12-11'); // 周日 20:00 EST，上海周一 09:00
    expect(arxivAnnounceDate(Date.UTC(2026, 11, 14, 5, 20))).toBe('2026-12-14'); // 周一 00:20 EST
  });

  it('页面什么时候换成这一天的，下一次公告', () => {
    expect(announcementTime('2026-12-14')).toBe(Date.UTC(2026, 11, 14, 5, 20));
    expect(announcementTime('2026-07-09')).toBe(Date.UTC(2026, 6, 9, 4, 20));
    expect(arxivAnnounceDate(announcementTime('2026-12-14'))).toBe('2026-12-14');
    expect(nextAnnounceDate('2026-12-10')).toBe('2026-12-11');
    expect(nextAnnounceDate('2026-12-11')).toBe('2026-12-14');
  });
});

// ---------- 列表页 ----------

function dd(title: string, primary: string, abstract: string, authors = ['Ada Lovelace', 'Alan Turing']): string {
  return `<dd>
      <div class='meta'>
        <div class='list-title mathjax'><span class='descriptor'>Title:</span>
          ${title}
        </div>
        <div class='list-authors'>${authors.map((a) => `<a href="https://arxiv.org/search/cs?searchtype=author&amp;query=x">${a}</a>`).join(', ')}</div>
        <div class='list-subjects'><span class='descriptor'>Subjects:</span>
          <span class="primary-subject">Something (${primary})</span>; Other (cs.AI)
        </div>
        <p class='mathjax'>
          ${abstract}
        </p>
      </div>
    </dd>`;
}

function dt(id: string): string {
  return `<dt>
      <a name='item1'>[1]</a>
      <a href ="/abs/${id}" title="Abstract" id="${id}">
        arXiv:${id}
      </a>
      [<a href="/pdf/${id}" title="Download PDF">pdf</a>]
    </dt>`;
}

const LISTING = `<html><body>
<h3>Showing new listings for Friday, 11 December 2026</h3>
<dl id='articles'>
<h3>New submissions (showing 2 of 2 entries)</h3>
${dt('2612.20001')}
${dd('Retrieval &amp; Reasoning with &#34;Long&#34; Context', 'cs.CL', 'We study <b>retrieval</b> augmented generation &lt;RAG&gt;.')}
${dt('2612.20002')}
${dd('A Survey of Diffusion', 'cs.CL', 'Images.')}
</dl>
<dl id='articles'>
<h3>Cross submissions (showing 1 of 1 entries)</h3>
${dt('2612.10003')}
${dd('Graph Retrieval for Agents', 'cs.LG', 'Cross-listed.')}
</dl>
<dl id='articles'>
<h3>Replacement submissions (showing 2 of 2 entries)</h3>
${dt('2601.00004')}
${dd('Old Paper Revised', 'cs.CL', 'Fixed a typo.')}
${dt('hep-th/0601005')}
${dd('Strings', 'hep-th', 'Old style id.')}
</dl>
</body></html>`;

describe('arXiv 新论文列表页', () => {
  it('读出公告日和三段里的每一条', () => {
    const { date, entries, source } = parseListing(LISTING, 'cs.CL');
    expect(source).toBe('list');
    expect(date).toBe('2026-12-11');
    expect(entries.map((e) => [e.arxivId, e.announceType])).toEqual([
      ['2612.20001', 'new'],
      ['2612.20002', 'new'],
      ['2612.10003', 'cross'],
      ['2601.00004', 'replace'],
      ['hep-th/0601005', 'replace-cross'],
    ]);
    const first = entries[0]!;
    expect(first.title).toBe('Retrieval & Reasoning with "Long" Context');
    expect(first.abstract).toBe('We study retrieval augmented generation <RAG>.');
    expect(first.authors).toEqual(['Ada Lovelace', 'Alan Turing']);
    expect(first.primaryCategory).toBe('cs.CL');
    expect(first.url).toBe('https://arxiv.org/abs/2612.20001');
  });

  it('读不出公告日时不给条目', () => {
    expect(parseListing('<html>维护中</html>', 'cs.CL')).toEqual({ date: null, entries: [], source: 'list' });
  });
});

const RSS = `<?xml version='1.0' encoding='UTF-8'?>
<rss version="2.0"><channel>
<title>cs.CL updates on arXiv.org</title>
<pubDate>Thu, 10 Dec 2026 00:00:00 -0500</pubDate>
<item><title>Old &amp; Gold</title><link>https://arxiv.org/abs/2612.10001</link>
<description>arXiv:2612.10001v1 Announce Type: new
Abstract: Something.</description><arxiv:announce_type>new</arxiv:announce_type><dc:creator>A, B</dc:creator></item>
</channel></rss>`;

describe('先读列表页，读不出来时退回 RSS', () => {
  const page = (body: string, status = 200): Response => new Response(body, { status });

  it('列表页可以读：只请求一次，带着页面上的公告日', async () => {
    const fetch = vi.fn().mockResolvedValue(page(LISTING));
    const fetcher = new ArxivFetcher({ fetch, sleep: async () => {} });
    const result = await fetcher.fetchAnnouncement('cs.CL');
    expect(result).toMatchObject({ source: 'list', date: '2026-12-11' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://arxiv.org/list/cs.CL/new?skip=0&show=2000');
  });

  it('列表页失败或读不出公告日：用 RSS，公告日来自频道的 pubDate', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(page('', 503)).mockResolvedValueOnce(page(RSS));
    const fetcher = new ArxivFetcher({ fetch, sleep: async () => {} });
    const result = await fetcher.fetchAnnouncement('cs.CL');
    expect(result).toMatchObject({ source: 'rss', date: '2026-12-10' });
    expect(result.entries[0]).toMatchObject({ arxivId: '2612.10001', title: 'Old & Gold', announceDate: '2026-12-10' });

    const fetch2 = vi.fn().mockResolvedValueOnce(page('<html>改版了</html>')).mockResolvedValueOnce(page(RSS));
    expect(await new ArxivFetcher({ fetch: fetch2, sleep: async () => {} }).fetchAnnouncement('cs.CL')).toMatchObject({ source: 'rss' });
  });

  it('两边都失败：报列表页的错', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(page('', 503)).mockResolvedValueOnce(page('', 500));
    await expect(new ArxivFetcher({ fetch, sleep: async () => {} }).fetchAnnouncement('cs.CL')).rejects.toThrow('503');
  });

  it('出错时分清是哪种：连不上、太久没回应、被拒绝、太频繁、arXiv 出错、没有这个分类', async () => {
    const kindOf = async (reply: () => Promise<Response>): Promise<unknown> => {
      const fetch = vi.fn().mockImplementation(reply);
      return new ArxivFetcher({ fetch, sleep: async () => {} }).fetchListing('cs.CL').catch((err: unknown) => (err instanceof PaperFetchError ? [err.kind, err.detail] : err));
    };
    expect(await kindOf(() => Promise.reject(new TypeError('net::ERR_NAME_NOT_RESOLVED')))).toEqual(['offline', '列表页：net::ERR_NAME_NOT_RESOLVED']);
    expect(await kindOf(() => Promise.reject(new DOMException('aborted', 'AbortError')))).toEqual(['timeout', '列表页：30 秒没有回应']);
    expect(await kindOf(async () => page('', 403))).toEqual(['refused', '列表页：HTTP 403']);
    expect(await kindOf(async () => page('', 429))).toEqual(['rate_limited', '列表页：HTTP 429']);
    expect(await kindOf(async () => page('', 502))).toEqual(['server', '列表页：HTTP 502']);
    expect(await kindOf(async () => page('', 404))).toEqual(['not_found', '列表页：HTTP 404']);
  });

  it('列表页还停在上一次：看看 RSS，RSS 已经换了就用 RSS 的', async () => {
    const newer = RSS.replace('Thu, 10 Dec 2026', 'Fri, 11 Dec 2026');
    const oldListing = LISTING.replace('Friday, 11 December 2026', 'Thursday, 10 December 2026');
    const fetch = vi.fn().mockResolvedValueOnce(page(oldListing)).mockResolvedValueOnce(page(newer));
    const fetcher = new ArxivFetcher({ fetch, sleep: async () => {} });
    expect(await fetcher.fetchAnnouncement('cs.CL', '2026-12-11')).toMatchObject({ source: 'rss', date: '2026-12-11' });
    // RSS 也没换（或者读不了）：仍用列表页的，调用方据此知道还没更新
    const fetch2 = vi.fn().mockResolvedValueOnce(page(oldListing)).mockResolvedValueOnce(page('', 503));
    expect(await new ArxivFetcher({ fetch: fetch2, sleep: async () => {} }).fetchAnnouncement('cs.CL', '2026-12-11')).toMatchObject({ source: 'list', date: '2026-12-10' });
    // 已经是这一天的：不再看 RSS
    const fetch3 = vi.fn().mockResolvedValueOnce(page(LISTING));
    await new ArxivFetcher({ fetch: fetch3, sleep: async () => {} }).fetchAnnouncement('cs.CL', '2026-12-11');
    expect(fetch3).toHaveBeenCalledTimes(1);
  });

  it('两边都拿到了，但都认不出公告日：是“认不出页面”', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(page('<html>改版了</html>')).mockResolvedValueOnce(page('<rss></rss>'));
    await expect(new ArxivFetcher({ fetch, sleep: async () => {} }).fetchAnnouncement('cs.CL')).rejects.toMatchObject({ kind: 'unreadable' });
  });

  it('系统时间往回调过：最多等一个间隔，不会一直等下去', async () => {
    const waits: number[] = [];
    let t = 10 * 24 * 3600_000;
    const fetch = vi.fn().mockImplementation(async () => page(LISTING));
    const fetcher = new ArxivFetcher({ fetch, now: () => t, sleep: async (ms) => void waits.push(ms) });
    await fetcher.fetchListing('cs.CL');
    t -= 3 * 24 * 3600_000;
    await fetcher.fetchListing('cs.LG');
    expect(waits).toEqual([15_100]);
  });

  it('arxiv.org 的页面之间等 15 秒，别的接口 3 秒', async () => {
    const waits: number[] = [];
    let t = 0;
    const fetch = vi.fn().mockImplementation(async (url: string) => page(url.includes('rss') ? RSS : LISTING));
    const fetcher = new ArxivFetcher({ fetch, now: () => t, sleep: async (ms) => void waits.push(ms) });
    await fetcher.fetchListing('cs.CL');
    await fetcher.fetchRss('cs.CL');
    await fetcher.fetchListing('cs.LG');
    await fetcher.fetchRss('cs.LG');
    expect(waits).toEqual([15_100, 3_100]);
  });
});

// ---------- 检查和再看 ----------

function entry(id: string, title: string, options: Partial<RssEntry> = {}): RssEntry {
  return {
    arxivId: id,
    announceDate: '2026-11-24',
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

class FakeSource implements PaperSource {
  readonly id = 'fake';
  calls: string[] = [];
  constructor(public reply: (category: string) => Announcement | Error) {}
  async fetchAnnouncement(category: string): Promise<Announcement> {
    this.calls.push(category);
    const r = this.reply(category);
    if (r instanceof Error) throw r;
    return r;
  }
}

const fresh = (entries: RssEntry[], date = '2026-11-24'): Announcement => ({ date, entries, source: 'list' });
const stale = (): Announcement => ({ date: '2026-11-23', entries: [entry('2611.00001', 'Yesterday')], source: 'list' });

/** 11 月 24 日的页面一般在这时换好：上海 13:20 */
const A0 = announcementTime('2026-11-24');

describe('以公告日为准查，没更新就过一会儿再看', () => {
  let core: TestCore;
  let n = 0;
  const changed = vi.fn();
  beforeEach(() => {
    core = createTestCore(undefined, new ManualClock(A0)); // 美东 11 月 24 日 0:20，页面刚换成这一天的；上海 13:20
    core.ok('paper.settings.set', { enabled: true });
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL', 'cs.LG'], includeWords: ['retrieval'] });
  });
  afterEach(() => core.dispose());

  const run = (source: PaperSource, manual = false) =>
    runPaperCheck({ db: core.db, now: () => core.clock.now(), newId: () => `p-${++n}`, source, callbacks: { changed }, manual });
  const status = (): PaperCheckStatus | null => core.queries.run<PaperCheckStatus | null>('paper.status', {});

  it('没开自动检查时不查', async () => {
    core.ok('paper.settings.set', { enabled: false });
    const source = new FakeSource(() => fresh([]));
    expect(await run(source)).toEqual({ state: 'skipped', matched: 0 });
    expect(source.calls).toEqual([]);
  });

  it('arXiv 还没更新：不算查过，30 分钟后再看；查到以后做好今天的论文', async () => {
    let updated = false;
    const source = new FakeSource((cat) =>
      updated ? fresh(cat === 'cs.CL' ? [entry('2611.11111', 'Retrieval at Scale')] : [entry('2611.11111', 'Retrieval at Scale', { category: 'cs.LG', announceType: 'cross' })]) : stale(),
    );
    expect(await run(source)).toEqual({ state: 'waiting', matched: 0 });
    expect(status()).toMatchObject({
      announceDate: '2026-11-24',
      state: 'waiting',
      attempts: 1,
      nextAt: A0 + RETRY_INTERVAL_MS,
      updatesAt: A0,
      problem: { kind: 'stale', categories: ['cs.CL', 'cs.LG'], pageDate: '2026-11-23', manual: false },
    });
    // 第一个分类还没更新，别的也一样：这一轮不再一个个去试；不到时间不再请求
    expect(source.calls).toEqual(['cs.CL']);
    core.clock.advance(10 * MIN);
    expect(await run(source)).toEqual({ state: 'skipped', matched: 0 });
    expect(source.calls).toHaveLength(1);

    updated = true;
    core.clock.advance(20 * MIN);
    // 同一篇在两个分类里出现，只算一篇
    expect(await run(source)).toEqual({ state: 'done', matched: 1 });
    expect(status()).toMatchObject({ state: 'done', attempts: 2 });
    expect(readDigest(core.db, '2026-11-24')).toMatchObject({ matched: 1, top: [{ arxivId: '2611.11111', why: '标题里有“retrieval”（检索）' }] });
    // 查完以后到下一次公告之前不再查
    expect(await run(source)).toEqual({ state: 'skipped', matched: 0 });
  });

  it('一个分类查到了、另一个还没更新：下次只查没查到的那个', async () => {
    const source = new FakeSource((cat) => (cat === 'cs.CL' ? fresh([entry('2611.22222', 'Retrieval for Code')]) : stale()));
    expect((await run(source)).state).toBe('waiting');
    core.clock.advance(RETRY_INTERVAL_MS);
    source.reply = () => fresh([], '2026-11-24');
    expect(await run(source)).toEqual({ state: 'done', matched: 1 });
    expect(source.calls).toEqual(['cs.CL', 'cs.LG', 'cs.LG']);
  });

  it(`最多看 ${MAX_ATTEMPTS} 次：之后今天不再自动查，写明原因；下一次在下一次公告发布时`, async () => {
    const source = new FakeSource(() => stale());
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect((await run(source)).state).toBe('waiting');
      core.clock.advance(RETRY_INTERVAL_MS);
    }
    expect((await run(source)).state).toBe('gave_up');
    expect(status()).toMatchObject({ state: 'gave_up', attempts: MAX_ATTEMPTS, problem: { kind: 'no_update', pageDate: '2026-11-23' } });
    const day = core.queries.run<PaperDayDto[]>('paper.days', {})[0];
    expect(day?.checks.map((c) => [c.failure, c.failureDetail])).toEqual([
      ['no_update', '页面上还是 2026-11-23 的公告'],
      ['no_update', '页面上还是 2026-11-23 的公告'],
    ]);
    const job = paperCheckJob({ newId: () => 'x', fetch: vi.fn(), callbacks: { changed }, now: () => core.clock.now() }, () => {});
    expect(job.nextDue(core.db)).toBe(announcementTime('2026-11-25'));
  });

  it('连不上 arXiv：记下是哪种原因和原始信息；别的分类这一轮不再试', async () => {
    const source = new FakeSource(() => new PaperFetchError('offline', '列表页：net::ERR_INTERNET_DISCONNECTED'));
    await run(source);
    expect(status()).toMatchObject({
      state: 'waiting',
      problem: { kind: 'offline', categories: ['cs.CL', 'cs.LG'], detail: '列表页：net::ERR_INTERNET_DISCONNECTED', manual: false },
    });
    expect(source.calls).toEqual(['cs.CL']);
    // 后来连上了：原因清掉
    core.clock.advance(RETRY_INTERVAL_MS);
    source.reply = () => fresh([]);
    await run(source);
    expect(status()).toMatchObject({ state: 'done', problem: null });
  });

  it('查完以后又加了新分类的关注：自动查只补新分类', async () => {
    const source = new FakeSource(() => fresh([entry('2611.13131', 'Retrieval One')]));
    expect((await run(source)).state).toBe('done');
    const job = paperCheckJob({ newId: () => 'x', fetch: vi.fn(), callbacks: { changed }, now: () => core.clock.now() }, () => {});
    expect(job.nextDue(core.db)).toBe(announcementTime('2026-11-25'));
    core.ok('paper.watch.create', { name: '智能体', categories: ['cs.MA'], includeWords: ['agent'] });
    expect(job.nextDue(core.db)).toBe(core.clock.now());
    source.calls.length = 0;
    source.reply = () => new PaperFetchError('server', '列表页：HTTP 503');
    expect((await run(source)).state).toBe('waiting');
    expect(source.calls).toEqual(['cs.MA']);
    expect(status()).toMatchObject({ attempts: 1, nextAt: core.clock.now() + RETRY_INTERVAL_MS, problem: { kind: 'server', categories: ['cs.MA'] } });
    core.clock.advance(RETRY_INTERVAL_MS);
    source.reply = () => fresh([entry('2611.14141', 'Agent Two', { category: 'cs.MA' })]);
    expect((await run(source)).state).toBe('done');
    expect(source.calls).toEqual(['cs.MA', 'cs.MA']);
  });

  it('手动补新分类没查到：开着自动查就 30 分钟后再看', async () => {
    await run(new FakeSource(() => fresh([])));
    core.ok('paper.watch.create', { name: '智能体', categories: ['cs.MA'], includeWords: ['agent'] });
    await run(new FakeSource(() => new PaperFetchError('offline', '列表页：net::ERR_INTERNET_DISCONNECTED')), true);
    expect(status()).toMatchObject({ state: 'waiting', nextAt: core.clock.now() + RETRY_INTERVAL_MS, problem: { kind: 'offline', manual: true } });
  });

  it('只是这个分类的问题（没有这个分类、认不出页面）：接着查别的', async () => {
    const source = new FakeSource((cat) => (cat === 'cs.CL' ? new PaperFetchError('not_found', '列表页：HTTP 404') : fresh([entry('2611.12121', 'Retrieval Elsewhere', { category: 'cs.LG' })])));
    expect((await run(source)).state).toBe('waiting');
    expect(source.calls).toEqual(['cs.CL', 'cs.LG']);
    expect(status()?.problem).toMatchObject({ kind: 'not_found', categories: ['cs.CL'], detail: '列表页：HTTP 404' });
  });

  it('不认识的出错也有说法：当作连不上', async () => {
    await run(new FakeSource(() => new Error('socket hang up')));
    expect(status()?.problem).toMatchObject({ kind: 'offline', detail: 'socket hang up' });
  });

  it('以前的版本只记了一句话：认出是哪种原因', () => {
    expect(legacyProblem('arXiv 还没更新')).toMatchObject({ kind: 'stale' });
    expect(legacyProblem('arXiv 今天没有更新，可能是假日')).toMatchObject({ kind: 'no_update' });
    expect(legacyProblem('连不上 arXiv：列表页请求失败：net::ERR_TIMED_OUT')).toMatchObject({ kind: 'offline', detail: '列表页请求失败：net::ERR_TIMED_OUT' });
    expect(legacyProblem(null)).toBeNull();
    core.settings.set('paper.lastCheck', { announceDate: '2026-11-24', state: 'waiting', attempts: 1, nextAt: A0, reason: 'arXiv 还没更新', updatedAt: A0, done: [] });
    expect(status()?.problem).toMatchObject({ kind: 'stale' });
  });

  it('查的时候应用退出了：10 分钟后重新查，已经查到的分类不再查', async () => {
    core.settings.set('paper.lastCheck', { announceDate: '2026-11-24', state: 'checking', attempts: 0, nextAt: null, reason: null, updatedAt: A0, done: [] });
    core.db.transaction(() => upsertCheck(core.db, '2026-11-24', 'cs.CL', { fetchedAt: A0, total: 3, matched: 0, failure: null, failureDetail: null }));
    const source = new FakeSource(() => fresh([]));
    expect((await run(source)).state).toBe('skipped');
    core.clock.advance(11 * MIN);
    expect((await run(source)).state).toBe('done');
    expect(source.calls).toEqual(['cs.LG']);
  });

  it('旧版本只记了日期：当作那天查过', async () => {
    core.settings.set('paper.lastCheck', { date: '2026-11-24' });
    expect(readCheckState(core.db)).toMatchObject({ announceDate: '2026-11-24', state: 'done' });
    expect((await run(new FakeSource(() => fresh([])))).state).toBe('skipped');
  });

  it('打开电脑时补查最近一次公告；周末补周五的', async () => {
    const job = paperCheckJob({ newId: () => 'x', fetch: vi.fn(), callbacks: { changed }, now: () => core.clock.now() }, () => {});
    expect(job.nextDue(core.db)).toBe(A0);
    core.clock.set(Date.UTC(2026, 10, 28, 4, 0)); // 周六中午（上海）
    expect(arxivAnnounceDate(core.clock.now())).toBe('2026-11-27');
    const source = new FakeSource(() => fresh([entry('2611.33333', 'Retrieval Friday')], '2026-11-27'));
    expect(await run(source)).toEqual({ state: 'done', matched: 1 });
  });

  it('之前公告日出现过的不算新', async () => {
    upsertEntry(core.db, { ...entry('2611.44444', 'Retrieval Again'), announceDate: '2026-11-20' }, A0);
    expect((await run(new FakeSource(() => fresh([entry('2611.44444', 'Retrieval Again', { announceType: 'replace' })])))).matched).toBe(0);
    expect(readDigest(core.db, '2026-11-24')).toBeNull();
  });

  it('手动查：不看开关，结果算你已经看到了，不再送；还没更新时写进那天的记录', async () => {
    core.ok('paper.settings.set', { enabled: false });
    const source = new FakeSource((cat) => (cat === 'cs.CL' ? fresh([entry('2611.55555', 'Retrieval Now')]) : stale()));
    expect(await run(source, true)).toMatchObject({ matched: 1 });
    expect(readDigest(core.db, '2026-11-24')?.deliveredVia).toBe('page');
    expect(readyDigest(core.db, core.clock.now(), TZ)).toBeNull();
    const day = core.queries.run<PaperDayDto[]>('paper.days', {})[0];
    expect(day?.checks.find((c) => c.category === 'cs.LG')?.failure).toBe('stale');
    // 顶上的状态也写着这一次手动查的结果；自动查关着，不说“过一会儿再看”
    expect(status()).toMatchObject({ state: 'waiting', nextAt: null, problem: { kind: 'stale', categories: ['cs.LG'], manual: true } });
  });

  it('手动查失败：写进顶上的状态和那一天的记录；开着自动查时，原来的再看时间不变', async () => {
    await run(new FakeSource(() => stale()));
    const before = status();
    core.clock.advance(5 * MIN);
    await run(new FakeSource(() => new PaperFetchError('server', '列表页：HTTP 503')), true);
    expect(status()).toMatchObject({ state: 'waiting', attempts: 1, nextAt: before?.nextAt, updatedAt: A0 + 5 * MIN, problem: { kind: 'server', manual: true } });
    const checks = core.queries.run<PaperDayDto[]>('paper.days', {})[0]?.checks ?? [];
    expect(checks.map((c) => [c.category, c.failure, c.failureDetail])).toEqual([
      ['cs.CL', 'server', '列表页：HTTP 503'],
      ['cs.LG', 'server', '列表页：HTTP 503'],
    ]);
  });

  it('手动查只查还没查到的分类；重查失败不盖掉已经查到的；都查到了就不再联网', async () => {
    const source = new FakeSource((cat) => (cat === 'cs.CL' ? fresh([entry('2611.66666', 'Retrieval Kept')]) : stale()));
    await run(source);
    expect(core.ok<{ started: boolean }>('paper.check.run', {})).toEqual({ announceDate: '2026-11-24', started: true });
    source.calls.length = 0;
    source.reply = () => new PaperFetchError('timeout', '列表页：30 秒没有回应');
    await run(source, true);
    expect(source.calls).toEqual(['cs.LG']);
    const checks = () => core.queries.run<PaperDayDto[]>('paper.days', {})[0]?.checks ?? [];
    expect(checks().find((c) => c.category === 'cs.CL')).toMatchObject({ failure: null, total: 1 });
    source.reply = () => fresh([], '2026-11-24');
    await run(source, true);
    expect(status()).toMatchObject({ state: 'done' });
    expect(core.ok('paper.check.run', {})).toEqual({ announceDate: '2026-11-24', started: false });
  });
});

// ---------- 排序 ----------

describe('最相关的几篇（本地排序）', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const add = (id: string, title: string, options: Partial<RssEntry> = {}): void =>
    upsertEntry(core.db, { ...entry(id, title), ...options }, T0);

  it('标题里命中的在前；命中的关注多的在前；新论文先于跨分类的', () => {
    core.ok('paper.watch.create', { name: '智能体', categories: ['cs.CL'], includeWords: ['agent'] });
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL'], includeWords: ['retrieval'] });
    add('2611.00010', 'Something', { abstract: 'an agent' });
    add('2611.00011', 'Agent Benchmarks', { announceType: 'cross' });
    add('2611.00012', 'Agent Tools');
    add('2611.00013', 'Retrieval Agent');
    const digest = computeDigest(core.db, '2026-11-24');
    expect(digest?.matched).toBe(4);
    expect(digest?.top.map((p) => p.arxivId)).toEqual(['2611.00013', '2611.00012', '2611.00011']);
    expect(digest?.top[0]?.why).toBe('标题里有“agent”（智能体 等 2 个关注）');
    expect(digest?.watchNames).toEqual(['智能体', '检索']);
  });

  it('每个关注先各占一个位置', () => {
    const sorted = [
      { id: 'a1', watchIds: new Set(['A']) },
      { id: 'a2', watchIds: new Set(['A']) },
      { id: 'a3', watchIds: new Set(['A']) },
      { id: 'b1', watchIds: new Set(['B']) },
    ];
    expect(pickTop(sorted, ['A', 'B']).map((c) => c.id)).toEqual(['a1', 'a2', 'b1']);
  });

  it('关注就叫这个词时，括号里不重复', () => {
    core.ok('paper.watch.create', { name: 'Retrieval', categories: ['cs.CL'], includeWords: ['retrieval'] });
    add('2611.00030', 'Retrieval Everywhere');
    expect(computeDigest(core.db, '2026-11-24')?.top[0]?.why).toBe('标题里有“retrieval”');
  });

  it('只在摘要里命中的写明', () => {
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL'], includeWords: ['retrieval'] });
    add('2611.00020', 'Long Context', { abstract: 'We compare with retrieval.' });
    expect(computeDigest(core.db, '2026-11-24')?.top[0]?.why).toBe('摘要里有“retrieval”（检索）');
  });
});

// ---------- 送到你面前 ----------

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

/** 上海 11 月 25 日 09:00：最近一次公告是 11 月 24 日的（前一天下午出来的） */
const M0 = T0 + 24 * HOUR;

describe('今天的论文送到你面前', () => {
  let core: TestCore;
  let n = 0;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(M0 - 2 * HOUR); // 上海 11 月 25 日 07:00
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL'], includeWords: ['retrieval'] });
    upsertEntry(core.db, entry('2611.66666', 'Retrieval for Everyone'), core.clock.now());
    core.clock.set(M0 - HOUR); // 上海 08:00，前一天下午电脑没开：打开时补查到 11 月 24 日的
    core.db.transaction(() => saveDigest(core.db, '2026-11-24', core.clock.now(), () => `d-${++n}`));
  });
  afterEach(() => core.dispose());

  it('到了“早上几点以后”才可以送；信箱里已经读了的不再送', () => {
    core.clock.set(M0 + 30 * MIN); // 上海 09:30
    expect(readyDigest(core.db, core.clock.now(), TZ)?.matched).toBe(1);
    core.ok('paper.settings.set', { deliverHour: 10 });
    expect(readyDigest(core.db, core.clock.now(), TZ)).toBeNull();
    core.clock.advance(HOUR);
    const ready = readyDigest(core.db, core.clock.now(), TZ);
    expect(ready).not.toBeNull();
    core.ok('inbox.markRead', { ids: [ready?.inboxItemId] });
    expect(readyDigest(core.db, core.clock.now(), TZ)).toBeNull();
  });

  it('简报正好弹出：并进一行，点了打开论文页；只进信箱的简报不带它', () => {
    core.clock.set(M0 + 30 * MIN);
    core.ok('tasks.create', { title: '写周报' });
    expect(maybeCreateBrief(core.db, core.clock.now(), TZ, { mode: 'inbox', gateOpen: true }, () => `b-${++n}`)).toBe('inbox');
    expect(readDigest(core.db, '2026-11-24')?.deliveredVia).toBeNull();
    core.db.run(`DELETE FROM app_settings WHERE key = 'brief.lastDate'`);
    core.db.run(`DELETE FROM inbox_items WHERE source_type = 'brief'`);
    expect(maybeCreateBrief(core.db, core.clock.now(), TZ, { mode: 'popup', gateOpen: true }, () => `b-${++n}`)).toBe('popup');
    const brief = core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.category === 'brief');
    expect(brief?.brief?.at(-1)).toEqual({ text: 'arXiv 新论文：1 篇和你的关注有关，最相关的是《Retrieval for Everyone》', view: 'papers' });
    expect(readDigest(core.db, '2026-11-24')?.deliveredVia).toBe('brief');
  });

  it('信箱里一条：篇数和最相关的几篇；提醒来了会替换它的气泡', () => {
    const item = core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.category === 'paper');
    expect(item).toMatchObject({ text: '1 篇和你的关注有关', stale: false, paper: { announceDate: '2026-11-24', matched: 1, top: [{ title: 'Retrieval for Everyone' }] } });
    expect(bubbleItemById(core.db, item?.id as string)).toBeNull();
  });

  it('旧版本按分类各一条的：只显示当时的篇数', () => {
    core.db.run(
      `INSERT INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at, popup_skipped_at, payload_json)
       VALUES ('old', 'paper', '2026-11-20:cs.CL', 1, 'paper', 'unread', ?, ?, ?, ?)`,
      M0, M0, M0, JSON.stringify({ category: 'cs.CL', announceDate: '2026-11-20', matchedCount: 3, watchNames: ['检索'] }),
    );
    const item = core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.id === 'old');
    expect(item).toMatchObject({ text: 'cs.CL 有 3 篇和你的关注有关', paper: null });
  });

  describe('在间隙里用气泡', () => {
    let bubble: FakeBubble;
    let signals: Omit<ProactiveSignals, 'startedAt'>;
    const host = (): ProactiveHost => {
      const newId = (): string => `h-${++n}`;
      return new ProactiveHost({
        db: core.db,
        clock: core.clock,
        settings: core.settings,
        commands: core.commands,
        runner: new ProactiveRunner({ db: core.db, clock: core.clock, queries: core.queries, newId, timeZone: TZ }),
        bubble,
        timeZone: TZ,
        newId,
        signals: () => ({ ...signals, bubbleVisible: bubble.visibleIds.length > 0 }),
        model: () => null,
        onInboxChanged: () => {},
      });
    };
    beforeEach(() => {
      bubble = new FakeBubble();
      signals = { locked: false, asleep: false, focusing: false, quietMode: false, petVisible: true, fullscreen: false, typing: false, idleMs: 10_000, bubbleVisible: false };
      core.clock.set(M0 + 30 * MIN);
      // 主动陪伴关了也照常送
      core.ok('proactive.setLevel', { level: 'off' });
    });
    afterEach(() => vi.useRealTimers());

    it('应用刚启动算一个间隙：送出去，不占她开口的次数，这个间隙就用掉了', async () => {
      const h = host();
      expect(await h.tick()).toBeNull();
      expect(bubble.items[0]).toMatchObject({ kind: 'papers', content: '1 篇和你的关注有关', papers: { matched: 1 } });
      expect(readDigest(core.db, '2026-11-24')?.deliveredVia).toBe('bubble');
      bubble.hide();
      expect(await h.tick()).toBe('OFF');
      expect(bubble.items).toEqual([]);
    });

    it('安静模式、专注、全屏时不弹，等下一个间隙；间隙过了就等再下一个', async () => {
      const h = host();
      signals.quietMode = true;
      await h.tick();
      expect(bubble.items).toEqual([]);
      signals.quietMode = false;
      core.clock.advance(6 * MIN);
      await h.tick();
      expect(bubble.items).toEqual([]);
      h.noteInteraction();
      await h.tick();
      expect(bubble.items[0]?.kind).toBe('papers');
    });

    it('一分钟没回应自己收起，信箱里那条保持未读', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const h = host();
      await h.tick();
      const id = bubble.items[0]?.inboxId;
      vi.advanceTimersByTime(60_000);
      expect(bubble.items).toEqual([]);
      expect(core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.id === id)?.status).toBe('unread');
    });
  });
});

// ---------- 设置和论文页 ----------

describe('论文设置和论文页', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  it('新的设置默认 9 点、还没问过；旧版本的检查时间当作告诉你的时间，当作问过了', () => {
    expect(readPaperSettings(core.db)).toEqual({ enabled: false, deliverHour: 9, asked: false });
    core.settings.set('paper.settings', { enabled: true, checkHour: 8 });
    expect(readPaperSettings(core.db)).toEqual({ enabled: true, deliverHour: 8, asked: true });

    core.ok('paper.settings.set', { deliverHour: 10, asked: true });
    expect(readPaperSettings(core.db)).toEqual({ enabled: true, deliverHour: 10, asked: true });
  });

  it('同一篇跨分类只算一次', () => {
    core.ok('paper.watch.create', { name: '检索', categories: ['cs.CL', 'cs.LG'], includeWords: ['retrieval'] });
    upsertEntry(core.db, entry('2611.77777', 'Retrieval'), T0);
    upsertEntry(core.db, entry('2611.77777', 'Retrieval', { category: 'cs.LG', announceType: 'cross' }), T0);
    const day = core.queries.run<PaperDayDto[]>('paper.days', {})[0];
    expect(day).toMatchObject({ date: '2026-11-24', matched: 1, total: 1 });
    expect(day?.papers).toHaveLength(1);
  });
});
