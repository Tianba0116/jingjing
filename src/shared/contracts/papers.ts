// arXiv 论文提醒的数据约定。只放类型和常量。

/** 可以关注的 arXiv 分类：只能从这里选（编号会拼进 arxiv.org 的网址，不接受随手输入的） */
export const ARXIV_CATEGORIES: ReadonlyArray<{ id: string; name: string; group: string }> = [
  { id: 'cs.CL', name: '计算语言学', group: '计算机' },
  { id: 'cs.AI', name: '人工智能', group: '计算机' },
  { id: 'cs.LG', name: '机器学习', group: '计算机' },
  { id: 'cs.CV', name: '计算机视觉', group: '计算机' },
  { id: 'cs.IR', name: '信息检索', group: '计算机' },
  { id: 'cs.NE', name: '神经网络与进化计算', group: '计算机' },
  { id: 'cs.MA', name: '多智能体系统', group: '计算机' },
  { id: 'cs.RO', name: '机器人', group: '计算机' },
  { id: 'cs.HC', name: '人机交互', group: '计算机' },
  { id: 'cs.SE', name: '软件工程', group: '计算机' },
  { id: 'cs.CR', name: '密码学与安全', group: '计算机' },
  { id: 'cs.DB', name: '数据库', group: '计算机' },
  { id: 'cs.DC', name: '分布式与并行计算', group: '计算机' },
  { id: 'cs.DS', name: '数据结构与算法', group: '计算机' },
  { id: 'cs.PL', name: '编程语言', group: '计算机' },
  { id: 'cs.NI', name: '网络与互联网架构', group: '计算机' },
  { id: 'cs.AR', name: '硬件架构', group: '计算机' },
  { id: 'cs.GR', name: '图形学', group: '计算机' },
  { id: 'cs.SD', name: '声音', group: '计算机' },
  { id: 'cs.MM', name: '多媒体', group: '计算机' },
  { id: 'cs.CY', name: '计算机与社会', group: '计算机' },
  { id: 'cs.SI', name: '社会与信息网络', group: '计算机' },
  { id: 'cs.GT', name: '博弈论', group: '计算机' },
  { id: 'cs.LO', name: '逻辑', group: '计算机' },
  { id: 'cs.IT', name: '信息论', group: '计算机' },
  { id: 'cs.CE', name: '计算工程与金融', group: '计算机' },
  { id: 'stat.ML', name: '统计机器学习', group: '统计' },
  { id: 'stat.ME', name: '统计方法', group: '统计' },
  { id: 'stat.AP', name: '统计应用', group: '统计' },
  { id: 'stat.CO', name: '统计计算', group: '统计' },
  { id: 'eess.AS', name: '音频与语音处理', group: '电子工程' },
  { id: 'eess.IV', name: '图像与视频处理', group: '电子工程' },
  { id: 'eess.SP', name: '信号处理', group: '电子工程' },
  { id: 'eess.SY', name: '系统与控制', group: '电子工程' },
  { id: 'math.OC', name: '优化与控制', group: '数学' },
  { id: 'math.ST', name: '统计理论', group: '数学' },
  { id: 'math.NA', name: '数值分析', group: '数学' },
  { id: 'quant-ph', name: '量子物理', group: '物理' },
  { id: 'physics.comp-ph', name: '计算物理', group: '物理' },
  { id: 'q-bio.NC', name: '神经元与认知', group: '生物' },
  { id: 'q-bio.QM', name: '定量方法', group: '生物' },
  { id: 'econ.EM', name: '计量经济学', group: '经济' },
];

export function categoryName(id: string): string {
  return ARXIV_CATEGORIES.find((c) => c.id === id)?.name ?? id;
}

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
  /** 为什么排在前面：本地生成；没命中时为空 */
  why: string;
  /** 已经在收藏里 */
  saved: boolean;
  /** 已经交给她读：阅读清单里那一份的 id */
  readingId: string | null;
  /** 看过、不看了 */
  mark: PaperMark | null;
}

