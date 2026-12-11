// arXiv 数据源：读某个分类最近一次公告的全部条目。
// 先读新论文列表页（arxiv.org/list/<分类>/new）；读不出来、或者还停在上一次公告时再看 RSS。
// 实测两者都在美东半夜前后才换成新的一天（2026-12-11：RSS 美东 0:05 前后，列表页 0:05～0:20 之间），
// 比 arXiv 说的美东 20:00 公告晚好几个小时。两者都带着页面上写的公告日，调用方据此判断 arXiv 有没有更新，不按钟点猜。
// 遵守 arXiv 的条款和 robots.txt：arxiv.org 的页面间隔 15 秒，其他接口 3 秒，带 User-Agent。

import { fromZoned, toZoned } from '../application/time-resolver';
import type { RawFetch } from '../reading/fetcher';
import type { AnnounceType, PaperFailure } from '../../shared/contracts/papers';

/** arXiv 公告里的一条 */
export interface RssEntry {
  arxivId: string;
  announceDate: string;
  announceType: AnnounceType;
  category: string;
  title: string;
  authors: string[];
  primaryCategory: string | null;
  abstract: string | null;
  url: string;
  publishedAt: number | null;
}

/** 一个分类的一次公告：date 是页面上写的公告日（读不出时为 null） */
export interface Announcement {
  date: string | null;
  entries: RssEntry[];
  source: 'list' | 'rss';
}

/** 论文来源：以后接别的预印本源时实现这个接口。expected 是这一次应该有的公告日 */
export interface PaperSource {
  readonly id: string;
  fetchAnnouncement(category: string, expected?: string): Promise<Announcement>;
}

/** 读不到时带上原因，论文页据此告诉你是怎么回事、可以做什么 */
export class PaperFetchError extends Error {
  constructor(
    readonly kind: Exclude<PaperFailure, 'stale' | 'no_update'>,
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'PaperFetchError';
  }
}

function statusKind(status: number): PaperFetchError['kind'] {
  if (status === 404 || status === 410) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'refused';
  return 'server';
}

export interface ArxivFetcherOptions {
  fetch: RawFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** rss.arxiv.org、export.arxiv.org 两次请求的最小间隔（默认 3100ms，略超 arXiv 要求） */
  intervalMs?: number;
  /** arxiv.org 页面两次请求的最小间隔（默认 15100ms，robots.txt 的 Crawl-delay 是 15 秒） */
  pageIntervalMs?: number;
  userAgent?: string;
}

const LIST_BASE = 'https://arxiv.org/list';
const RSS_BASE = 'https://rss.arxiv.org/rss';
const API_BASE = 'https://export.arxiv.org/api/query';
const DEFAULT_INTERVAL_MS = 3100;
const DEFAULT_PAGE_INTERVAL_MS = 15_100;
const DEFAULT_UA = 'Jingjing/0.2 (desktop companion; daily arXiv new-paper check)';
const TIMEOUT_MS = 30_000;

const ARXIV_ZONE = 'America/New_York';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function isoDate(utcMidnight: number): string {
  return new Date(utcMidnight).toISOString().slice(0, 10);
}

/** 页面一般在公告日美东 0 点过后多久换成这一天的（实测 0:05～0:20） */
const PAGE_UPDATE_MINUTES = 20;

/**
 * 最近一次公告的公告日（YYYY-MM-DD）：arxiv.org 上现在应该显示的那一天。
 * 页面在公告日美东 0:20 前后换成这一天的；周六、周日仍是周五的。
 */
export function arxivAnnounceDate(now: number): string {
  const z = toZoned(now - PAGE_UPDATE_MINUTES * 60_000, ARXIV_ZONE);
  let day = Date.UTC(z.year, z.month - 1, z.day);
  const dow = new Date(day).getUTCDay();
  if (dow === 6) day -= DAY;
  else if (dow === 0) day -= 2 * DAY;
  return isoDate(day);
}

/** 这个公告日的页面一般什么时候能读到：当天美东 0:20 前后（北京时间冬天 13:20、夏天 12:20 左右） */
export function announcementTime(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return fromZoned(y, m, d, 0, PAGE_UPDATE_MINUTES, ARXIV_ZONE);
}

