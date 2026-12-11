// 小窝（CompanionWindow）与主进程之间的 IPC 约定。只放常量和类型。

import type { ConversationStrategy, ModelSettingsDto, ModelSettingsInput, ModelTestResult } from './chat';
import type { CommandResult, DataTopic } from './command';
import type { CountdownDto, DeskCardsPrefs } from './countdowns';
import type { NoteDto, RecycledItem, SearchHit, TaskDto } from './notebook';
import type { FocusDto, PomodoroDto, PomodoroSettings } from './focus';
import type { ReviewSettings } from './review';
import type { HealthDto } from './health';
import type { UsageSummary } from './usage';
import type { ReadingChunkDto, ReadingItemDto, ReadingSettings } from './reading';
import type { MemoryDto, TopicDetailDto, TopicDto } from './memory';
import type { PreferencesDto } from './preferences';
import type { ProactiveStatusDto, ProactiveThreadDto } from './proactive';
import type { InboxItemDto, ReminderDto } from './reminders';
import type { FavoriteDto, PaperCardDto, PaperCheckStatus, PaperDayDto, PaperSettings, PaperToCheck, WatchDraft, WatchDto, WatchPreviewDto } from './papers';

export const NestIpc = {
  /** 渲染层 → 主进程（invoke）：执行命令 (name, input, operationId) → CommandResult */
  command: 'nest:command',
  /** 渲染层 → 主进程（invoke）：只读查询 (name, input) → 结果 */
  query: 'nest:query',
  /** 主进程 → 渲染层：DataTopic[]，对应数据已变化，请重新查询 */
  changed: 'nest:changed',
  /** 主进程 → 渲染层：NestView，切换到指定页面 */
  navigate: 'nest:navigate',
  /** 渲染层 → 主进程（invoke）：系统相关操作（开机启动），见 SystemRequest */
  system: 'nest:system',
  /** 渲染层 → 主进程（invoke）：模型设置，见 ModelRequest */
  model: 'nest:model',
  /** 渲染层 → 主进程（invoke）：(inboxId) 跟进到期后“去聊聊”，打开对话 */
  followUp: 'nest:follow-up',
  /** 渲染层 → 主进程（invoke）：数据导出、恢复、清除，见 DataRequest */
  data: 'nest:data',
  /** 渲染层 → 主进程（invoke）：日常偏好（简报、头顶气泡、眼睛跟随、快速记录快捷键），见 DailyPrefsRequest */
  prefs: 'nest:prefs',
  /** 渲染层 → 主进程（invoke）：阅读相关的系统操作，见 ReadingRequest */
  reading: 'nest:reading',
  /** 主进程 → 渲染层：切到阅读页并打开某一份（{ id }） */
  focusReading: 'nest:focus-reading',
  /** 渲染层 → 主进程（invoke）：(text | null, operationId) 交给她：打开对话并把这句话发出去；text 为 null 只打开对话 */
  ask: 'nest:ask',
  /** 主进程 → 渲染层：NestOpenDetail，在右侧打开这一条的详情或新建（例如点了桌面卡片上的一条） */
  openDetail: 'nest:open-detail',
} as const;

/** 阅读页需要主进程做的事：喂资料、选文件、打开原文、问问这篇 */
export type ReadingRequest =
  | { action: 'add'; url?: string; text?: string; intent: 'read' | 'save' }
  | { action: 'pickFiles' }
  | { action: 'feedPaths'; paths: string[] }
  | { action: 'openFile'; id: string }
  | { action: 'showFile'; id: string }
  | { action: 'openUrl'; id: string }
  | { action: 'openPaper'; arxivId: string; pdf: boolean }
  | { action: 'openFavorite'; id: string }
  | { action: 'ask'; id: string };

export interface ReadingResponse {
  ok: boolean;
  /** 给用户看的一句话，例如“收到 2 份，开始读”“这个格式我还不会读” */
  message: string;
  /** 新加入（或已经有的）那一份，方便界面直接打开 */
  ids?: string[];
}

