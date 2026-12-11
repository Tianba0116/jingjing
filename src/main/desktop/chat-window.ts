// 对话窗口（CompanionWindow 的紧凑对话视图，独立窗口实现）与快速记录。
// 单击宠物打开或收起对话；全局快捷键打开快速记录。两者共用同一个对话、命令入口和结果卡片，
// 只在用户打开时获得焦点。

import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, net, screen, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle } from 'electron';
import { z } from 'zod';
import {
  CHAT_MESSAGE_MAX,
  ChatIpc,
  type ChatActionRequest,
  type ChatEvent,
  type ChatHistory,
  type ChatStatus,
  type NestTarget,
} from '../../shared/contracts/chat';
import type { CommandResult } from '../../shared/contracts/command';
import type { UsageSource } from '../../shared/contracts/usage';
import type { Clock } from '../application/clock';
import type { CommandService } from '../application/commands';
import type { QueryService } from '../application/queries';
import { actionCards, confirmDraft, dismissDraft, undoAction } from '../conversation/actions';
import { chatHistory } from '../conversation/conversation-store';
import type { FetchLike } from '../conversation/model-adapter';
import type { ModelSettings } from '../conversation/model-settings';
import { ConversationRunner, type RunOptions } from '../conversation/runner';
import { lookupCards } from '../conversation/session-log';
import { usageAllowed } from '../domains/usage';
import { readingContextFor, readingItemDto } from '../domains/reading';
import type { Database } from '../storage/database';
import { appIconPath } from './app-icon';
import { hardenWebContents } from './web-contents';

const SIZE = { width: 380, height: 540 };
const QUICK_WIDTH = 560;
const QUICK_MIN_HEIGHT = 76;
const QUICK_MAX_HEIGHT = 480;
const SendArgs = z.tuple([z.string().max(CHAT_MESSAGE_MAX + 100), z.string().min(8).max(100)]);
const RetryArgs = z.tuple([z.string().max(100), z.string().min(8).max(100)]);
const Id = z.string().min(1).max(100);
const Text = z.string().trim().min(1).max(CHAT_MESSAGE_MAX);
const ActionArgs = z.tuple([
  z.discriminatedUnion('action', [
    z.object({ action: z.literal('confirmDraft'), draftId: Id }),
    z.object({ action: z.literal('dismissDraft'), draftId: Id }),
    z.object({ action: z.literal('rescheduleReminder'), id: Id, revision: z.number().int().positive(), dueAt: z.number().int().positive() }),
    z.object({ action: z.literal('cancelReminder'), id: Id, revision: z.number().int().positive() }),
    z.object({ action: z.literal('undo'), operationId: Id }),
    z.object({ action: z.literal('deleteMessage'), messageId: Id }),
    z.object({ action: z.literal('skipNext'), id: Id, revision: z.number().int().positive() }),
    z.object({ action: z.literal('quickNote'), text: Text }),
    z.object({ action: z.literal('quickTask'), text: Text }),
    z.object({ action: z.literal('clearReading') }),
    z.object({ action: z.literal('feedReading'), text: z.string().trim().min(1).max(50_000), intent: z.enum(['read', 'save']) }),
  ]),
  z.string().min(8).max(100),
]);
const NestTargetArg = z.enum(['notes', 'reminders', 'settings', 'topics', 'tasks']);

/** Electron 的 net.fetch 走 Chromium 网络栈，跟随系统代理设置 */
const electronFetch: FetchLike = (url, init) => net.fetch(url, init);

export interface ChatHooks {
  /** 宠物位置；对话窗口放在它旁边 */
  anchor(): Rectangle | null;
  openSettings(): void;
  openNest(target: NestTarget): void;
  /** 对话窗口和快速记录都没打开时，回复的开头显示在宠物头顶 */
  onReplyWhileHidden?(text: string): void;
  /** 快速记录里喂资料：交给阅读队列，结果由宠物头顶说 */
  feedReading?(text: string, intent: 'read' | 'save'): void;
  timeZone(): string;
}

