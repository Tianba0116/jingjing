// 提醒与信箱的数据约定。只放类型和常量。

import type { FocusDto, PomodoroDto } from './focus';
import type { PaperDigestDto } from './papers';
import type { CompanionBubble, CompanionInboxDto } from './proactive';
import type { RecurrenceRule } from './recurrence';
import type { WeeklyReviewDto } from './review';
import type { ReadingItemDto } from './reading';

export type ReminderStatus = 'scheduled' | 'materialized' | 'cancelled';

export interface ReminderDto {
  id: string;
  /** reminder：提醒；follow_up：约定跟进，content 是跟进的目的 */
  kind: 'reminder' | 'follow_up';
  content: string;
  /** 一次性提醒的时间；重复提醒的下一次时间 */
  dueAt: number;
  timeZone: string;
  /** 重复提醒：scheduled 表示仍在重复；materialized 表示已结束（到了结束日期或次数）；cancelled 表示已停止 */
  status: ReminderStatus;
  /** 取消原因：user（用户取消）、target_deleted（关联待办被删除） */
  cancelReason: string | null;
  task: { id: string; title: string; deleted: boolean } | null;
  /** 跟进关联的事项 */
  topic: { id: string; title: string; gone: boolean } | null;
  /** on_target_closed：对象完成后自动取消；none：完成后复盘 */
  stopPolicy: 'on_target_closed' | 'none';
  /** 重复规则和中文描述；一次性提醒为 null */
  recurrence: { rule: RecurrenceRule; text: string } | null;
  /** 重复提醒已经到期的次数 */
  occurrenceCount: number;
  /** 健康提醒的类别，例如 health:water；普通提醒为 null */
  category: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type InboxStatus = 'unread' | 'read' | 'dismissed' | 'invalidated';

/** 每日简报、每周回顾的一行：点它打开小窝对应的页面 */
export interface BriefLine {
  text: string;
  view: 'reminders' | 'tasks' | 'topics' | 'inbox' | 'focus' | 'papers';
}

export interface InboxItemDto {
  id: string;
  /**
   * reminder 提醒到期；follow_up 跟进到期；auto_cancelled 跟进因对象完成或删除而自动取消；
   * focus / focus_paused 专注；brief 每日简报；
   * pomodoro_break 番茄钟休息结束；weekly_review 每周回顾
   */
  category:
    | 'reminder'
    | 'follow_up'
    | 'auto_cancelled'
    | 'focus'
    | 'focus_paused'
    | 'brief'
    | 'pomodoro_break'
    | 'weekly_review'
    | 'reading'
    | 'companion'
    | 'paper';
  status: InboxStatus;
  /** 这张卡片对应的到期时间（入箱时的版本） */
  dueAt: number | null;
  createdAt: number;
  readAt: number | null;
  /** 提醒的当前状态：卡片按实体当前状态渲染，不用旧副本 */
  reminder: ReminderDto | null;
  /** 提醒在入箱之后被改期、推迟或取消：只显示状态，不保留操作按钮 */
  stale: boolean;
  /** 跟进：按对象的最新状态生成的问题；自动取消：说明原因；重复提醒：错过的次数 */
  text?: string;
  /** 专注结束或因时间调整暂停 */
  focus?: FocusDto | null;
  /** 每日简报的各行 */
  brief?: BriefLine[];
  /** 番茄钟休息结束：循环的当前状态 */
  pomodoro?: PomodoroDto | null;
  /** 每周回顾 */
  review?: WeeklyReviewDto | null;
  /** 喂给宠物的资料：读完、读不了、需要你回应 */
  reading?: ReadingItemDto | null;
  /** 她主动找你说的话：依据和去哪里看 */
  companion?: CompanionInboxDto | null;
  /** arXiv 新论文：这一天的篇数和最相关的几篇 */
  paper?: PaperDigestDto | null;
}

/** 番茄钟在气泡里的状态：决定显示“开始下一轮”“结束循环” */
export interface BubblePomodoro {
  cycleId: string;
  /** 刚结束（或下一轮之前）的轮次 */
  round: number;
  /** 循环仍在进行中 */
  active: boolean;
  /** 正在等你开始下一轮 */
  waiting: boolean;
  /** 这一轮之后休息几分钟；不休息（离开期间到期）为 null */
  breakMinutes: number | null;
  revision: number;
}

/** 气泡中的一项 */
export interface BubbleItem {
  inboxId: string;
  /** pomodoro：番茄钟休息结束 */
  kind: 'reminder' | 'follow_up' | 'focus' | 'brief' | 'pomodoro' | 'companion' | 'papers';
  /** 她主动找你说的一句话 */
  companion?: CompanionBubble;
  /** arXiv 新论文：篇数和最相关的几篇 */
  papers?: PaperDigestDto;
  /** 番茄钟的一轮结束、休息结束 */
  pomodoro?: BubblePomodoro;
  /** 提醒或跟进的 id；专注时是会话 id；简报时是本地日期 */
  reminderId: string;
  /** 专注结束：关联的待办（可以在气泡上直接完成） */
  task?: { id: string; title: string; status: 'open' | 'done' } | null;
  /** 专注结束：计划分钟数（“再来一轮”用） */
  plannedMinutes?: number;
  /** 每日简报的各行 */
  lines?: BriefLine[];
  content: string;
  dueAt: number;
}

export const REMINDER_CONTENT_MAX = 200;
/** 应用未运行期间错过的提醒：24 小时内的汇总提示一次，更早的只进入信箱 */
export const MISSED_POPUP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SNOOZE_OPTIONS_MINUTES = [10, 30, 60] as const;
