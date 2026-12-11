// 小窝窗口（CompanionWindow）：普通可聚焦窗口，按需创建；关闭只隐藏，不退出。
// 渲染层只能通过命名的命令和查询访问数据，不能直接访问数据库或文件。

import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { CommandResult, DataTopic } from '../../shared/contracts/command';
import { CHAT_MESSAGE_MAX } from '../../shared/contracts/chat';
import {
  NestIpc,
  type ModelRequest,
  type ModelResponse,
  type NestView,
  type StartupState,
  type SystemRequest,
} from '../../shared/contracts/nest-ipc';
import type {
  DailyPrefs,
  DailyPrefsRequest,
  DataRequest,
  DataResponse,
  NestOpenDetail,
  ReadingRequest,
  ReadingResponse,
} from '../../shared/contracts/nest-ipc';

const Id = z.string().min(1).max(100);
const ReadingRequestSchema: z.ZodType<ReadingRequest> = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), url: z.string().max(2048).optional(), text: z.string().max(50_000).optional(), intent: z.enum(['read', 'save']) }),
  z.object({ action: z.literal('pickFiles') }),
  z.object({ action: z.literal('feedPaths'), paths: z.array(z.string().min(1).max(1024)).max(20) }),
  z.object({ action: z.literal('openFile'), id: Id }),
  z.object({ action: z.literal('showFile'), id: Id }),
  z.object({ action: z.literal('openUrl'), id: Id }),
  z.object({ action: z.literal('openPaper'), arxivId: z.string().regex(/^[\w./-]{4,40}$/), pdf: z.boolean() }),
  z.object({ action: z.literal('openFavorite'), id: Id }),
  z.object({ action: z.literal('ask'), id: Id }),
]) as z.ZodType<ReadingRequest>;

const DailyPrefsRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get') }),
  z.object({
    action: z.literal('set'),
    patch: z
      .object({
        briefMode: z.enum(['popup', 'inbox', 'off']),
        headBubble: z.boolean(),
        eyeFollow: z.boolean(),
        quickShortcut: z.string().max(60).nullable(),
        deskCards: z.object({ countdown: DeskCardSchema, plan: DeskCardSchema, papers: DeskCardSchema }),
      })
      .partial(),
  }),
]);
import { DeskCardSchema } from '../application/app-prefs';
import type { CommandService } from '../application/commands';
import { QueryError, type QueryService } from '../application/queries';
import { appIconPath } from './app-icon';
import { hardenWebContents } from './web-contents';

const CommandArgs = z.tuple([z.string().max(100), z.unknown(), z.string().max(100)]);
const QueryArgs = z.tuple([z.string().max(100), z.unknown()]);
const SystemRequestSchema: z.ZodType<SystemRequest> = z.discriminatedUnion('action', [
  z.object({ action: z.literal('getStartup') }),
  z.object({ action: z.literal('setOpenAtLogin'), value: z.boolean() }),
  z.object({ action: z.literal('dismissStartupPrompt') }),
]);

/** 小窝可以请求的系统操作，由组合根实现 */
export type SystemActions = (request: SystemRequest) => StartupState;
export type ModelActions = (request: ModelRequest) => Promise<ModelResponse>;

const ModelInputSchema = z.object({
  presetId: z.string().max(50),
  adapterId: z.string().max(50),
  baseUrl: z.string().max(500),
  model: z.string().max(200),
  apiKey: z.string().max(500).optional(),
  consent: z.boolean(),
});
const ModelRequestSchema: z.ZodType<ModelRequest> = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get') }),
  z.object({ action: z.literal('save'), input: ModelInputSchema }),
  z.object({ action: z.literal('test'), input: ModelInputSchema }),
  z.object({ action: z.literal('setStrategy'), strategy: z.enum(['two_phase', 'stream_retract']) }),
]);

const DEFAULT_SIZE = { width: 820, height: 600 };
/** 关上（隐藏）这么久没再打开：整个窗口关掉，把内存还给系统；下次打开在原来的位置重新建 */
const IDLE_CLOSE_MS = 10 * 60_000;


