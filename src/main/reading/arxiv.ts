// arXiv 数据源：走两个公开接口抓取当天的公告条目。
// RSS：当天全部公告（含 announce_type）；API：按关键词/日期补充详情。
// 遵守 arXiv 条款：间隔 ≥ 3 秒，带 User-Agent，遇错退避。

import type { RawFetch } from '../reading/fetcher';
import type { AnnounceType, PaperEntryDto } from '../../shared/contracts/papers';

/** arXiv RSS 返回的一条公告 */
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

export interface ArxivFetcherOptions {
  fetch: RawFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 同一次批量抓取中请求间的最小间隔（默认 3100ms，略超 arXiv 要求） */
  intervalMs?: number;
  userAgent?: string;
}

const RSS_BASE = 'https://rss.arxiv.org/rss';
const API_BASE = 'https://export.arxiv.org/api/query';
const DEFAULT_INTERVAL_MS = 3100;
const DEFAULT_UA = 'Jingjing/0.1 (desktop companion; daily arXiv new-paper check)';
const TIMEOUT_MS = 20_000;

/** 计算 arXiv 的公告日（美东时间 20:00 是下一天的公告）：返回 YYYY-MM-DD */
export function arxivAnnounceDate(now: number): string {
  // arXiv 在美东 20:00（UTC-5 / UTC-4）发布。用 UTC 换算：UTC 01:00（冬）/ 00:00（夏）。
  // 保守处理：UTC 01:00 以后认为当天的公告已出。
  const d = new Date(now);
  const utcHour = d.getUTCHours();
  if (utcHour >= 1) {
    return d.toISOString().slice(0, 10);
  }
  // 还没到 01:00：取昨天
  const yesterday = new Date(now - 24 * 60 * 60 * 1000);
  return yesterday.toISOString().slice(0, 10);
}

/** 是否是 arXiv 有公告的日子（周一～周五） */
export function isAnnounceDay(date: string): boolean {
  const d = new Date(date + 'T12:00:00Z');
  const dow = d.getUTCDay(); // 0=Sun, 6=Sat
  return dow >= 1 && dow <= 5;
}

export class ArxivFetcher {
  private readonly intervalMs: number;
  private readonly userAgent: string;
  private lastRequestAt = 0;

  constructor(private readonly opts: ArxivFetcherOptions) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.userAgent = opts.userAgent ?? DEFAULT_UA;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private async sleep(ms: number): Promise<void> {
    if (this.opts.sleep) return this.opts.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async throttledFetch(url: string): Promise<Response> {
    const elapsed = this.now() - this.lastRequestAt;
    if (elapsed < this.intervalMs) await this.sleep(this.intervalMs - elapsed);
    this.lastRequestAt = this.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      return await this.opts.fetch(url, {
        headers: { 'User-Agent': this.userAgent, Accept: 'application/xml, text/xml, */*' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 抓取某分类当天 RSS 公告，返回全部条目。
   * 失败时抛出带 message 的 Error。
   */
  async fetchRss(category: string, announceDate: string): Promise<RssEntry[]> {
    const url = `${RSS_BASE}/${category}`;
    let resp: Response;
    try {
      resp = await this.throttledFetch(url);
    } catch (err) {
      throw new Error(`RSS 请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!resp.ok) throw new Error(`RSS HTTP ${resp.status}`);
    const text = await resp.text();
    return parseRss(text, category, announceDate);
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
    let resp: Response;
    try {
      resp = await this.throttledFetch(url);
    } catch (err) {
      throw new Error(`API 请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!resp.ok) throw new Error(`API HTTP ${resp.status}`);
    const text = await resp.text();
    return parseAtomEntries(text, dateFrom, dateTo);
  }
}

// ---------- RSS 解析 ----------

function parseRss(xml: string, category: string, announceDate: string): RssEntry[] {
  const entries: RssEntry[] = [];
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
      announceDate,
      announceType,
      category,
      title: cleanText(title),
      authors: parseAuthors(dcCreator),
      primaryCategory: null,
      abstract,
      url: link ? cleanText(link) : `https://arxiv.org/abs/${arxivId}`,
      publishedAt: null,
    });
  }
  return entries;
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
