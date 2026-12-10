// 每周回顾的数据约定。只放类型和常量。

import type { BriefLine } from './reminders';

export interface ReviewSettings {
  enabled: boolean;
  /** 星期几生成：1 周一 … 7 周日 */
  weekday: number;
  hour: number;
  minute: number;
  /** 让宠物加一句总结：会产生模型用量，默认关闭 */
  modelSummary: boolean;
}

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = { enabled: true, weekday: 7, hour: 20, minute: 0, modelSummary: false };

/**
 * 宠物总结的状态：off 没开启；pending 等待生成；done 已生成；
 * skipped 没有生成（没配模型、到了上限）；failed 请求失败。
 */
export type ReviewSummary =
  | { status: 'off' }
  | { status: 'pending'; attempts: number }
  | { status: 'done'; text: string }
  | { status: 'skipped' | 'failed'; reason: string };

/** 回顾卡片：内容在生成时写入，以后看到的是当时的样子 */
export interface WeeklyReviewDto {
  /** 这一周的标识：生成时刻所在的本地日期 */
  key: string;
  title: string;
  /** 覆盖的范围 [from, to) */
  from: number;
  to: number;
  lines: BriefLine[];
  summary: ReviewSummary;
}

export const REVIEW_WEEKDAY_TEXT = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
/** 每张回顾覆盖的天数 */
export const REVIEW_SPAN_DAYS = 7;
/** 每一类最多列出几条 */
export const REVIEW_LIST_MAX = 5;
/** 宠物总结最多几个字 */
export const REVIEW_SUMMARY_MAX = 120;
