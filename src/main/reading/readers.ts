// 读取器注册表（扩展点）：按资料来源和类型选择读取器。新增一种格式只需在这里登记一个实现。
// 所有读取都在主进程、事务之外进行；结果只是 ReadDocument，不写数据库。

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { READING_LIMITS } from '../../shared/contracts/reading';
import type { ProgressFn, ReadDocument, ReadResult } from './document';
import { decodeBody, type Fetcher } from './fetcher';
import { readPdf } from './pdf';
import { arxivId, parseArxivAtom, readGeneric, readHtmlFile, readPlainText, readWechat } from './web';

/** 第一批支持的文件扩展名 */
export const FILE_TYPES: Record<string, 'pdf' | 'text' | 'markdown' | 'html'> = {
  '.pdf': 'pdf',
  '.txt': 'text',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.htm': 'html',
  '.html': 'html',
};

export function fileTypeOf(path: string): (typeof FILE_TYPES)[string] | null {
  return FILE_TYPES[extname(path).toLowerCase()] ?? null;
}

/** 内容指纹：同一份文件换了名字、换了位置也认得出来 */
export function fingerprint(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 32);
}

export interface FileProbe {
  ok: boolean;
  failure?: 'NOT_FOUND' | 'TOO_LARGE' | 'UNSUPPORTED_TYPE';
  bytes?: number;
}

/** 喂进来的那一刻快速检查：存在、类型、大小（不读内容） */
export async function probeFile(path: string): Promise<FileProbe> {
  if (!fileTypeOf(path)) return { ok: false, failure: 'UNSUPPORTED_TYPE' };
  try {
    const s = await stat(path);
    if (!s.isFile()) return { ok: false, failure: 'UNSUPPORTED_TYPE' };
    if (s.size > READING_LIMITS.fileBytes) return { ok: false, failure: 'TOO_LARGE' };
    return { ok: true, bytes: s.size };
  } catch {
    return { ok: false, failure: 'NOT_FOUND' };
  }
}

export async function fingerprintFile(path: string): Promise<string | null> {
  try {
    return fingerprint(await readFile(path));
  } catch {
    return null;
  }
}

export async function readLocalFile(path: string, progress?: ProgressFn, signal?: AbortSignal): Promise<ReadResult> {
  const type = fileTypeOf(path);
  if (!type) return { ok: false, failure: 'UNSUPPORTED_TYPE' };
  const probe = await probeFile(path);
  if (!probe.ok) return { ok: false, failure: probe.failure ?? 'NOT_FOUND' };
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch {
    return { ok: false, failure: 'NOT_FOUND' };
  }
  const name = basename(path);
  if (type === 'pdf') {
    const opts = progress ? { fileName: name, progress, ...(signal ? { signal } : {}) } : { fileName: name, ...(signal ? { signal } : {}) };
    return readPdf(new Uint8Array(data), opts);
  }
  const text = decodeBody(new Uint8Array(data), type === 'html' ? 'text/html' : 'text/plain; charset=utf-8');
  if (type === 'html') return readHtmlFile(text, name);
  return readPlainText(text, name.replace(/\.(txt|md|markdown)$/i, ''), type === 'markdown');
}

export async function readLink(url: string, fetcher: Fetcher, progress?: ProgressFn, signal?: AbortSignal): Promise<ReadResult> {
  const arxiv = arxivId(url);
  if (arxiv) return readArxiv(arxiv, fetcher, progress, signal);

  progress?.('正在打开网页');
  const got = await fetcher.get(url, signal);
  if (!got.ok) return got;
  const { page } = got;
  const type = page.contentType.toLowerCase();
  const isPdf = type.includes('application/pdf') || (page.body[0] === 0x25 && page.body[1] === 0x50 && page.body[2] === 0x44 && page.body[3] === 0x46);
  if (isPdf) {
    const name = decodeURIComponent(new URL(page.url).pathname.split('/').pop() || 'document.pdf');
    const r = await readPdf(page.body, progress ? { fileName: name, progress } : { fileName: name });
    return r.ok ? { ok: true, doc: { ...r.doc, finalUrl: page.url, source: r.doc.source ?? new URL(page.url).hostname } } : r;
  }
  if (!type.includes('html') && !type.includes('text') && type) return { ok: false, failure: 'UNSUPPORTED_TYPE', detail: type };
  const html = decodeBody(page.body, page.contentType);
  progress?.('正在找正文');
  if (new URL(page.url).hostname === 'mp.weixin.qq.com') return readWechat(html, page.url);
  return readGeneric(html, page.url);
}

/** arXiv：用公开接口取准确的标题、作者、摘要，再读 PDF 全文；PDF 读不到时只用摘要 */
async function readArxiv(id: string, fetcher: Fetcher, progress?: ProgressFn, signal?: AbortSignal): Promise<ReadResult> {
  progress?.('正在查 arXiv');
  const api = await fetcher.get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, signal, 'application/atom+xml');
  const meta = api.ok ? parseArxivAtom(decodeBody(api.page.body, api.page.contentType)) : null;
  progress?.('正在下载论文');
  const pdf = await fetcher.get(`https://arxiv.org/pdf/${id}`, signal, 'application/pdf');
  let doc: ReadDocument | null = null;
  if (pdf.ok) {
    const r = await readPdf(pdf.page.body, progress ? { fileName: `${id}.pdf`, progress } : { fileName: `${id}.pdf` });
    if (r.ok) doc = r.doc;
  }
  if (!doc && !meta) return api.ok ? { ok: false, failure: 'NO_CONTENT' } : api;
  const base: ReadDocument = doc ?? {
    kind: 'paper',
    title: meta?.title ?? id,
    authors: null,
    source: null,
    publishedAt: null,
    pages: null,
    abstract: null,
    blocks: [{ text: meta?.abstract ?? '', para: 1, heading: 'Abstract' }],
    finalUrl: null,
  };
  return {
    ok: true,
    doc: {
      ...base,
      kind: 'paper',
      title: meta?.title ?? base.title,
      authors: meta?.authors || base.authors,
      abstract: meta?.abstract || base.abstract,
      publishedAt: meta?.publishedAt ?? base.publishedAt,
      source: 'arXiv',
      finalUrl: `https://arxiv.org/abs/${id}`,
    },
  };
}

/** 一段文字（拖进来、剪贴板、粘贴）：标题取第一行 */
export function readText(text: string): ReadResult {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? '';
  const title = firstLine.length > 0 && firstLine.length <= 40 ? firstLine : `${text.trim().slice(0, 24)}…`;
  return readPlainText(text, title, false);
}