/** 下一次公告的公告日 */
export function nextAnnounceDate(date: string): string {
  const day = Date.parse(`${date}T00:00:00Z`);
  const dow = new Date(day).getUTCDay();
  return isoDate(day + (dow === 5 ? 3 : dow === 6 ? 2 : 1) * DAY);
}

/** 是否是 arXiv 有公告的日子（周一～周五） */
export function isAnnounceDay(date: string): boolean {
  const d = new Date(date + 'T12:00:00Z');
  const dow = d.getUTCDay(); // 0=Sun, 6=Sat
  return dow >= 1 && dow <= 5;
}

export class ArxivFetcher implements PaperSource {
  readonly id = 'arxiv';
  private readonly intervalMs: number;
  private readonly pageIntervalMs: number;
  private readonly userAgent: string;
  private readonly lastRequestAt = new Map<string, number>();

  constructor(private readonly opts: ArxivFetcherOptions) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.pageIntervalMs = opts.pageIntervalMs ?? DEFAULT_PAGE_INTERVAL_MS;
    this.userAgent = opts.userAgent ?? DEFAULT_UA;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private async sleep(ms: number): Promise<void> {
    if (this.opts.sleep) return this.opts.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async throttledFetch(url: string, accept: string): Promise<Response> {
    const host = new URL(url).host;
    const interval = host === 'arxiv.org' ? this.pageIntervalMs : this.intervalMs;
    const last = this.lastRequestAt.get(host);
    if (last !== undefined) {
      // 系统时间往回调过时 elapsed 会是负数：最多也只等一个间隔
      const elapsed = Math.max(0, this.now() - last);
      if (elapsed < interval) await this.sleep(interval - elapsed);
    }
    this.lastRequestAt.set(host, this.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      return await this.opts.fetch(url, {
        headers: { 'User-Agent': this.userAgent, Accept: accept },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async getText(url: string, accept: string, label: string): Promise<string> {
    let resp: Response;
    try {
      resp = await this.throttledFetch(url, accept);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const aborted = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      throw new PaperFetchError(aborted ? 'timeout' : 'offline', `${label}：${aborted ? '30 秒没有回应' : message}`);
    }
    if (!resp.ok) throw new PaperFetchError(statusKind(resp.status), `${label}：HTTP ${resp.status}`);
    return resp.text();
  }

  /** 新论文列表页：一页读全（show=2000） */
  async fetchListing(category: string): Promise<Announcement> {
    const html = await this.getText(`${LIST_BASE}/${category}/new?skip=0&show=2000`, 'text/html', '列表页');
    return parseListing(html, category);
  }

  /** RSS：比列表页晚几个小时更新 */
  async fetchRss(category: string): Promise<Announcement> {
    const xml = await this.getText(`${RSS_BASE}/${category}`, 'application/rss+xml, application/xml, text/xml', 'RSS ');
    return parseRss(xml, category);
  }

  /**
   * 先读列表页；请求失败、读不出公告日、或者还停在 expected 之前时再看 RSS，用两者里新的那个。
   * 两边都失败时报列表页的错；都拿到了但认不出公告日时是“认不出页面”。
   */
  async fetchAnnouncement(category: string, expected?: string): Promise<Announcement> {
    let listing: Announcement | null = null;
    let listError: unknown = null;
    try {
      listing = await this.fetchListing(category);
      if (listing.date !== null && (!expected || listing.date >= expected)) return listing;
    } catch (err) {
      listError = err;
    }
    let rss: Announcement;
    try {
      rss = await this.fetchRss(category);
    } catch (err) {
      if (listing?.date) return listing;
      throw listError ?? err;
    }
    if (rss.date !== null && (!listing?.date || rss.date > listing.date)) return rss;
    if (listing?.date) return listing;
    if (listError) throw listError;
    throw new PaperFetchError('unreadable', '列表页和 RSS 上都认不出公告日');
  }

  /**
   * 通过 API 查询某分类、某日期范围的条目（用于补充 RSS 缺少的字段或跨日查询）。
   * maxResults 默认 100，arXiv 建议不超过 2000。
   */
  async fetchApi(
    categories: string[],
    dateFrom: string,
    dateTo: string,
    maxResults = 100,
  ): Promise<Omit<RssEntry, 'announceType' | 'announceDate'>[]> {
    const catQuery = categories.map((c) => `cat:${c}`).join('+OR+');
    const url =
      `${API_BASE}?search_query=${encodeURIComponent(catQuery)}` +
      `&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`;
    const text = await this.getText(url, 'application/atom+xml', 'API ');
    return parseAtomEntries(text, dateFrom, dateTo);
  }
}

// ---------- 列表页解析 ----------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function dateFromParts(day: string, month: string, year: string): string | null {
  const m = MONTHS[month.slice(0, 3).toLowerCase()];
  const d = Number(day);
  const y = Number(year);
  if (!m || !Number.isInteger(d) || d < 1 || d > 31 || !Number.isInteger(y)) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const SECTION_TYPES: Array<[RegExp, 'new' | 'cross' | 'replace']> = [
  [/^New submissions/i, 'new'],
  [/^Cross[- ]?(?:submissions|lists)/i, 'cross'],
  [/^Replacement/i, 'replace'],
];

/** 解析 arxiv.org/list/<分类>/new：标题里的公告日，三段（新论文、跨分类、替换）里的每一条 */
export function parseListing(html: string, category: string): Announcement {
  const head = html.match(/Showing new listings for\s+\w+,\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  const date = head ? dateFromParts(head[1]!, head[2]!, head[3]!) : null;
  const entries: RssEntry[] = [];
  if (!date) return { date: null, entries, source: 'list' };
  const seen = new Set<string>();
  for (const section of html.split(/<h3>/i).slice(1)) {
    const type = SECTION_TYPES.find(([re]) => re.test(section.trim()))?.[1];
    if (!type) continue;
    for (const m of section.matchAll(/<dt>([\s\S]*?)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/gi)) {
      const dt = m[1] ?? '';
      const dd = m[2] ?? '';
      const href = dt.match(/href\s*=\s*["']\/abs\/([^"'?#]+)["']/i)?.[1];
      const arxivId = href ? href.replace(/v\d+$/, '') : null;
      const titleHtml = dd.match(/list-title[^>]*>\s*<span class=['"]descriptor['"]>Title:<\/span>([\s\S]*?)<\/div>/i)?.[1];
      if (!arxivId || !titleHtml || seen.has(arxivId)) continue;
      seen.add(arxivId);
      const authorsHtml = dd.match(/list-authors['"]>([\s\S]*?)<\/div>/i)?.[1] ?? '';
      const authors = Array.from(authorsHtml.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi), (a) => htmlText(a[1] ?? '')).filter(Boolean);
      const primary = dd.match(/primary-subject['"]>[^<]*\(([^()]+)\)\s*<\/span>/i)?.[1]?.trim() ?? null;
      const abstractHtml = dd.match(/<p class=['"]mathjax['"]>([\s\S]*?)<\/p>/i)?.[1];
      entries.push({
        arxivId,
        announceDate: date,
        announceType: type === 'replace' && primary && primary !== category ? 'replace-cross' : type,
        category,
        title: htmlText(titleHtml),
        authors,
        primaryCategory: primary,
        abstract: abstractHtml ? htmlText(abstractHtml) || null : null,
        url: `https://arxiv.org/abs/${arxivId}`,
        publishedAt: null,
      });
    }
  }
  return { date, entries, source: 'list' };
}

/** 去掉标签、解开实体、压缩空白 */
function htmlText(s: string): string {
  return cleanText(decodeEntities(s.replace(/<[^>]*>/g, ' ')));
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16));
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[k] ?? '';
  });
}

function safeChar(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

// ---------- RSS 解析 ----------

function parseRss(xml: string, category: string): Announcement {
  // 频道的 pubDate（在第一条 item 之前）就是公告日，例如 "Thu, 10 Dec 2026 00:00:00 -0500"
  const channelHead = xml.split(/<item[\s>]/i)[0] ?? '';
  const pub = channelHead.match(/<pubDate>\s*\w+,\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/i);
  const date = pub ? dateFromParts(pub[1]!, pub[2]!, pub[3]!) : null;
  const entries: RssEntry[] = [];
  if (!date) return { date: null, entries, source: 'rss' };
  const items = splitTags(xml, 'item');
  for (const item of items) {
    const title = innerText(item, 'title');
    const link = innerText(item, 'link');
    const description = innerText(item, 'description') ?? '';
    const announceTypeRaw = innerText(item, 'arxiv:announce_type') ?? 'new';
    const announceType = normalizeAnnounceType(announceTypeRaw);
    const dcCreator = innerText(item, 'dc:creator') ?? '';

    // arXiv id: https://arxiv.org/abs/2612.12345
    const arxivId = extractArxivId(link ?? '');
    if (!arxivId || !title) continue;

    // 摘要在 description：去掉 "arXiv:ID vN Announce Type: xxx\nAbstract:" 前缀
    const abstract = extractAbstract(description);

    entries.push({
      arxivId,
      announceDate: date,
      announceType,
      category,
      title: decodeEntities(cleanText(title)),
      authors: parseAuthors(decodeEntities(dcCreator)),
      primaryCategory: null,
      abstract: abstract ? decodeEntities(abstract) : null,
      url: `https://arxiv.org/abs/${arxivId}`,
      publishedAt: null,
    });
  }
  return { date, entries, source: 'rss' };
}

function normalizeAnnounceType(raw: string): AnnounceType {
  const s = raw.trim().toLowerCase();
  if (s === 'new') return 'new';
  if (s === 'cross') return 'cross';
  if (s === 'replace') return 'replace';
  if (s === 'replace-cross') return 'replace-cross';
  return 'new';
}

function extractArxivId(url: string): string | null {
  const m = url.match(/arxiv\.org\/abs\/([^\s/?#]+)/i);
  return m?.[1] ? m[1].replace(/v\d+$/, '') : null; // 去版本号
}

function extractAbstract(description: string): string | null {
  // "arXiv:2612.xxxxx vN Announce Type: new\nAbstract: ..."
  const m = description.match(/Abstract:\s*([\s\S]*)/i);
  return m?.[1] ? cleanText(m[1]) : null;
}

function parseAuthors(creator: string): string[] {
  if (!creator) return [];
  return creator
    .split(/,|;/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- Atom (API) 解析 ----------

function parseAtomEntries(xml: string, dateFrom: string, dateTo: string): Omit<RssEntry, 'announceType' | 'announceDate'>[] {
  const entries = splitTags(xml, 'entry');
  const result: Omit<RssEntry, 'announceType' | 'announceDate'>[] = [];
  for (const entry of entries) {
    const idUrl = innerText(entry, 'id');
    const arxivId = extractArxivId(idUrl ?? '');
    if (!arxivId) continue;

    const title = innerText(entry, 'title');
    const published = innerText(entry, 'published') ?? '';
    const publishedAt = published ? new Date(published).getTime() : null;
    if (Number.isNaN(publishedAt)) continue;

    // Filter by date
    const publishedDate = published.slice(0, 10);
    if (publishedDate < dateFrom || publishedDate > dateTo) continue;

    const summary = innerText(entry, 'summary');
    const primaryCat = attrValue(entry, 'arxiv:primary_category', 'term');
    const url = `https://arxiv.org/abs/${arxivId}`;

    const authorBlocks = splitTags(entry, 'author');
    const authors = authorBlocks.map((a) => cleanText(innerText(a, 'name') ?? '')).filter(Boolean);

    result.push({
      arxivId,
      category: primaryCat ?? '',
      title: cleanText(title ?? ''),
      authors,
      primaryCategory: primaryCat,
      abstract: summary ? cleanText(summary) : null,
      url,
      publishedAt: publishedAt !== null && !Number.isNaN(publishedAt) ? publishedAt : null,
    });
  }
  return result;
}

// ---------- XML 迷你解析工具（无依赖，arXiv 的 XML 结构足够规则） ----------

function splitTags(xml: string, tag: string): string[] {
  const pattern = new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`, 'gi');
  return Array.from(xml.matchAll(pattern), (m) => m[0]);
}

function innerText(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>(\\s*<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>\\s*)?<\\/${tag}>`, 'i'));
  return m?.[2] != null ? cleanText(m[2]) : null;
}

function attrValue(xml: string, tag: string, attr: string): string | null {
  const m = xml.match(new RegExp(`<${tag}[^>]*\\s${attr}="([^"]*)"`, 'i'));
  return m?.[1] ?? null;
}

function cleanText(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
