// 宠物头顶的气泡：简短的回复和反应直接显示在宠物头顶，几秒后消失；点它打开对话窗口。
// 不抢焦点、不在任务栏显示；提醒气泡显示时不出现，避免两个气泡叠在一起。

import { join } from 'node:path';
import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type Rectangle } from 'electron';
import { z } from 'zod';
import { SPEECH_MAX_CHARS, SpeechIpc, type SpeechMessage } from '../../shared/contracts/speech-ipc';
import { plainText } from '../../shared/rich-text';
import { hardenWebContents } from './web-contents';

const DEFAULT_SIZE = { width: 240, height: 64 };
const MAX_SIZE = { width: 240, height: 160 };
const GAP = 2;
/** 每 10 个字多停留 1 秒，最少 3 秒，最多 8 秒 */
const durationFor = (text: string): number => Math.min(8000, Math.max(3000, 1500 + text.length * 100));

export interface SpeechHooks {
  anchor(): Rectangle | null;
  /** 现在能否显示（设置关闭、提醒气泡正在显示、宠物隐藏时为 false） */
  allowed(kind: SpeechMessage['kind']): boolean;
  onClick(): void;
}

export class SpeechHost {
  private win: BrowserWindow | null = null;
  private ready = false;
  private pending: SpeechMessage | null = null;
  private size = { ...DEFAULT_SIZE };
  private timer: NodeJS.Timeout | null = null;
  /** 当前这句话被点时做什么；没有就用默认（打开对话） */
  private clickAction: (() => void) | null = null;
  private readonly disposers: Array<() => void> = [];

  constructor(private readonly hooks: SpeechHooks) {}

  start(): void {
    this.on(SpeechIpc.resize, (_event, value) => {
      const parsed = z.object({ width: z.number().finite(), height: z.number().finite() }).safeParse(value);
      if (!parsed.success) return;
      this.size = {
        width: Math.round(Math.min(MAX_SIZE.width, Math.max(60, parsed.data.width))),
        height: Math.round(Math.min(MAX_SIZE.height, Math.max(36, parsed.data.height))),
      };
      this.reposition();
    });
    this.on(SpeechIpc.click, () => {
      const action = this.clickAction;
      this.hide();
      if (action) action();
      else this.hooks.onClick();
    });
  }

  /** 说一句话；回复只显示开头 */
  say(text: string, kind: SpeechMessage['kind'], onClick: (() => void) | null = null): boolean {
    // 回复里的 Markdown 标记（星号、井号、列表符号）在一行小气泡里只是噪音
    const clean = plainText(text);
    if (!clean || !this.hooks.allowed(kind) || !this.hooks.anchor()) return false;
    this.clickAction = onClick;
    const chars = [...clean];
    const truncated = chars.length > SPEECH_MAX_CHARS;
    const message: SpeechMessage = { text: truncated ? `${chars.slice(0, SPEECH_MAX_CHARS).join('')}` : clean, kind, truncated };
    const win = this.ensureWindow();
    if (!this.ready) {
      this.pending = message;
      return true;
    }
    this.deliver(win, message);
    return true;
  }

  hide(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  get visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /** 宠物移动后跟随 */
  reposition(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const anchor = this.hooks.anchor();
    if (!anchor) {
      this.hide();
      return;
    }
    const area = screen.getDisplayMatching(anchor).workArea;
    let x = Math.round(anchor.x + anchor.width / 2 - this.size.width / 2);
    // 角色的头大约在窗口上方 40% 处，气泡尖角指向头顶
    let y = Math.round(anchor.y + anchor.height * 0.38 - this.size.height - GAP);
    x = Math.max(area.x, Math.min(x, area.x + area.width - this.size.width));
    y = Math.max(area.y, y);
    this.win.setBounds({ x, y, ...this.size });
  }

  dispose(): void {
    this.hide();
    for (const dispose of this.disposers.splice(0)) dispose();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }

  private deliver(win: BrowserWindow, message: SpeechMessage): void {
    win.webContents.send(SpeechIpc.show, message);
    this.reposition();
    if (!win.isVisible()) win.showInactive();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.hide(), durationFor(message.text));
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.ready = false;
    const win = new BrowserWindow({
      ...this.size,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      title: '鲸鲸说',
      webPreferences: {
        preload: join(__dirname, '../preload/speech.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    hardenWebContents(win.webContents);
    win.once('ready-to-show', () => {
      this.ready = true;
      if (this.pending) {
        const message = this.pending;
        this.pending = null;
        this.deliver(win, message);
      }
    });
    const devServer = process.env['ELECTRON_RENDERER_URL'];
    void (devServer ? win.loadURL(`${devServer}/speech.html`) : win.loadFile(join(__dirname, '../renderer/speech.html')));
    this.win = win;
    return win;
  }

  private on(channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void): void {
    const wrapped = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (this.win && !this.win.isDestroyed() && event.sender === this.win.webContents) handler(event, ...args);
    };
    ipcMain.on(channel, wrapped);
    this.disposers.push(() => ipcMain.removeListener(channel, wrapped));
  }
}

/** 轻互动的短反应：本地台词，不调用模型 */
export const REACTIONS = {
  pat: ['嘿嘿～', '好舒服～', '再摸摸～', '（眯起眼睛）'],
  poke: ['嗯？', '在呢～', '干嘛呀～'],
  pokeMany: ['别戳啦～', '要晕了…', '痒痒的！'],
  feed: ['好吃！', '谢谢～', '嗷呜～', '再来一块？'],
  cheer: ['做完啦～', '真棒！', '又少一件～', '好耶！'],
} as const;

export function pickReaction(kind: keyof typeof REACTIONS, random: () => number = Math.random): string {
  const list = REACTIONS[kind];
  return list[Math.floor(random() * list.length)] as string;
}
