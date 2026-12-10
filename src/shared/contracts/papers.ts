// arXiv 论文提醒的数据约定。只放类型和常量。

/** arXiv 分类：预置常用 AI 相关分类 */
export const ARXIV_CATEGORIES = [
  { id: 'cs.CL', label: '计算语言学 (cs.CL)' },
  { id: 'cs.AI', label: '人工智能 (cs.AI)' },
  { id: 'cs.LG', label: '机器学习 (cs.LG)' },
  { id: 'cs.CV', label: '计算机视觉 (cs.CV)' },
  { id: 'cs.IR', label: '信息检索 (cs.IR)' },
  { id: 'cs.NE', label: '神经网络与进化计算 (cs.NE)' },
  { id: 'cs.MA', label: '多智能体系统 (cs.MA)' },
  { id: 'stat.ML', label: '统计机器学习 (stat.ML)' },
] as const;

export type ArxivCategory = string;

/** 公告条目的类型 */
export type AnnounceType = 'new' | 'cross' | 'replace' | 'replace-cross';

/** 一个论文关注（领域查询）*/
export interface WatchDto {
  id: string;
  name: string;
  /** 要查询的 arXiv 分类列表，例如 ["cs.CL","cs.LG"] */
  categories: ArxivCategory[];
  /** 包含词：标题和摘要里必须全部出现（大小写不敏感） */
  includeWords: string[];
  /** 排除词：标题或摘要里出现任一则排除 */
  excludeWords: string[];
  /** 可选作者关键词：作者字段里出现任一则加权（空数组=不限） */
  authors: string[];
  /** 是否对 replace 类型的公告也提醒 */
  includeReplace: boolean;
  enabled: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** 一篇论文的卡片数据 */
export interface PaperEntryDto {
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
  seenAt: number | null;
  /** 命中了哪些关注（watch id 列表） */
  matchedWatches: string[];
  /** 命中了哪些关键词，用于高亮显示 */
  matchedWords: string[];
}

/** 一次公告日一个分类的检查结果 */
export interface CheckResult {
  announceDate: string;
  category: string;
  fetchedAt: number | null;
  total: number;
  matched: number;
  failure: string | null;
}

/** 论文页按公告日分组的视图条目 */
export interface PaperDayDto {
  date: string;
  /** 该日期所有检查到的条目总数 */
  total: number;
  /** 匹配的条目数 */
  matched: number;
  papers: PaperEntryDto[];
  checks: CheckResult[];
}

export interface PaperSettings {
  /** 是否开启自动检查 */
  enabled: boolean;
  /** 自动检查时间：本地时 hour（默认 9） */
  checkHour: number;
}

export const DEFAULT_PAPER_SETTINGS: PaperSettings = {
  enabled: false,
  checkHour: 9,
};

/** 一次手动或自动检查的触发结果 */
export type CheckTrigger = 'auto' | 'manual';

/** 收藏条目 */
export type FavoriteKind = 'paper' | 'reading_item' | 'reading_point' | 'text' | 'link';

export interface FavoriteDto {
  id: string;
  kind: FavoriteKind;
  /** 外键：arXiv id / reading item id / "itemId:ord" / 文本本身 / 链接 */
  refKey: string;
  /** 供显示的标签：论文标题 / 文章标题 / 要点节选 / 文本节选 / URL */
  refLabel: string;
  note: string;
  tags: string[];
  url: string | null;
  createdAt: number;
  updatedAt: number;
}
