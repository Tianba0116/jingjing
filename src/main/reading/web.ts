// 读网页：在 HTML 字符串上解析，不用浏览器窗口加载外部页面、不执行页面脚本。
// 专用抽取器优先（公众号、arXiv），最后退回通用正文抽取（Readability）。

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { TextBlock } from './chunks';

/** linkedom 元素里用到的部分（主进程不引入 DOM 类型） */
interface El {
  tagName: string;
  textContent: string | null;
  querySelector(s: string): El | null;
  querySelectorAll(s: string): Iterable<El> & { length: number };
  getAttribute(name: string): string | null;
}
import type { ReadDocument, ReadResult } from './document';

/** 标准化链接，作为去重键：去掉追踪参数和片段；公众号保留文章标识参数 */
export function canonicalUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  if (url.hostname === 'mp.weixin.qq.com') {
    if (url.pathname.startsWith('/s/') && url.pathname.length > 3) {
      url.search = '';
    } else {
      const keep = new URLSearchParams();
      for (const k of ['__biz', 'mid', 'idx', 'sn']) {
        const v = url.searchParams.get(k);
        if (v) keep.set(k, v);
      }
      url.search = keep.toString();
    }
    return url.toString();
  }
  const arxiv = arxivId(url.toString());
  if (arxiv) return `https://arxiv.org/abs/${arxiv}`;
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|spm$|from$|share|scene$|ref$|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