/** 设置页“日常” */
export interface DailyPrefs {
  briefMode: 'popup' | 'inbox' | 'off';
  headBubble: boolean;
  eyeFollow: boolean;
  /** 快速记录的快捷键（Electron 加速键写法）；null 表示关闭 */
  quickShortcut: string | null;
  /** 快捷键是否注册成功；失败时说明可能被其他程序占用 */
  shortcutRegistered: boolean;
  /** 实际生效的快捷键：默认的被占用时自动改用备选 */
  activeShortcut: string | null;
  /** 改用了备选时，原来被占用的那个 */
  shortcutFallbackFrom: string | null;
  /** 桌面卡片：每张是否显示、是否置顶 */
  deskCards: DeskCardsPrefs;
}

export type DailyPrefsRequest =
  | { action: 'get' }
  | { action: 'set'; patch: Partial<Omit<DailyPrefs, 'shortcutRegistered' | 'activeShortcut' | 'shortcutFallbackFrom'>> };

/** 设置页可选的快捷键：避开 Alt+Space（窗口菜单）和 Ctrl+Space（输入法） */
export const SHORTCUT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'Control+Alt+Space', label: 'Ctrl + Alt + 空格' },
  { value: 'Control+Shift+Space', label: 'Ctrl + Shift + 空格' },
  { value: 'Control+Alt+N', label: 'Ctrl + Alt + N' },
  { value: 'Alt+Shift+Q', label: 'Alt + Shift + Q' },
];

/** 设置页“数据” */
export type DataRequest = { action: 'export' } | { action: 'restore' } | { action: 'clear' } | { action: 'openFolder' };
export type DataResponse = { ok: boolean; message: string };

/** 小窝右侧详情能打开的记录 */
export type NestRecordRef = { kind: 'task' | 'reminder' | 'countdown'; id: string };
/** 右侧打开的：某一条的详情，或者新建一个倒数日（桌面卡片的设置菜单里点了“新建倒数日…”） */
export type NestOpenDetail = NestRecordRef | { kind: 'new'; what: 'countdown' };

export type NestView = 'inbox' | 'reminders' | 'focus' | 'notes' | 'tasks' | 'topics' | 'recycle' | 'settings' | 'reading' | 'papers' | 'favorites';

export type ModelRequest =
  | { action: 'get' }
  | { action: 'save'; input: ModelSettingsInput }
  | { action: 'test'; input: ModelSettingsInput }
  | { action: 'setStrategy'; strategy: ConversationStrategy };

export type ModelResponse =
  | { ok: true; settings: ModelSettingsDto; test?: ModelTestResult }
  | { ok: false; error: string; settings: ModelSettingsDto };

/** 运行条件：开机启动状态与首次提醒时的提示 */
export interface StartupState {
  /** 仅打包版可以设置开机启动 */
  supported: boolean;
  openAtLogin: boolean;
  promptDismissed: boolean;
}

export type SystemRequest =
  | { action: 'getStartup' }
  | { action: 'setOpenAtLogin'; value: boolean }
  | { action: 'dismissStartupPrompt' };

