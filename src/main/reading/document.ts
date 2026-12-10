// 读取器的统一结果：不管是 PDF、文本文件还是网页，读出来都是这个样子，后面的总结只看这里。

import type { ContentKind, ReadFailure } from '../../shared/contracts/reading';
import type { TextBlock } from './chunks';

export interface ReadDocument {
  kind: ContentKind;
  title: string;
  authors: string | null;
  source: string | null;
  publishedAt: number | null;
  pages: number | null;
  /** 摘要（论文）：快速读优先使用 */
  abstract: string | null;
  /** 按顺序的文字块（带页码、段落号、所属章节） */
  blocks: TextBlock[];
  /** 最终地址（链接跟随重定向后）；本地文件为 null */
  finalUrl: string | null;
}

export type ReadResult = { ok: true; doc: ReadDocument } | { ok: false; failure: ReadFailure; detail?: string };

/** 读取进度回调，例如“第 12/30 页” */
export type ProgressFn = (text: string) => void;

export function fullText(doc: ReadDocument): string {
  return doc.blocks.map((b) => b.text).join('\n');
}
