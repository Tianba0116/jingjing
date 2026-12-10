// 把读出的正文切成片段：每段带页码或段落号，作为要点出处和追问时找相关段落的单位。

import { READING_LIMITS } from '../../shared/contracts/reading';
import { normalizeForSearch } from '../domains/text-search';

/** 读出来的一块文字：PDF 一页、网页一段 */
export interface TextBlock {
  text: string;
  page?: number;
  para?: number;
  /** 这一块属于哪个章节（论文） */
  heading?: string | null;
}

export interface Chunk {
  ord: number;
  page: number | null;
  para: number | null;
  heading: string | null;
  text: string;
  searchText: string;
}

/** 出处说明：第几页、第几段 */
export function whereOf(chunk: { page: number | null; para: number | null }): string {
  if (chunk.page !== null) return `第 ${chunk.page} 页`;
  if (chunk.para !== null) return `第 ${chunk.para} 段`;
  return '';
}

/** 按句子边界把长文字切成不超过 size 字的几段 */
function splitLong(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('. '), window.lastIndexOf('！'), window.lastIndexOf('？'), window.lastIndexOf('\n'));
    const at = cut > size * 0.5 ? cut + 1 : size;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}

/** 切片：短的相邻块合并（同一页或相邻段落），长的按句子切开 */
export function toChunks(blocks: TextBlock[], size: number = READING_LIMITS.chunkChars): Chunk[] {
  const chunks: Chunk[] = [];
  let pending: { text: string; page: number | null; para: number | null; heading: string | null } | null = null;
  const flush = (): void => {
    if (!pending || !pending.text.trim()) return;
    for (const piece of splitLong(pending.text.trim(), size)) {
      chunks.push({ ord: chunks.length + 1, page: pending.page, para: pending.para, heading: pending.heading, text: piece, searchText: normalizeForSearch(piece) });
    }
    pending = null;
  };
  for (const block of blocks) {
    const text = block.text.replace(/[ \t]+/g, ' ').trim();
    if (!text) continue;
    const page = block.page ?? null;
    const para = block.para ?? null;
    const heading = block.heading ?? null;
    // 不同页、不同章节不合并，保证出处准确
    if (pending && pending.page === page && pending.heading === heading && pending.text.length + text.length < size) {
      pending.text += `\n${text}`;
      continue;
    }
    flush();
    pending = { text, page, para, heading };
  }
  flush();
  return chunks;
}