/** 查询名称 → 输入/输出类型 */
export interface NestQueries {
  'notebook.notes': { input: Record<string, never>; output: NoteDto[] };
  'notebook.tasks': { input: Record<string, never>; output: TaskDto[] };
  'notebook.search': { input: { query: string }; output: SearchHit[] };
  'notebook.recycleBin': { input: Record<string, never>; output: RecycledItem[] };
  'reminders.list': { input: Record<string, never>; output: { upcoming: ReminderDto[]; history: ReminderDto[] } };
  'inbox.list': { input: Record<string, never>; output: InboxItemDto[] };
  'inbox.unreadCount': { input: Record<string, never>; output: number };
  'preferences.get': { input: Record<string, never>; output: PreferencesDto };
  'topics.list': { input: Record<string, never>; output: { active: TopicDetailDto[]; closed: TopicDetailDto[]; forgotten: TopicDto[] } };
  'memories.list': { input: Record<string, never>; output: { active: MemoryDto[]; forgotten: MemoryDto[] } };
  'focus.state': { input: Record<string, never>; output: { active: FocusDto | null; recent: FocusDto[] } };
  'chat.settings': { input: Record<string, never>; output: { retentionDays: 30 | 90 | null; messageCount: number } };
  'health.list': { input: Record<string, never>; output: HealthDto[] };
  'countdowns.list': { input: Record<string, never>; output: CountdownDto[] };
  'usage.summary': { input: { timeZone: string }; output: UsageSummary };
  'reading.list': { input: { query: string }; output: ReadingItemDto[] };
  'reading.item': { input: { id: string }; output: ReadingItemDto | null };
  'reading.chunks': { input: { id: string; ords: number[] }; output: ReadingChunkDto[] };
  'reading.settings': { input: Record<string, never>; output: ReadingSettings };
  'pomodoro.state': { input: Record<string, never>; output: { active: PomodoroDto | null; settings: PomodoroSettings } };
  'review.settings': { input: { timeZone: string }; output: ReviewSettings & { nextAt: number | null; weekdayText: string } };
  'paper.watches': { input: Record<string, never>; output: WatchDto[] };
  'paper.settings': { input: Record<string, never>; output: PaperSettings };
  'paper.days': { input: { limit?: number }; output: PaperDayDto[] };
  'paper.day': { input: { date: string }; output: PaperDayDto | null };
  'paper.status': { input: Record<string, never>; output: PaperCheckStatus | null };
  'paper.toCheck': { input: Record<string, never>; output: PaperToCheck };
  'paper.watch.preview': { input: WatchDraft & { name?: string }; output: WatchPreviewDto };
  'paper.card': { input: Record<string, never>; output: PaperCardDto };
  'favorites.list': { input: { query?: string }; output: FavoriteDto[] };
  'proactive.status': { input: Record<string, never>; output: ProactiveStatusDto };
  'proactive.threads': { input: Record<string, never>; output: ProactiveThreadDto[] };
}

export type QueryName = keyof NestQueries;

/** 查询失败时 invoke 抛出的错误里带的代码 */
export type QueryErrorCode = 'UNKNOWN_QUERY' | 'INVALID_INPUT' | 'INTERNAL';

/** preload 暴露给小窝窗口的接口（window.nest） */
export interface NestBridge {
  command<T = unknown>(name: string, input: unknown, operationId: string): Promise<CommandResult<T>>;
  query<K extends QueryName>(name: K, input: NestQueries[K]['input']): Promise<NestQueries[K]['output']>;
  /** 返回取消订阅函数 */
  onChanged(listener: (topics: DataTopic[]) => void): () => void;
  onNavigate(listener: (view: NestView) => void): () => void;
  onOpenDetail(listener: (ref: NestOpenDetail) => void): () => void;
  system(request: SystemRequest): Promise<StartupState>;
  openFollowUp(inboxId: string): Promise<void>;
  data(request: DataRequest): Promise<DataResponse>;
  prefs(request: DailyPrefsRequest): Promise<DailyPrefs>;
  reading(request: ReadingRequest): Promise<ReadingResponse>;
  /** 拖进小窝的文件：preload 换成路径后交给主进程（渲染层不读文件内容） */
  feedFiles(files: File[]): Promise<ReadingResponse>;
  onFocusReading(listener: (id: string) => void): () => void;
  model(request: ModelRequest): Promise<ModelResponse>;
  /** 交给她：和对话窗口走同一个发送入口，结果在对话窗口里显示 */
  ask(text: string | null, operationId: string): Promise<CommandResult>;
}