/** 一篇论文上你做过的事（收藏和交给她读看收藏、阅读清单本身） */
export type PaperMark = 'seen' | 'dismissed';

/** 这一篇处理过了：不再出现在桌面卡片上 */
export function handled(p: Pick<PaperEntryDto, 'saved' | 'readingId' | 'mark'>): boolean {
  return p.saved || p.readingId !== null || p.mark !== null;
}

/** 一次公告日一个分类的检查结果 */
export interface CheckResult {
  announceDate: string;
  category: string;
  fetchedAt: number | null;
  total: number;
  matched: number;
  /** 没查到的原因；查到了为 null */
  failure: PaperFailure | null;
  /** 原始的出错信息（例如“HTTP 503”），给想细看的人 */
  failureDetail: string | null;
}

/**
 * 没查到论文的原因。offline～unreadable 是这一次请求出的错；stale 是页面还停在上一次公告；
 * no_update 是看了一整天页面都没换（通常是 arXiv 的假日）。
 */
export const PAPER_FAILURES = ['offline', 'timeout', 'refused', 'rate_limited', 'server', 'not_found', 'unreadable', 'stale', 'no_update'] as const;
export type PaperFailure = (typeof PAPER_FAILURES)[number];

/** 每种原因怎么跟你说：是什么、为什么、你可以做什么 */
export const PAPER_FAILURE_TEXT: Record<PaperFailure, { title: string; why: string; fix: string }> = {
  offline: {
    title: '连不上 arXiv',
    why: '这台电脑现在打不开 arxiv.org：可能没联网、网络要先登录，或者你的网络里 arxiv.org 打不开（有的网络要用代理）。',
    fix: '确认能上网后再查一次；要用代理的话，在系统设置里设好，应用会跟着系统的代理走。',
  },
  timeout: {
    title: 'arXiv 太久没回应',
    why: '等了 30 秒，arxiv.org 还没把页面传回来：可能网络慢，也可能 arXiv 那边正忙。',
    fix: '过一会儿再查一次。',
  },
  refused: {
    title: 'arXiv 拒绝了这次访问',
    why: 'arxiv.org 回复“禁止访问”。通常是同一个网络里访问 arXiv 太频繁（例如公司、学校共用一个出口），或者这个网络被 arXiv 限制了。',
    fix: '过一两个小时再试，或者换个网络试试。',
  },
  rate_limited: {
    title: 'arXiv 让慢一点',
    why: 'arxiv.org 说访问太频繁，要等一会儿。',
    fix: '过半小时再查；开着每天自动查的话，它会自己等着再看。',
  },
  server: {
    title: 'arXiv 那边出了问题',
    why: 'arxiv.org 暂时出错，不是你这边的问题；arXiv 维护的时候也会这样。',
    fix: '过一会儿再查一次。',
  },
  not_found: {
    title: 'arXiv 上没有这个分类的列表',
    why: '找不到这个分类的新论文列表，这个分类可能改名或者合并了。',
    fix: '改一下关注，换一个分类。',
  },
  unreadable: {
    title: '认不出 arXiv 的页面',
    why: '页面拿到了，但认不出上面的公告日和论文，可能 arXiv 改了页面的样子。',
    fix: '这需要更新应用才能修好；在这之前可以直接去 arxiv.org 看。',
  },
  stale: {
    title: 'arXiv 还没更新',
    why: 'arXiv 每个工作日更新一次新论文列表，页面还停在上一次公告。',
    fix: '不用做什么，开着每天自动查的话每 30 分钟会再看一次。',
  },
  no_update: {
    title: 'arXiv 这一天没有新论文',
    why: '看了好几个小时，页面一直停在上一次公告，通常是 arXiv 的假日或者系统维护。',
    fix: '下一个工作日会照常查。',
  },
};

