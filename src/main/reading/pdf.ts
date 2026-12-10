// 读 PDF：用 pdfjs 在主进程里取每页文字和字号，不渲染、不执行 PDF 里的脚本。
// 论文的标题、作者、摘要、章节用排版规律推断（字号最大的是标题，Abstract 后面是摘要，
// 编号的短行是章节标题）；推断不出时退回文件名和正文开头，不编造。

import type { ReadFailure } from '../../shared/contracts/reading';
import { READING_LIMITS } from '../../shared/contracts/reading';
import type { TextBlock } from './chunks';
import type { ProgressFn, ReadDocument, ReadResult } from './document';

interface Line {
  text: string;
  size: number;
  y: number;
}

interface PageText {
  page: number;
  lines: Line[];
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjsPromise: Promise<PdfJs> | null = null;

async function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

/** 把一页的文字项按行合并（同一 y 坐标附近的算一行），记下每行的字号 */
function toLines(items: Array<{ str: string; transform: number[]; hasEOL?: boolean }>): Line[] {
  const lines: Line[] = [];
  let current: Line | null = null;
  for (const it of items) {
    if (!it.str) {
      if (it.hasEOL && current) current = null;
      continue;
    }
    const size = Math.round(Math.hypot(it.transform[0] ?? 0, it.transform[1] ?? 0) * 10) / 10;
    const y = Math.round(it.transform[5] ?? 0);
    if (current && Math.abs(current.y - y) <= Math.max(2, size * 0.4)) {
      const needsSpace = /[A-Za-z0-9,.;:)]$/.test(current.text) && /^[A-Za-z0-9(]/.test(it.str);
      current.text += (needsSpace ? ' ' : '') + it.str;
      current.size = Math.max(current.size, size);
    } else {
      current = { text: it.str, size, y };
      lines.push(current);
    }
    if (it.hasEOL) current = null;
  }
  return lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() })).filter((l) => l.text);
}

/** 章节标题：“1 Introduction”“2.1 Method”“Abstract”“References”“一、引言” */
const HEADING = /^(?:(\d{1,2}(?:\.\d{1,2}){0,2})\.?\s+[A-Z一-龥][^.。]{1,80}|(?:Abstract|Introduction|Related Work|Background|Method(?:s|ology)?|Approach|Experiments?|Results?|Discussion|Conclusions?|Limitations|References|Acknowledg(?:e)?ments?|Appendix)\b.{0,40}|[一二三四五六七八九十]+[、.]\s*\S{1,30}|(?:摘\s*要|引\s*言|结\s*论|参考文献))$/;

function isHeading(line: Line, bodySize: number): boolean {
  if (line.text.length > 90) return false;
  if (!HEADING.test(line.text)) return false;
  // 编号的行要比正文大或者加粗（这里用字号近似），避免把列表项当成章节
  return line.size >= bodySize * 1.05 || /^(Abstract|References|摘\s*要|参考文献)/i.test(line.text);
}

/** 正文字号：出现次数最多的字号 */
function bodyFontSize(pages: PageText[]): number {
  const counts = new Map<number, number>();
  for (const p of pages.slice(0, 5)) for (const l of p.lines) counts.set(l.size, (counts.get(l.size) ?? 0) + l.text.length);
  let best = 10;
  let max = 0;
  for (const [size, n] of counts) if (n > max) [best, max] = [size, n];
  return best;
}

/** 第一页上字号最大的几行是标题；标题下面、Abstract 之前的短行是作者 */
function titleAndAuthors(first: PageText | undefined, bodySize: number): { title: string | null; authors: string | null } {
  if (!first) return { title: null, authors: null };
  const top = first.lines.slice(0, 40);
  const maxSize = Math.max(...top.map((l) => l.size));
  if (maxSize < bodySize * 1.2) return { title: null, authors: null };
  const titleIdx = top.findIndex((l) => l.size === maxSize);
  const titleLines = [];
  for (let i = titleIdx; i < top.length && top[i]?.size === maxSize; i++) titleLines.push(top[i]?.text ?? '');
  const title = titleLines.join(' ').trim();
  const authors: string[] = [];
  for (let i = titleIdx + titleLines.length; i < top.length; i++) {
    const l = top[i] as Line;
    if (/^(Abstract|摘\s*要)/i.test(l.text) || isHeading(l, bodySize)) break;
    // 邮箱、机构、上标符号不算作者名
    if (/@|University|Institute|Inc\.|Google|Research|Lab|Department|大学|研究院|学院|^[\d∗*†‡§,\s]+$/.test(l.text)) continue;
    if (l.text.length <= 80 && l.size <= bodySize * 1.3) authors.push(l.text.replace(/[∗*†‡§]+/g, '').trim());
    if (authors.length >= 6) break;
  }
  return { title: title.length >= 4 ? title : null, authors: authors.filter(Boolean).join('，') || null };
}

