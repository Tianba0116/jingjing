// 宠物头顶的气泡与主进程之间的 IPC 约定。只放常量和类型。

export const SpeechIpc = {
  /** 主进程 → 渲染层：要显示的一句话（SpeechMessage） */
  show: 'speech:show',
  /** 渲染层 → 主进程：内容尺寸变化（{ width, height }，DIP） */
  resize: 'speech:resize',
  /** 渲染层 → 主进程：点了气泡（打开对话窗口） */
  click: 'speech:click',
} as const;

export interface SpeechMessage {
  text: string;
  /** reply：对话回复的开头，点它打开对话；reaction：轻互动的短反应；reading：喂资料、读完了（点它打开读书卡片） */
  kind: 'reply' | 'reaction' | 'reading';
  /** 这条有没有被截断（点开看完整内容） */
  truncated: boolean;
}

export interface SpeechBridge {
  onShow(listener: (message: SpeechMessage) => void): () => void;
  resize(size: { width: number; height: number }): void;
  click(): void;
}

/** 头顶气泡最多显示的字数（长回复只显示开头） */
export const SPEECH_MAX_CHARS = 40;