/** 交给她：一句话（null 表示只打开对话）和 operationId */
const AskArgs = z.tuple([z.string().trim().min(1).max(CHAT_MESSAGE_MAX).nullable(), z.string().min(1).max(200)]);
export class CompanionHost {
  private win: BrowserWindow | null = null;
  private quitting = false;
  private pendingView: NestView | null = null;
  /** 页面加载完了：刚建好的窗口在这之前发的页面切换会丢 */
  private loaded = false;
  /** 首帧绘制前调用 show() 在 Windows 上可能无效，等 ready-to-show 再显示 */
  private ready = false;
  private showWhenReady = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 空闲关掉前的位置和大小 */
  private lastPlacement: { bounds: Electron.Rectangle; maximized: boolean } | null = null;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly commands: CommandService,
    private readonly queries: QueryService,
    private readonly system: SystemActions,
    private readonly model: ModelActions,
    private readonly followUp: (inboxId: string) => void = () => undefined,
    private readonly data: (request: DataRequest) => Promise<DataResponse> = async () => ({ ok: false, message: '不可用' }),
    private readonly prefs: ((request: DailyPrefsRequest) => DailyPrefs) | null = null,
    private readonly reading: ((request: ReadingRequest) => Promise<ReadingResponse>) | null = null,
    private readonly ask: ((text: string | null, operationId: string) => CommandResult) | null = null,
  ) {}

  start(): void {
    const onBeforeQuit = (): void => {
      this.quitting = true;
    };
    app.on('before-quit', onBeforeQuit);
    this.disposers.push(() => app.removeListener('before-quit', onBeforeQuit));

    this.handle(NestIpc.command, (_event, ...args) => {
      const [name, input, operationId] = CommandArgs.parse(args);
      // 来源由主进程决定，不信任渲染层自报
      return this.commands.run(name, input, { operationId, origin: 'ui' });
    });
    this.handle(NestIpc.query, (_event, ...args) => {
      const [name, input] = QueryArgs.parse(args);
      try {
        return this.queries.run(name, input);
      } catch (error) {
        if (error instanceof QueryError) throw new Error(`${error.code}: ${error.message}`);
        console.error(`[query] ${name} failed:`, error);
        throw new Error('INTERNAL');
      }
    });

    this.handle(NestIpc.system, (_event, request) => this.system(SystemRequestSchema.parse(request)));
    this.handle(NestIpc.model, (_event, request) => this.model(ModelRequestSchema.parse(request)));
    this.handle(NestIpc.followUp, (_event, inboxId) => this.followUp(z.string().min(1).max(100).parse(inboxId)));
    this.handle(NestIpc.data, (_event, request) =>
      this.data(z.object({ action: z.enum(['export', 'restore', 'clear', 'openFolder']) }).parse(request) as DataRequest),
    );
    this.handle(NestIpc.prefs, (_event, request) => {
      if (!this.prefs) throw new Error('NOT_AVAILABLE');
      return this.prefs(DailyPrefsRequestSchema.parse(request) as DailyPrefsRequest);
    });
    this.handle(NestIpc.reading, (_event, request) => {
      if (!this.reading) throw new Error('NOT_AVAILABLE');
      return this.reading(ReadingRequestSchema.parse(request));
    });

    this.handle(NestIpc.ask, (_event, ...args) => {
      const [text, operationId] = AskArgs.parse(args);
      if (!this.ask) return { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'NOT_AVAILABLE' } satisfies CommandResult;
      return this.ask(text, operationId);
    });

    this.disposers.push(this.commands.onCommitted((topics) => this.broadcast(topics)));
  }

  /** 打开小窝并切到指定页面 */
  open(view?: NestView): void {
    const win = this.ensureWindow();
    if (view) {
      if (!this.loaded || win.webContents.isLoading()) this.pendingView = view;
      else win.webContents.send(NestIpc.navigate, view);
    }
    if (!this.ready) {
      this.showWhenReady = true;
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /** 打开阅读页并展开某一份（点“读完了”的气泡、信箱里的卡片） */
  openReading(id: string): void {
    this.open('reading');
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const send = (): void => win.webContents.send(NestIpc.focusReading, id);
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(send, 300));
    else send();
  }

  /** 打开小窝并在右侧打开某一条的详情（桌面卡片上点了一条） */
  openDetail(ref: NestOpenDetail): void {
    this.open('tasks');
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const send = (): void => win.webContents.send(NestIpc.openDetail, ref);
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(send, 300));
    else send();
  }

  /** 数据变化后通知小窝重新查询（例如其他入口修改了数据） */
  broadcast(topics: readonly DataTopic[]): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send(NestIpc.changed, topics);
  }

  dispose(): void {
    this.clearIdle();
    for (const dispose of this.disposers.splice(0)) dispose();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private closeWhenIdle(win: BrowserWindow): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.quitting || win.isDestroyed() || win.isVisible() || this.win !== win) return;
      this.lastPlacement = { bounds: win.isMaximized() ? win.getNormalBounds() : win.getBounds(), maximized: win.isMaximized() };
      this.win = null;
      win.destroy();
    }, IDLE_CLOSE_MS);
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    // 原来那块显示器已经拔掉了：回到默认位置
    const placed = this.lastPlacement && onSomeDisplay(this.lastPlacement.bounds) ? this.lastPlacement : null;
    const win = new BrowserWindow({
      ...DEFAULT_SIZE,
      x: Math.round(area.x + (area.width - DEFAULT_SIZE.width) / 2),
      y: Math.round(area.y + (area.height - DEFAULT_SIZE.height) / 2),
      ...placed?.bounds,
      minWidth: 560,
      minHeight: 420,
      show: false,
      title: '小窝',
      icon: appIconPath(),
      backgroundColor: '#eef3fc',
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/companion.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.setMenu(null);
    this.ready = false;
    this.loaded = false;
    win.on('hide', () => this.closeWhenIdle(win));
    win.on('show', () => this.clearIdle());
    win.once('ready-to-show', () => {
      this.ready = true;
      if (this.showWhenReady) {
        this.showWhenReady = false;
        // 在显示前最大化：隐藏的窗口调用 maximize 会被直接显示出来
        if (placed?.maximized) win.maximize();
        win.show();
        win.focus();
      }
    });
    hardenWebContents(win.webContents);

    // 关闭只隐藏；托盘“退出”才结束进程
    win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      win.hide();
    });
    win.webContents.on('did-finish-load', () => {
      this.loaded = true;
      const view = this.pendingView;
      this.pendingView = null;
      // 等页面挂好监听再切换
      if (view) setTimeout(() => !win.isDestroyed() && win.webContents.send(NestIpc.navigate, view), 300);
    });
    win.webContents.on('render-process-gone', () => {
      this.loaded = false;
      if (!win.isDestroyed()) void loadPage(win);
    });
    if (process.env['PET_DEVTOOLS'] === '1') win.webContents.openDevTools({ mode: 'detach' });

    void loadPage(win);
    this.win = win;
    return win;
  }

  /** 只接受来自小窝窗口自身的调用 */
  private handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args) => {
      if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) {
        throw new Error('NOT_ALLOWED');
      }
      return handler(event, ...args);
    });
    this.disposers.push(() => ipcMain.removeHandler(channel));
  }
}

function loadPage(win: BrowserWindow): Promise<void> {
  const devServer = process.env['ELECTRON_RENDERER_URL'];
  return devServer ? win.loadURL(`${devServer}/home.html`) : win.loadFile(join(__dirname, '../renderer/home.html'));
}

function onSomeDisplay(bounds: Electron.Rectangle): boolean {
  return screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(a.x + a.width, bounds.x + bounds.width) - Math.max(a.x, bounds.x);
    const h = Math.min(a.y + a.height, bounds.y + bounds.height) - Math.max(a.y, bounds.y);
    return w >= 80 && h >= 40;
  });
}
