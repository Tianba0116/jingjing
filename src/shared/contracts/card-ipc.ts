// 桌面卡片窗口与主进程之间的 IPC 约定：只放类型和通道名。

import type { CommandResult, DataTopic } from './command';
import type { DeskCardId } from './countdowns';
import type { NestRecordRef } from './nest-ipc';

export const CardIpc = {
  /** 渲染层 → 主进程（invoke）：执行命令 (name, input, operationId) → CommandResult；只开放卡片上用得到的几个 */
  command: 'card:command',
  /** 渲染层 → 主进程（invoke）：只读查询 (name, input) → 结果 */
  query: 'card:query',
  /** 主进程 → 渲染层：DataTopic[]，对应数据已变化 */
  changed: 'card:changed',
  /** 渲染层 → 主进程（invoke）：这张卡片是哪张、是否置顶 → CardInfo */
  info: 'card:info',
  /** 主进程 → 渲染层：CardInfo 变了（例如在设置里改了置顶） */
  infoChanged: 'card:info-changed',
  /** 渲染层 → 主进程：(onTop: boolean) 切换置顶（自己放时） */
  setOnTop: 'card:set-on-top',
  /** 渲染层 → 主进程：(pinnedOpen: boolean) 跟着宠物时是否一直展开 */
  setPinnedOpen: 'card:set-pinned-open',
  /** 渲染层 → 主进程：关掉这张卡片（以后可以在托盘或设置里再打开） */
  close: 'card:close',
  /** 渲染层 → 主进程：({ width, height }) 内容大小变了（展开、折叠、数据变化），窗口跟着变 */
  resize: 'card:resize',
  /** 渲染层 → 主进程：(OpenNestRequest) 打开小窝 */
  openNest: 'card:open-nest',
  /** 渲染层 → 主进程：({ arxivId, pdf }) 用浏览器打开一篇论文；链接由本机记录给出 */
  openPaper: 'card:open-paper',
  /** 主进程 → 渲染层：展开这张卡片（点了简报那一行、她说的那句话） */
  expand: 'card:expand',
  /** 渲染层 → 主进程：弹出这张卡片的设置菜单（顶栏的设置按钮、右键） */
  openSettings: 'card:open-settings',
} as const;

export interface CardInfo {
  id: DeskCardId;
  onTop: boolean;
  docked: boolean;
  pinnedOpen: boolean;
  /** 跟着宠物时在她哪一边：小签的尖角朝向她 */
  side: 'left' | 'right' | null;
}

/** 打开小窝的哪一页，或者直接打开某一条的详情 */
export type CardOpenNest = { page: 'plan' } | { page: 'focus' } | { page: 'papers' } | { detail: NestRecordRef } | { create: 'countdown' };

/** 卡片上能执行的命令：勾待办、专注和番茄钟的暂停 / 继续 / 结束；论文的收藏、交给她读、看过、不看了 */
export const CARD_COMMANDS = [
  'tasks.setStatus',
  'focus.pause',
  'focus.resume',
  'focus.finish',
  'pomodoro.stop',
  'paper.mark',
  'paper.save',
  'paper.read',
  'inbox.markRead',
] as const;

export interface CardBridge {
  command<T = unknown>(name: (typeof CARD_COMMANDS)[number], input: unknown, operationId: string): Promise<CommandResult<T>>;
  query<T = unknown>(name: string, input: unknown): Promise<T>;
  onChanged(listener: (topics: DataTopic[]) => void): () => void;
  info(): Promise<CardInfo>;
  onInfo(listener: (info: CardInfo) => void): () => void;
  setOnTop(onTop: boolean): void;
  setPinnedOpen(pinnedOpen: boolean): void;
  close(): void;
  resize(size: { width: number; height: number }): void;
  openNest(target: CardOpenNest): void;
  openPaper(arxivId: string, pdf: boolean): void;
  onExpand(listener: () => void): () => void;
  openSettings(): void;
}
