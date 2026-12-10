// 宠物窗口与主进程之间的 IPC 约定。
// 本文件会被沙箱化的 preload 引用，只能放常量和类型，不要引入第三方依赖。

export const PetIpc = {
  /** 渲染层 → 主进程：页面已就绪，请推送当前外观 */
  ready: 'pet:ready',
  /** 渲染层 → 主进程：按下后移动超过阈值，开始拖动 */
  dragStart: 'pet:drag-start',
  /** 渲染层 → 主进程：松开或指针被取消，结束拖动 */
  dragEnd: 'pet:drag-end',
  /** 渲染层 → 主进程：指针是否位于角色的交互轮廓内（boolean） */
  setInteractive: 'pet:set-interactive',
  /** 渲染层 → 主进程：在角色上右键，弹出菜单 */
  openMenu: 'pet:open-menu',
  /** 渲染层 → 主进程：单击（触碰）宠物，打开或收起对话 */
  touched: 'pet:touched',
  /** 渲染层 → 主进程：轻互动（PetReaction），主进程在头顶气泡里说一句 */
  reaction: 'pet:reaction',
  /** 渲染层 → 主进程：有东西拖到宠物身上并松手（FeedPayload） */
  feed: 'pet:feed',
  /** 主进程 → 渲染层：PetEvent */
  event: 'pet:event',
} as const;

/** 拖到宠物身上的东西：文件只传路径，由主进程读取；链接和文字原样传 */
export interface FeedPayload {
  paths: string[];
  uris: string[];
  text: string | null;
}

/** 一次最多接住几份、各项长度上限 */
export const FEED_LIMITS = { items: 20, pathChars: 1024, uriChars: 2048, textChars: 50_000 } as const;

/** 宠物正在做的事：reading 在读；null 没事 */
export type PetActivity = 'reading' | null;

/** 轻互动：摸头、戳一下、连续戳、喂零食；cheer 是你在桌面卡片上做完一件事时她开心一下 */
export type PetReaction = 'pat' | 'poke' | 'pokeMany' | 'feed' | 'cheer';

export type PetEvent =
  /** 主进程因锁屏、睡眠、窗口隐藏等原因结束了拖动 */
  | { type: 'drag-cancelled' }
  /** 宠物被找回，或用户再次启动了应用 */
  | { type: 'summoned' }
  /** 外观设置：应用内“降低动态效果” */
  | { type: 'appearance'; reducedMotion: boolean }
  /** 信箱未读数：大于 0 时宠物显示未读标记 */
  | { type: 'inbox'; unread: number }
  /** 眼睛看向鼠标：dx、dy 在 -1～1；null 表示看正前方 */
  | { type: 'look'; dx: number; dy: number } | { type: 'look'; dx: null; dy: null }
  /** 主进程发起的轻互动（右键菜单“喂零食”） */
  | { type: 'react'; reaction: PetReaction }
  /** 有东西从别处拖过来、正在宠物上方：窗口临时接收拖放，可以准备张嘴 */
  | { type: 'catching'; active: boolean }
  /** 宠物正在做的事（例如在读） */
  | { type: 'activity'; activity: PetActivity }
  /** 拖进来的东西处理结果：accepted 吞下；refused 一样都吃不了（摇头） */
  | { type: 'fed'; result: 'accepted' | 'refused' };

/** preload 暴露给宠物窗口的接口（window.petBridge） */
export interface PetBridge {
  ready(): void;
  dragStart(): void;
  dragEnd(): void;
  setInteractive(interactive: boolean): void;
  openMenu(): void;
  touched(): void;
  reaction(kind: PetReaction): void;
  /** 把拖进来的东西交给主进程；文件用 File 对象，由 preload 换成路径（webUtils.getPathForFile） */
  feed(items: { files: File[]; uris: string[]; text: string | null }): void;
  /** 返回取消订阅函数 */
  onEvent(listener: (event: PetEvent) => void): () => void;
}
