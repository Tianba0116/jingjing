// 气泡窗口（宠物旁的到期提醒、每日简报）与主进程之间的 IPC 约定。只放常量和类型。

import type { CommandResult } from './command';
import type { BriefLine, BubbleItem } from './reminders';

export const BubbleIpc = {
  /** 主进程 → 渲染层：要显示的项（BubbleItem[]） */
  items: 'bubble:items',
  /** 渲染层 → 主进程：这些项已经实际渲染（string[] inboxId） */
  shown: 'bubble:shown',
  /** 渲染层 → 主进程：内容高度变化（number，DIP） */
  resize: 'bubble:resize',
  /** 渲染层 → 主进程：关闭气泡（不改变已读状态） */
  close: 'bubble:close',
  /** 渲染层 → 主进程：打开小窝的信箱 */
  openInbox: 'bubble:open-inbox',
  /** 渲染层 → 主进程：(inboxId) 跟进“去聊聊” */
  openFollowUp: 'bubble:open-follow-up',
  /** 渲染层 → 主进程：(view) 每日简报里点了某一行，打开小窝对应的页面 */
  openNest: 'bubble:open-nest',
  /** 渲染层 → 主进程：(deliveryId) 她主动说的话点了“看看”或“去聊聊” */
  openCompanion: 'bubble:open-companion',
  /** 渲染层 → 主进程：今天的论文“放到桌面上”：打开桌面论文卡片 */
  papersToDesk: 'bubble:papers-to-desk',
  /** 渲染层 → 主进程（invoke）：执行允许的命令 (name, input, operationId) */
  command: 'bubble:command',
} as const;

/** 气泡里允许执行的命令 */
export const BUBBLE_COMMANDS = [
  'inbox.markRead',
  'reminders.snooze',
  'tasks.setStatus',
  'focus.start',
  'pomodoro.next',
  'pomodoro.stop',
  'proactive.feedback',
  'proactive.consent',
  'proactive.mute',
  'paper.save',
] as const;

export interface BubbleBridge {
  onItems(listener: (items: BubbleItem[]) => void): () => void;
  shown(inboxIds: string[]): void;
  resize(height: number): void;
  close(): void;
  openInbox(): void;
  openFollowUp(inboxId: string): void;
  openNest(view: BriefLine['view']): void;
  openCompanion(deliveryId: string): void;
  papersToDesk(): void;
  command<T = unknown>(name: (typeof BUBBLE_COMMANDS)[number], input: unknown, operationId: string): Promise<CommandResult<T>>;
}
