// 事项与记忆的数据约定。只放类型和常量。

export type TopicStatus = 'active' | 'done' | 'archived';

/** 记录来自哪次对话或哪次表单操作 */
export interface SourceDto {
  type: 'conversation' | 'ui';
  /** 来源消息的原文（截断）；消息已删除时为 null */
  messageText: string | null;
  at: number;
  /** 在“问问这篇”里记下的：来源资料 */
  reading?: { id: string; title: string } | null;
}

export interface TopicDto {
  id: string;
  title: string;
  status: TopicStatus;
  progressNote: string;
  progressUpdatedAt: number | null;
  completedAt: number | null;
  forgottenAt: number | null;
  /** 用户允许她主动问问这件事的进展 */
  checkinAllowed: boolean;
  source: SourceDto;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface TopicDetailDto extends TopicDto {
  tasks: Array<{ id: string; title: string; status: 'open' | 'done' }>;
  /** 尚未到期的跟进 */
  followUps: Array<{ id: string; content: string; dueAt: number; revision: number; stopPolicy: StopPolicy }>;
}

export interface MemoryDto {
  id: string;
  content: string;
  expiresAt: number | null;
  /** 说的是哪一天（本地日历 YYYY-MM-DD），由本地按说话时的时间换算 */
  eventDate: string | null;
  /** 已过期：不再用于对话，但仍可以查看 */
  expired: boolean;
  forgottenAt: number | null;
  source: SourceDto;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** on_target_closed：事项或待办完成、删除、归档后自动取消；none：完成后复盘，不取消 */
export type StopPolicy = 'on_target_closed' | 'none';

export const TOPIC_TITLE_MAX = 100;
export const TOPIC_PROGRESS_MAX = 1000;
export const MEMORY_CONTENT_MAX = 300;
export const FOLLOW_UP_PURPOSE_MAX = 200;

export const TOPIC_STATUS_LABELS: Record<TopicStatus, string> = { active: '进行中', done: '已完成', archived: '已归档' };
