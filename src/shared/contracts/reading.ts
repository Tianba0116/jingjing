// 喂给宠物、阅读清单的数据约定。只放类型和常量。

/** 资料从哪里来：本地文件、链接、一段文字 */
export type ContentOrigin = 'file' | 'link' | 'text';

/** 资料的种类：决定读书卡片的结构 */
export type ContentKind = 'paper' | 'article' | 'text';

/**
 * 阅读任务的状态：queued 排队；reading 读取中；summarizing 总结中；done 完成；
 * saved 只保存没总结（稍后读、没配模型、用户选了只存）；failed 失败；stopped 用户叫停；
 * waiting_consent 等你同意把本地文件发给模型；waiting_confirm 细读前等你确认用量
 */
export type ReadingState =
  | 'queued'
  | 'reading'
  | 'summarizing'
  | 'done'
  | 'saved'
  | 'failed'
  | 'stopped'
  | 'waiting_consent'
  | 'waiting_confirm';

/** 读不了的原因，每一种都有面向用户的说明 */
export type ReadFailure =
  | 'NOT_FOUND'
  | 'TOO_LARGE'
  | 'TOO_MANY_PAGES'
  | 'UNSUPPORTED_TYPE'
  | 'ENCRYPTED'
  | 'IMAGE_ONLY'
  | 'NO_CONTENT'
  | 'BLOCKED_ADDRESS'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'HTTP_STATUS'
  | 'LOGIN_REQUIRED'
  | 'PAYWALL'
  | 'VERIFICATION'
  | 'DELETED'
  | 'MODEL'
  | 'LIMIT';

export const READ_FAILURE_TEXT: Record<ReadFailure, string> = {
  NOT_FOUND: '找不到这个文件了，可能被移动或删除',
  TOO_LARGE: '这份太大了，我一口吃不下（文件不超过 50 MB）',
  TOO_MANY_PAGES: '这份太长了（超过 300 页），我暂时读不完',
  UNSUPPORTED_TYPE: '这个格式我还不会读，现在只会读 PDF、txt、md 和网页',
  ENCRYPTED: '这份 PDF 加了密码，我打不开',
  IMAGE_ONLY: '这份主要是图片（可能是扫描件），我读不出文字',
  NO_CONTENT: '没在里面找到能读的文字',
  BLOCKED_ADDRESS: '这个地址指向本机或局域网，为了安全我不去读',
  NETWORK: '网络没连上，等网好了可以再喂我一次',
  TIMEOUT: '这个网页太久没响应',
  HTTP_STATUS: '这个网页打不开',
  LOGIN_REQUIRED: '这篇要登录才能看，可以复制正文喂我',
  PAYWALL: '这篇要付费才能看全文，可以复制正文喂我',
  VERIFICATION: '网站要求先验证（比如“环境异常”），可以复制正文喂我',
  DELETED: '这篇已经被删除或无法查看了',
  MODEL: '总结的时候出了点问题，可以稍后重试',
  LIMIT: '今天的模型用量到了上限，资料先存下了，可以在设置里今天临时放开后再读',
};

/** 读书卡片里的一条要点：出处是本地切好的片段 */
export interface ReadingPoint {
  /** 小标题，例如“方法”；文章类为空 */
  label: string | null;
  text: string;
  /** 引用的片段编号（content_chunks.ord） */
  chunks: number[];
  /** 出处说明，例如“第 3 页”“第 5 段” */
  where: string;
}

export interface ReadingSummaryDto {
  depth: 'quick' | 'full';
  oneLine: string;
  points: ReadingPoint[];
  keywords: string[];
  /** 只基于前 N 字（快速读或超长时） */
  truncatedAt: number | null;
  model: string | null;
  createdAt: number;
}

export interface ReadingItemDto {
  id: string;
  origin: ContentOrigin;
  kind: ContentKind;
  title: string;
  authors: string | null;
  /** 公众号、网站或期刊名 */
  source: string | null;
  publishedAt: number | null;
  /** 链接（只允许 http/https）；文件为 null */
  url: string | null;
  /** 本地文件的位置；只记位置，不复制文件 */
  filePath: string | null;
  fileExists: boolean | null;
  pages: number | null;
  chars: number;
  /** 正文还在（用于追问）；超过保留期后只剩卡片 */
  hasText: boolean;
  state: ReadingState;
  failure: ReadFailure | null;
  failureText: string | null;
  /** 读取或总结进度，例如“第 12/30 页” */
  progress: string | null;
  summary: ReadingSummaryDto | null;
  /** 细读前估计的用量（tokens） */
  fullEstimate: number | null;
  readAt: number | null;
  addedAt: number;
  updatedAt: number;
}

/** 片段（展开出处时显示） */
export interface ReadingChunkDto {
  ord: number;
  where: string;
  text: string;
}

/** 喂进来以后默认做什么：read 读；save 只存；ask 先问（较短的文字） */
export type FeedIntent = 'read' | 'save';

/** 一次能喂多少 */
export const READING_LIMITS = {
  fileBytes: 50 * 1024 * 1024,
  pdfPages: 300,
  textChars: 50_000,
  /** 短于这个字数的文字先问用户想怎么处理 */
  shortTextChars: 300,
  /** 快速读最多送多少字给模型 */
  quickChars: 12_000,
  /** 细读时每段多少字 */
  fullSegmentChars: 10_000,
  /** 片段大小（出处和追问的单位） */
  chunkChars: 800,
} as const;

/** 本地文件内容发给模型前的确认 */
export type FileConsent = 'ask' | 'always' | 'never';

export interface ReadingSettings {
  fileConsent: FileConsent;
  /** 网页正文保留天数；null 表示永久，0 表示不保留 */
  webTextDays: number | null;
}

export const DEFAULT_READING_SETTINGS: ReadingSettings = { fileConsent: 'ask', webTextDays: 30 };