export class ChatHost {
  private win: BrowserWindow | null = null;
  private quick: BrowserWindow | null = null;
  private ready = false;
  private quickReady = false;
  private showWhenReady = false;
  private quitting = false;
  private quickHeight = QUICK_MIN_HEIGHT;
  /** 问问这篇：正在问的资料 */
  private reading: { id: string; title: string } | null = null;
  private readonly runner: ConversationRunner;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly commands: CommandService,
    queries: QueryService,
    private readonly models: ModelSettings,
    private readonly hooks: ChatHooks,
  ) {
    this.runner = new ConversationRunner(
      db,
      clock,
      {
        onLive: (turn) => this.emit({ type: 'live', turn }),
        onEnded: (turnId, errorCode) => {
          this.emit({ type: 'ended', turnId, errorCode });
          this.notifyChanged();
          if (!errorCode) this.replyWhileHidden(turnId);
        },
        onToolsRejected: () => {
          const built = this.models.createAdapter(electronFetch);
          if (built) this.models.markToolsRejected(built.configKey);
        },
        // 纠正打断了回复：按新上下文重试同一条用户消息
        onSuperseded: (userMessageId) => {
          void Promise.resolve().then(() => this.retry(userMessageId, `supersede-${crypto.randomUUID()}`));
        },
      },
      undefined,
      hooks.timeZone(),
      commands,
      (itemId, question) => readingContextFor(db, itemId, question),
      queries,
    );
  }

  /** 读书卡片上的“问问这篇”：打开对话，之后的消息都在问这份资料，直到点“结束” */
  openReading(itemId: string): void {
    const item = readingItemDto(this.db, itemId);
    if (!item) return;
    this.reading = { id: item.id, title: item.title };
    this.notifyChanged();
    this.open();
  }

  start(): void {
    const onBeforeQuit = (): void => {
      this.quitting = true;
    };
    app.on('before-quit', onBeforeQuit);
    this.disposers.push(() => app.removeListener('before-quit', onBeforeQuit));
    this.handle(ChatIpc.history, (): ChatHistory => this.history());
    this.handle(ChatIpc.action, (_event, ...args) => {
      const [request, operationId] = ActionArgs.parse(args);
      return this.action(request, operationId);
    });
    this.on(ChatIpc.openNest, (_event, ...args) => this.hooks.openNest(NestTargetArg.parse(args[0])));
    // 别处（小窝、气泡）改了提醒或笔记：卡片按当前状态重新渲染
    this.disposers.push(
      this.commands.onCommitted((topics) => {
        // 小窝里纠正或忘记了内容：正在生成的回复作废并重来
        if (topics.includes('context')) this.runner.supersede();
        if (topics.some((t) => t !== 'conversation')) this.notifyChanged();
      }),
    );
    this.handle(ChatIpc.status, (): ChatStatus => this.status());
    this.handle(ChatIpc.send, (event, ...args) => {
      const [text, operationId] = SendArgs.parse(args);
      return this.send(text, operationId, this.isQuick(event.sender) ? 'quick' : 'chat');
    });
    this.handle(ChatIpc.retry, (event, ...args) => {
      const [userMessageId, operationId] = RetryArgs.parse(args);
      return this.retry(userMessageId, operationId, this.isQuick(event.sender) ? 'quick' : 'chat');
    });
    this.on(ChatIpc.stop, () => this.runner.stop());
    this.on(ChatIpc.openSettings, () => this.hooks.openSettings());
    this.on(ChatIpc.hide, (event) => (this.isQuick(event.sender) ? this.hideQuick() : this.hide()));
    this.on(ChatIpc.resize, (event, value) => {
      if (!this.isQuick(event.sender)) return;
      const height = z.number().finite().safeParse(value);
      if (!height.success) return;
      this.quickHeight = Math.round(Math.min(QUICK_MAX_HEIGHT, Math.max(QUICK_MIN_HEIGHT, height.data)));
      if (this.quick && !this.quick.isDestroyed()) {
        const b = this.quick.getBounds();
        this.quick.setBounds({ ...b, height: this.quickHeight });
      }
    });
    this.disposers.push(this.models.onChange(() => this.notifyChanged()));
  }

  /** 跟进到期后“去聊聊”：宠物把问题说出来，然后打开对话 */
  openFollowUp(inboxId: string): void {
    const result = this.commands.run('chat.openFollowUp', { inboxId }, { operationId: `followup-open-${inboxId}`, origin: 'ui' });
    if (!result.ok) console.warn('[chat] open follow-up failed:', result.errorCode);
    this.notifyChanged();
    this.open();
  }

  /** 小窝顶上的输入框“交给她”：和对话窗口发消息走同一个入口，然后打开对话看结果；text 为 null 时只打开对话 */
  askFromNest(text: string | null, operationId: string): CommandResult {
    if (text === null) {
      this.open();
      return { ok: true, operationId, result: null, replayed: false };
    }
    const result = this.send(text, operationId, 'chat');
    this.open();
    return result;
  }

  /** 你正在用对话或快速记录的输入框：她不在这时候主动开口 */
  inputActive(): boolean {
    return [this.win, this.quick].some((w) => !!w && !w.isDestroyed() && w.isVisible() && w.isFocused());
  }

  /** 单击宠物：打开或收起 */
  toggle(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()) this.hide();
    else this.open();
  }

  open(): void {
    const win = this.ensureWindow();
    this.place(win);
    if (!this.ready) {
      this.showWhenReady = true;
      return;
    }
    this.reveal(win);
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  get chatVisible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /** 快速记录：全局快捷键打开或收起 */
  toggleQuick(): void {
    if (this.quick && !this.quick.isDestroyed() && this.quick.isVisible()) {
      this.hideQuick();
      return;
    }
    const win = this.ensureQuick();
    this.placeQuick(win);
    if (this.quickReady) this.revealQuick(win);
  }

  /** 喂给宠物一小段文字：打开快速记录并填好，让你选记成笔记、读一下还是聊聊 */
  openQuickWith(text: string): void {
    const win = this.ensureQuick();
    this.placeQuick(win);
    const send = (): void => {
      this.revealQuick(win);
      win.webContents.send(ChatIpc.event, { type: 'prefill', text } satisfies ChatEvent);
    };
    if (this.quickReady) send();
    else win.webContents.once('did-finish-load', () => setTimeout(send, 200));
  }

  hideQuick(): void {
    if (this.quick && !this.quick.isDestroyed()) this.quick.hide();
  }

  dispose(): void {
    this.runner.stop();
    for (const dispose of this.disposers.splice(0)) dispose();
  }

  private history(): ChatHistory {
    const messages = chatHistory(this.db);
    const turnIds = [...new Set(messages.flatMap((m) => (m.turnId ? [m.turnId] : [])))];
    const live = this.runner.liveTurn;
    if (live && !turnIds.includes(live.turnId)) turnIds.push(live.turnId);
    const cards = [...actionCards(this.db, this.commands, turnIds, this.clock.now()), ...lookupCards(this.db, turnIds)].sort(
      (a, b) => a.createdAt - b.createdAt,
    );
    return { messages, live, cards };
  }

  private status(): ChatStatus {
    const built = this.models.createAdapter(electronFetch);
    return {
      configured: !!built,
      modelLabel: built?.label ?? null,
      toolCalls: !!built && built.adapter.capabilities.toolCalls && !this.models.isToolsRejected(built.configKey),
      limitReached: !usageAllowed(this.db, this.clock.now(), this.hooks.timeZone()),
      reading: this.reading && readingItemDto(this.db, this.reading.id) ? this.reading : null,
    };
  }

  private runOptions(configKey: string, source: UsageSource, readingItemId: string | null = null): RunOptions {
    return {
      strategy: this.models.strategy(),
      tools: !this.models.isToolsRejected(configKey),
      source,
      reading: readingItemId ? { itemId: readingItemId } : null,
    };
  }

  /** 这一轮在问哪份资料：快速记录不算；资料被删除了就回到普通聊天 */
  private readingFor(source: UsageSource): string | null {
    if (source !== 'chat' || !this.reading) return null;
    if (!readingItemDto(this.db, this.reading.id)) {
      this.reading = null;
      return null;
    }
    return this.reading.id;
  }

  /** 卡片按钮：全部走统一命令入口，来源是 UI */
  private action(request: ChatActionRequest, operationId: string): CommandResult {
    const now = this.clock.now();
    let result: CommandResult;
    switch (request.action) {
      case 'confirmDraft':
        result = confirmDraft(this.db, this.commands, request.draftId, now);
        break;
      case 'dismissDraft':
        result = dismissDraft(this.db, request.draftId, now)
          ? { ok: true, operationId, result: null, replayed: false }
          : { ok: false, operationId, errorCode: 'INVALID_STATE' };
        break;
      case 'rescheduleReminder':
        result = this.commands.run('reminders.reschedule', { id: request.id, revision: request.revision, dueAt: request.dueAt }, { operationId, origin: 'ui' });
        break;
      case 'cancelReminder':
        result = this.commands.run('reminders.cancel', { id: request.id, revision: request.revision }, { operationId, origin: 'ui' });
        break;
      case 'skipNext':
        result = this.commands.run('reminders.skipNext', { id: request.id, revision: request.revision }, { operationId, origin: 'ui' });
        break;
      case 'undo':
        result = undoAction(this.db, this.commands, request.operationId, now);
        break;
      case 'deleteMessage':
        result = this.commands.run('chat.deleteMessage', { messageId: request.messageId }, { operationId, origin: 'ui' });
        break;
      case 'quickNote':
        result = this.commands.run('notes.create', { title: '', body: request.text }, { operationId, origin: 'ui' });
        break;
      case 'feedReading':
        this.hooks.feedReading?.(request.text, request.intent);
        this.hideQuick();
        return { ok: true, operationId, result: null, replayed: false };
      case 'clearReading':
        this.reading = null;
        this.notifyChanged();
        return { ok: true, operationId, result: null, replayed: false };
      case 'quickTask':
        result = this.commands.run('tasks.create', { title: request.text.slice(0, 200), dueAt: null }, { operationId, origin: 'ui' });
        break;
    }
    this.notifyChanged();
    return result;
  }

  private send(text: string, operationId: string, source: UsageSource = 'chat'): CommandResult {
    const built = this.models.createAdapter(electronFetch);
    // 未配置模型：不保存、不发送，输入保留在输入框
    if (!built) return { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'NOT_CONFIGURED' };
    // 用量到了上限：同样不保存、不发送
    if (!usageAllowed(this.db, this.clock.now(), this.hooks.timeZone())) {
      return { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'LIMIT' };
    }
    const readingItemId = this.readingFor(source);
    const result = this.commands.run<{ userMessageId: string; turnId: string }>(
      'chat.send',
      { text, model: built.label, readingItemId },
      { operationId, origin: 'ui' },
    );
    if (result.ok) {
      this.notifyChanged();
      if (!result.replayed) void this.runner.run(result.result.turnId, built.adapter, this.runOptions(built.configKey, source, readingItemId));
    }
    return result;
  }

  private retry(userMessageId: string, operationId: string, source: UsageSource = 'chat'): CommandResult {
    const built = this.models.createAdapter(electronFetch);
    if (!built) return { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'NOT_CONFIGURED' };
    if (!usageAllowed(this.db, this.clock.now(), this.hooks.timeZone())) {
      return { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'LIMIT' };
    }
    const result = this.commands.run<{ turnId: string }>(
      'chat.retry',
      { userMessageId, model: built.label },
      { operationId, origin: 'ui' },
    );
    if (result.ok) {
      this.notifyChanged();
      // 重试沿用原来那一轮问的资料
      const readingItemId =
        this.db.get<{ r: string | null }>(
          'SELECT reading_item_id AS r FROM turns WHERE user_message_id = ? AND reading_item_id IS NOT NULL ORDER BY created_at LIMIT 1',
          userMessageId,
        )?.r ?? null;
      if (readingItemId) this.db.run('UPDATE turns SET reading_item_id = ? WHERE id = ?', readingItemId, result.result.turnId);
      if (!result.replayed) void this.runner.run(result.result.turnId, built.adapter, this.runOptions(built.configKey, source, readingItemId));
    }
    return result;
  }

  /** 回复完成时，对话窗口和快速记录都没打开：把回复的开头交给头顶气泡 */
  private replyWhileHidden(turnId: string): void {
    const quickOpen = !!this.quick && !this.quick.isDestroyed() && this.quick.isVisible();
    if (this.chatVisible || quickOpen || !this.hooks.onReplyWhileHidden) return;
    const reply = this.db.get<{ content: string }>(
      `SELECT content FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`,
      turnId,
    );
    if (reply?.content) this.hooks.onReplyWhileHidden(reply.content);
  }

  private reveal(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send(ChatIpc.event, { type: 'focus-input' } satisfies ChatEvent);
  }

  private revealQuick(win: BrowserWindow): void {
    win.show();
    win.focus();
    win.webContents.send(ChatIpc.event, { type: 'focus-input' } satisfies ChatEvent);
  }

  /** 放在宠物旁边：优先左侧，放不下放右侧；整体留在工作区内 */
  private place(win: BrowserWindow): void {
    if (win.isVisible()) return;
    const anchor = this.hooks.anchor();
    const area = (anchor ? screen.getDisplayMatching(anchor) : screen.getPrimaryDisplay()).workArea;
    const { width, height } = SIZE;
    let x: number;
    let y: number;
    if (anchor) {
      x = anchor.x - width - 8 >= area.x ? anchor.x - width - 8 : anchor.x + anchor.width + 8;
      y = anchor.y + anchor.height - height;
    } else {
      x = area.x + area.width - width - 24;
      y = area.y + area.height - height - 24;
    }
    x = Math.max(area.x, Math.min(x, area.x + area.width - width));
    y = Math.max(area.y, Math.min(y, area.y + area.height - height));
    win.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
  }

  /** 快速记录放在鼠标所在屏幕的上方居中 */
  private placeQuick(win: BrowserWindow): void {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    win.setBounds({
      x: Math.round(area.x + (area.width - QUICK_WIDTH) / 2),
      y: Math.round(area.y + area.height * 0.18),
      width: QUICK_WIDTH,
      height: this.quickHeight,
    });
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.ready = false;
    const win = new BrowserWindow({
      ...SIZE,
      minWidth: 320,
      minHeight: 360,
      show: false,
      title: '和鲸鲸聊天',
      icon: appIconPath(),
      backgroundColor: '#e4eaf4',
      // 去掉系统标题栏，系统的最小化和关闭按钮画在页面顶栏上，颜色和页面一致；页面顶栏负责拖动
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#e4eaf4', symbolColor: '#4f5c78', height: 48 },
      autoHideMenuBar: true,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: join(__dirname, '../preload/chat.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.setMenu(null);
    hardenWebContents(win.webContents);
    win.once('ready-to-show', () => {
      this.ready = true;
      if (this.showWhenReady) {
        this.showWhenReady = false;
        this.reveal(win);
      }
    });
    // 关闭只是收起，聊天记录保留；回复仍在后台完成
    win.on('close', (event) => {
      if (!this.quitting) {
        event.preventDefault();
        win.hide();
      }
    });
    loadChatPage(win, '');
    this.win = win;
    return win;
  }

  private ensureQuick(): BrowserWindow {
    if (this.quick && !this.quick.isDestroyed()) return this.quick;
    this.quickReady = false;
    const win = new BrowserWindow({
      width: QUICK_WIDTH,
      height: this.quickHeight,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: '快速记录',
      icon: appIconPath(),
      backgroundColor: '#e4eaf4',
      webPreferences: {
        preload: join(__dirname, '../preload/chat.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    hardenWebContents(win.webContents);
    win.once('ready-to-show', () => {
      this.quickReady = true;
      this.revealQuick(win);
    });
    // 点到别处就收起；正在回复时也收起，结果会出现在对话记录里
    win.on('blur', () => win.hide());
    win.on('close', (event) => {
      if (!this.quitting) {
        event.preventDefault();
        win.hide();
      }
    });
    loadChatPage(win, '?mode=quick');
    this.quick = win;
    return win;
  }

  private emit(event: ChatEvent): void {
    for (const w of [this.win, this.quick]) if (w && !w.isDestroyed()) w.webContents.send(ChatIpc.event, event);
  }

  private notifyChanged(): void {
    for (const w of [this.win, this.quick]) if (w && !w.isDestroyed()) w.webContents.send(ChatIpc.changed);
  }

  private isQuick(sender: Electron.WebContents): boolean {
    return !!this.quick && !this.quick.isDestroyed() && sender === this.quick.webContents;
  }

  private isSender(sender: Electron.WebContents): boolean {
    return (!!this.win && !this.win.isDestroyed() && sender === this.win.webContents) || this.isQuick(sender);
  }

  private handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args) => {
      if (!this.isSender(event.sender)) throw new Error('NOT_ALLOWED');
      return handler(event, ...args);
    });
    this.disposers.push(() => ipcMain.removeHandler(channel));
  }

  private on(channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void): void {
    const wrapped = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (!this.isSender(event.sender)) return;
      try {
        handler(event, ...args);
      } catch (error) {
        console.warn(`[chat] ${channel} rejected:`, error instanceof Error ? error.name : 'unknown');
      }
    };
    ipcMain.on(channel, wrapped);
    this.disposers.push(() => ipcMain.removeListener(channel, wrapped));
  }
}

function loadChatPage(win: BrowserWindow, query: string): void {
  const devServer = process.env['ELECTRON_RENDERER_URL'];
  void (devServer
    ? win.loadURL(`${devServer}/chat.html${query}`)
    : win.loadFile(join(__dirname, '../renderer/chat.html'), query ? { search: query.slice(1) } : undefined));
}