/** Abstract 之后到第一个章节标题之前的文字 */
function findAbstract(pages: PageText[], bodySize: number): string | null {
  const lines = pages.slice(0, 2).flatMap((p) => p.lines);
  const start = lines.findIndex((l) => /^(Abstract|摘\s*要)\b/i.test(l.text));
  if (start < 0) return null;
  const out: string[] = [];
  const first = lines[start]?.text.replace(/^(Abstract|摘\s*要)[\s.:：—-]*/i, '') ?? '';
  if (first) out.push(first);
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] as Line;
    // 摘要在第一个正文章节（通常是“1 Introduction”）之前结束
    if (isHeading(l, bodySize) && !/^(Abstract|摘\s*要)/i.test(l.text)) break;
    // 第一页底部的脚注（作者贡献、单位、会议信息）字号更小：到这里摘要就结束了
    if (out.length > 0 && l.size < bodySize * 0.9) break;
    out.push(l.text);
    if (out.join(' ').length > 3000) break;
  }
  const text = out.join(' ').replace(/-\s+(?=[a-z])/g, '').trim();
  return text.length >= 80 ? text : null;
}

/** 论文：开头有摘要或引言，后面某处有单独成行的“参考文献”（参考文献后面常常还有附录，所以看全文） */
export function looksLikePaper(pages: PageText[]): boolean {
  const head = pages.slice(0, 2).flatMap((p) => p.lines.map((l) => l.text)).join('\n');
  const hasRefs = pages.some((p) => p.lines.some((l) => /^(\d+\.?\s+)?(References|Bibliography|参考文献)\s*$/i.test(l.text)));
  return /\b(Abstract|Introduction)\b|摘\s*要/i.test(head) && hasRefs;
}

export interface PdfReadOptions {
  fileName: string;
  progress?: ProgressFn;
  signal?: AbortSignal;
}

export async function readPdf(data: Uint8Array, options: PdfReadOptions): Promise<ReadResult> {
  const pdfjs = await loadPdfJs();
  // 不执行 PDF 里的脚本，不加载字体，不渲染
  const task = pdfjs.getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    verbosity: 0,
  });
  let doc: Awaited<typeof task.promise>;
  try {
    doc = await task.promise;
  } catch (error) {
    await task.destroy().catch(() => undefined);
    const name = error instanceof Error ? error.name : '';
    return { ok: false, failure: name === 'PasswordException' ? 'ENCRYPTED' : 'NO_CONTENT', detail: name };
  }
  try {
    if (doc.numPages > READING_LIMITS.pdfPages) return { ok: false, failure: 'TOO_MANY_PAGES' };
    const meta = await doc.getMetadata().catch(() => null);
    const pages: PageText[] = [];
    let chars = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      if (options.signal?.aborted) return { ok: false, failure: 'NETWORK', detail: 'aborted' };
      options.progress?.(`第 ${i}/${doc.numPages} 页`);
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const lines = toLines(content.items as Array<{ str: string; transform: number[]; hasEOL?: boolean }>);
      chars += lines.reduce((n, l) => n + l.text.length, 0);
      pages.push({ page: i, lines });
      page.cleanup();
    }
    // 每页平均不到 80 字：多半是扫描件或图片
    if (chars < Math.max(200, doc.numPages * 80)) return { ok: false, failure: 'IMAGE_ONLY' };

    const bodySize = bodyFontSize(pages);
    const paper = looksLikePaper(pages);
    const guessed = titleAndAuthors(pages[0], bodySize);
    const info = (meta?.info ?? {}) as { Title?: string; Author?: string };
    const metaTitle = typeof info.Title === 'string' && info.Title.trim().length >= 4 && !/^untitled|microsoft word|\.docx?$/i.test(info.Title.trim()) ? info.Title.trim() : null;
    const title = guessed.title ?? metaTitle ?? options.fileName.replace(/\.pdf$/i, '');
    const authors = guessed.authors ?? (typeof info.Author === 'string' && info.Author.trim() ? info.Author.trim() : null);

    // 按页给出文字块，并标上所属章节
    const blocks: TextBlock[] = [];
    let heading: string | null = null;
    let referencesStarted = false;
    for (const p of pages) {
      let buffer: string[] = [];
      const push = (): void => {
        const text = buffer.join('\n').replace(/-\n(?=[a-z])/g, '').trim();
        if (text) blocks.push({ text, page: p.page, heading });
        buffer = [];
      };
      for (const line of p.lines) {
        // 页眉页脚：页码、很短的数字行
        if (/^\d{1,4}$/.test(line.text)) continue;
        if (isHeading(line, bodySize)) {
          push();
          heading = line.text.slice(0, 80);
          if (/^(References|Bibliography|参考文献)/i.test(heading)) referencesStarted = true;
          buffer.push(line.text);
          continue;
        }
        buffer.push(line.text);
      }
      push();
      // 参考文献之后的内容（附录除外）对总结没有帮助，但追问时可能用到，所以仍保留
      void referencesStarted;
    }
    const document: ReadDocument = {
      kind: paper ? 'paper' : 'article',
      title,
      authors,
      source: null,
      publishedAt: null,
      pages: doc.numPages,
      abstract: paper ? findAbstract(pages, bodySize) : null,
      blocks,
      finalUrl: null,
    };
    return { ok: true, doc: document };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

/** 测试用：直接用已经读出的行判断 */
export const __test = { toLines, isHeading, titleAndAuthors, findAbstract, bodyFontSize } as const;
export type { PageText, Line };
export type PdfFailure = Extract<ReadFailure, 'ENCRYPTED' | 'IMAGE_ONLY' | 'TOO_MANY_PAGES' | 'NO_CONTENT'>;