/** 这一次没查到的情况：哪种原因、哪些分类、原始信息；manual 表示是你点“立即查一次”时出的 */
export interface PaperProblem {
  kind: PaperFailure;
  categories: string[];
  detail: string | null;
  manual: boolean;
  /** 页面上还是哪一天的（stale、no_update 时有） */
  pageDate: string | null;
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
  /** 早上几点以后告诉你（本地钟点，默认 9） */
  deliverHour: number;
  /** 第一次加关注时已经问过要不要每天查 */
  asked: boolean;
}

export const DEFAULT_PAPER_SETTINGS: PaperSettings = {
  enabled: false,
  deliverHour: 9,
  asked: false,
};

export const DELIVER_HOURS = [6, 7, 8, 9, 10, 11, 12] as const;

/** “今天的论文”里最相关的一篇：链接由本地记录给出 */
export interface PaperPick {
  arxivId: string;
  title: string;
  url: string;
  /** 为什么排在前面：本地生成，例如“标题里有“retrieval”（关注：检索）” */
  why: string;
}

/** 一个公告日的“今天的论文” */
export interface PaperDigestDto {
  announceDate: string;
  /** 去重后和关注有关的篇数 */
  matched: number;
  top: PaperPick[];
  /** 命中的关注名称 */
  watchNames: string[];
}

/** 这一次公告查得怎么样：论文页顶上显示 */
export interface PaperCheckStatus {
  announceDate: string;
  /** checking 正在查；waiting 还没更新或失败，过一会儿再看；done 查完；gave_up 今天不再自动查 */
  state: 'checking' | 'waiting' | 'done' | 'gave_up';
  attempts: number;
  nextAt: number | null;
  /** 最近一次（自动或手动）没查到的原因；都查到了为 null */
  problem: PaperProblem | null;
  updatedAt: number;
  /** arXiv 一般什么时候换成这一次公告（本机时间戳），用来告诉你大概几点能有 */
  updatesAt: number;
}

/** 桌面论文卡片上一次最多几篇 */
export const CARD_PICKS = 5;

/** 桌面论文卡片：最近一次公告里还没处理的、最相关的几篇 */
export interface PaperCardDto {
  /** 自动检查开着、有关注 */
  enabled: boolean;
  hasWatches: boolean;
  /** 卡片上显示的公告日（最近一次有论文的）；还没有时为 null */
  announceDate: string | null;
  /** 这一次公告查得怎么样（最近一次公告还没查完时有用） */
  status: PaperCheckStatus | null;
  /** 现在是周末：显示的是周五的 */
  weekend: boolean;
  /** 和关注有关的篇数 */
  matched: number;
  items: PaperEntryDto[];
  /** 还没处理、没放上卡片的 */
  remaining: number;
  /** 这一天处理过的：收藏了、交给她的、看过的、不看了的 */
  done: { saved: number; reading: number; seen: number; dismissed: number };
  /** 这一天信箱里的那一条和是否已读：展开卡片就记为已读 */
  inboxItemId: string | null;
  unread: boolean;
}

/** 正在编辑的关注：预览用 */
export interface WatchDraft {
  categories: string[];
  includeWords: string[];
  excludeWords: string[];
  authors: string[];
  includeReplace: boolean;
}

/** 按本机最近一次公告，这个关注会命中哪些 */
export interface WatchPreviewDto {
  /** 用来预览的公告日；本机还没有查到过任何公告时为 null */
  announceDate: string | null;
  /** 选中的分类里这一天共几篇 */
  total: number;
  matched: number;
  /** 最相关的几篇 */
  top: Array<{ arxivId: string; title: string; why: string }>;
  /** 这一天还没查过的分类：下次查时才有 */
  unchecked: string[];
}

/** 这一次公告还没查到的分类 */
export interface PaperToCheck {
  announceDate: string;
  categories: string[];
}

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