/** arXiv 编号：abs、pdf、html 三种链接都认（去掉版本号） */
export function arxivId(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!/(^|\.)arxiv\.org$/.test(url.hostname)) return null;
    const m = /^\/(?:abs|pdf|html)\/([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/i.exec(url.pathname);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function textOf(el: El | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** 块级元素按顺序取出段落 */
function paragraphs(root: El): TextBlock[] {
  const out: TextBlock[] = [];
  let heading: string | null = null;
  const nodes = root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, pre, section > span');
  for (const node of nodes) {
    const text = textOf(node);
    if (!text) continue;
    if (/^H[1-4]$/.test(node.tagName)) {
      heading = text.slice(0, 80);
      continue;
    }
    // 嵌套的列表项、段落会被外层算一次，跳过重复
    const last = out[out.length - 1];
    if (last && last.text.includes(text)) continue;
    out.push({ text, para: out.length + 1, heading });
  }
  if (out.length === 0) {
    const all = textOf(root);
    if (all) out.push({ text: all, para: 1, heading: null });
  }
  return out;
}

function parseDate(raw: string | null | undefined): number | null {
  if (!raw) return null;
  if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

// ---------- 公众号 ----------

export function readWechat(html: string, url: string): ReadResult {
  const { document } = parseHTML(html);
  const body = textOf(document.body);
  if (/环境异常|完成验证后即可继续访问|请在微信客户端打开链接/.test(body) && !document.querySelector('#js_content')) {
    return { ok: false, failure: 'VERIFICATION' };
  }
  if (/该内容已被发布者删除|此内容因违规无法查看|该公众号已迁移|内容已被删除/.test(body) && !textOf(document.querySelector('#js_content'))) {
    return { ok: false, failure: 'DELETED' };
  }
  const content = document.querySelector('#js_content') ?? document.querySelector('.rich_media_content');
  if (!content) return { ok: false, failure: 'NO_CONTENT' };
  const title =
    textOf(document.querySelector('#activity-name')) ||
    textOf(document.querySelector('.rich_media_title')) ||
    document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim() ||
    '公众号文章';
  const account =
    textOf(document.querySelector('#js_name')) ||
    textOf(document.querySelector('.rich_media_meta_nickname')) ||
    document.querySelector('meta[property="og:article:author"]')?.getAttribute('content')?.trim() ||
    null;
  const author = document.querySelector('meta[name="author"]')?.getAttribute('content')?.trim() || null;
  // 发布时间在页面脚本里：var ct = "1700000000"
  const ct = /var\s+ct\s*=\s*"(\d{10})"/.exec(html)?.[1] ?? null;
  const blocks = paragraphs(content);
  const chars = blocks.reduce((n, b) => n + b.text.length, 0);
  const images = content.querySelectorAll('img').length;
  if (chars < 150 && images >= 2) return { ok: false, failure: 'IMAGE_ONLY' };
  if (chars < 30) return { ok: false, failure: 'NO_CONTENT' };
  const doc: ReadDocument = {
    kind: 'article',
    title,
    authors: author,
    source: account,
    publishedAt: parseDate(ct),
    pages: null,
    abstract: null,
    blocks,
    finalUrl: url,
  };
  return { ok: true, doc };
}

// ---------- arXiv ----------

export interface ArxivMeta {
  title: string;
  authors: string;
  abstract: string;
  publishedAt: number | null;
}

/** arXiv 公开接口（Atom）里的元数据 */
export function parseArxivAtom(xml: string): ArxivMeta | null {
  const { document } = parseHTML(`<html><body>${xml.replace(/<\?xml[^>]*>/, '')}</body></html>`);
  const entry = document.querySelector('entry');
  if (!entry) return null;
  const title = textOf(entry.querySelector('title'));
  if (!title || /^Error$/i.test(title)) return null;
  const authors = [...entry.querySelectorAll('author > name')].map((n) => textOf(n)).filter(Boolean);
  return {
    title,
    authors: authors.length > 8 ? `${authors.slice(0, 8).join('，')} 等` : authors.join('，'),
    abstract: textOf(entry.querySelector('summary')),
    publishedAt: parseDate(textOf(entry.querySelector('published'))),
  };
}

// ---------- 通用网页 ----------

export function readGeneric(html: string, url: string): ReadResult {
  const { document } = parseHTML(html);
  const pageTitle = textOf(document.querySelector('title'));
  const body = textOf(document.body);
  if (/(please (log|sign) in|登录后(查看|阅读)|请先登录)/i.test(body) && body.length < 2000) return { ok: false, failure: 'LOGIN_REQUIRED' };
  if (/(subscribe to (continue|read)|付费(阅读|内容)|开通会员(后|即可)阅读)/i.test(body) && body.length < 4000) return { ok: false, failure: 'PAYWALL' };
  if (/(verify you are (a )?human|captcha|人机验证|安全验证)/i.test(body) && body.length < 2000) return { ok: false, failure: 'VERIFICATION' };

  // Readability 会修改文档：用一份副本
  const article = new Readability(parseHTML(html).document as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 200 }).parse();
  let blocks: TextBlock[] = [];
  if (article?.content) {
    const { document: inner } = parseHTML(`<html><body>${article.content}</body></html>`);
    blocks = paragraphs(inner.body as unknown as El);
  }
  if (blocks.reduce((n, b) => n + b.text.length, 0) < 100) {
    const main = document.querySelector('article') ?? document.querySelector('main') ?? document.body;
    if (main) blocks = paragraphs(main as unknown as El);
  }
  const chars = blocks.reduce((n, b) => n + b.text.length, 0);
  if (chars < 100) return { ok: false, failure: 'NO_CONTENT' };
  const meta = (name: string): string | null =>
    document.querySelector(`meta[property="${name}"]`)?.getAttribute('content')?.trim() ||
    document.querySelector(`meta[name="${name}"]`)?.getAttribute('content')?.trim() ||
    null;
  const doc: ReadDocument = {
    kind: 'article',
    title: article?.title?.trim() || meta('og:title') || pageTitle || new URL(url).hostname,
    authors: article?.byline?.trim() || meta('author'),
    source: article?.siteName?.trim() || meta('og:site_name') || new URL(url).hostname,
    publishedAt: parseDate(article?.publishedTime ?? meta('article:published_time')),
    pages: null,
    abstract: meta('description') && (meta('description') as string).length > 60 ? meta('description') : null,
    blocks,
    finalUrl: url,
  };
  return { ok: true, doc };
}

// ---------- 纯文本、Markdown ----------

/** txt、md 按空行分段；md 的 # 标题作为章节 */
export function readPlainText(text: string, title: string, markdown: boolean): ReadResult {
  const blocks: TextBlock[] = [];
  let heading: string | null = null;
  let docTitle: string | null = null;
  for (const raw of text.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const para = raw.trim();
    if (!para) continue;
    const h = markdown ? /^(#{1,4})\s+(.+)$/.exec(para.split('\n')[0] ?? '') : null;
    if (h) {
      const headingText = (h[2] as string).trim();
      if (!docTitle && (h[1] as string).length === 1) docTitle = headingText;
      heading = headingText.slice(0, 80);
      const rest = para.split('\n').slice(1).join('\n').trim();
      if (rest) blocks.push({ text: rest, para: blocks.length + 1, heading });
      continue;
    }
    blocks.push({ text: para, para: blocks.length + 1, heading });
  }
  const chars = blocks.reduce((n, b) => n + b.text.length, 0);
  if (chars < 10) return { ok: false, failure: 'NO_CONTENT' };
  return {
    ok: true,
    doc: { kind: 'text', title: docTitle ?? title, authors: null, source: null, publishedAt: null, pages: null, abstract: null, blocks, finalUrl: null },
  };
}

/** HTML 文件（本地）：和网页一样抽取正文 */
export function readHtmlFile(html: string, fileName: string): ReadResult {
  const r = readGeneric(html, 'https://local.invalid/');
  if (!r.ok) return r;
  return { ok: true, doc: { ...r.doc, source: null, finalUrl: null, title: r.doc.title === 'local.invalid' ? fileName : r.doc.title } };
}
