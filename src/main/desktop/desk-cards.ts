// 桌面卡片：倒数、今天的安排、今天的论文。每张一个无边框的小窗口，不进任务栏、点它不抢键盘焦点。
// 默认跟在宠物身边：她走到哪跟到哪，她隐藏、外部全屏时一起隐藏。
// 把卡片拖离她就变成自己放：位置按显示器记住，可以选是否置顶；再拖回她身边又跟着她。

import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { CARD_COMMANDS, CardIpc, type CardInfo, type CardOpenNest } from '../../shared/contracts/card-ipc';
import type { CommandResult, DataTopic } from '../../shared/contracts/command';
import { DESK_CARDS, type DeskCardId, type DeskCardsPrefs } from '../../shared/contracts/countdowns';
import type { PaperCheckStatus, PaperSettings, PaperToCheck, WatchDto } from '../../shared/contracts/papers';
import type { NestRecordRef } from '../../shared/contracts/nest-ipc';
import type { AppPrefs } from '../application/app-prefs';
import type { CommandService } from '../application/commands';
import { QueryError, type QueryService } from '../application/queries';
import type { AppSettings } from '../storage/app-settings';
import { cardSettingsMenu } from './card-menu';
import { dockLayout, draggedAway, droppedNearPet } from './desk-dock';
import { keepVisible, resolvePlacement, toSavedPlacement, type DisplayArea, type Point, type Rect, type SavedPlacement, type Size } from './placement';
import { hardenWebContents } from './web-contents';

/** 展开时的窗口宽度（含四周留给阴影的透明边）；折成小签时按渲染层量出来的大小 */
const WIDTH = 268;
const MIN_WIDTH = 72;
const MAX_WIDTH = 320;
const MIN_HEIGHT = 44;
const MAX_HEIGHT = 620;
/** 第一次打开时离主屏可用区右上角的边距；两张卡片左右排开（高度会变，上下排容易叠在一起） */
const MARGIN = 24;
const PLACEMENT_KEY = 'deskCards.placement';

/** 卡片能查的数据：只读，和小窝用的是同一批查询 */
const CARD_QUERIES = new Set(['countdowns.list', 'reminders.list', 'notebook.tasks', 'focus.state', 'pomodoro.state', 'paper.card']);

const PlacementSchema = z.record(
  z.string(),
  z.object({
    displayId: z.number(),
    displayBounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
    relX: z.number(),
    relY: z.number(),
  }),
);
const CommandArgs = z.tuple([z.enum(CARD_COMMANDS), z.unknown(), z.string().min(8).max(100)]);
const QueryArgs = z.tuple([z.string().max(100), z.unknown()]);
const SizeArgs = z.object({ width: z.number().finite(), height: z.number().finite() });
const OpenPaperArgs = z.object({ arxivId: z.string().regex(/^[\w.\/-]{4,40}$/), pdf: z.boolean() });
/** 新打开的卡片窗口加载完后再等一下，让渲染层先挂上监听 */
const EXPAND_DELAY_MS = 300;
const RecordRef: z.ZodType<NestRecordRef> = z.object({ kind: z.enum(['task', 'reminder', 'countdown']), id: z.string().min(1).max(100) });
const OpenNestArgs: z.ZodType<CardOpenNest> = z.union([
  z.object({ page: z.enum(['plan', 'focus', 'papers']) }),
  z.object({ detail: RecordRef }),
  z.object({ create: z.literal('countdown') }),
]);

export interface DeskCardsDeps {
  commands: CommandService;
  queries: QueryService;
  prefs: AppPrefs;
  settings: AppSettings;
  openNest(target: CardOpenNest): void;
  /** 用浏览器打开一篇论文：地址由主进程按本机记录给出 */
  openPaper(arxivId: string, pdf: boolean): void;
  /** 卡片跟着的宠物：可见时的窗口位置、移动和显示隐藏的通知 */
  pet: {
    bounds(): Rect | null;
    onMoving(listener: () => void): () => void;
    onVisibilityChange(listener: () => void): () => void;
  };
  /** 卡片上的命令执行完：让宠物对勾掉待办、结束专注有反应 */
  onCommand?(name: (typeof CARD_COMMANDS)[number], input: unknown, result: CommandResult): void;
}

export class DeskCardsHost {
  private readonly windows = new Map<DeskCardId, BrowserWindow>();
  private readonly disposers: Array<() => void> = [];
  /** 渲染层报来的内容大小（折叠 / 展开时会变） */
  private readonly sizes = new Map<DeskCardId, Size>();
  /** 跟着宠物的卡片上一次被放到的位置：用来判断用户是不是把它拖走了 */
  private readonly slots = new Map<DeskCardId, Point>();
  private side: CardInfo['side'] = null;
  private suppressed = false;
  private quitting = false;

  constructor(private readonly deps: DeskCardsDeps) {}

  start(): void {
    const onBeforeQuit = (): void => {
      this.quitting = true;
    };
    this.listen(app, 'before-quit', onBeforeQuit);

    this.handle(CardIpc.command, (_event, ...args) => {
      const [name, input, operationId] = CommandArgs.parse(args);
      const result = this.deps.commands.run(name, input, { operationId, origin: 'ui' });
      try {
        this.deps.onCommand?.(name, input, result);
      } catch (error) {
        console.warn('[card] onCommand failed:', error);
      }
      return result;
    });
    this.handle(CardIpc.query, (_event, ...args) => {
      const [name, input] = QueryArgs.parse(args);
      if (!CARD_QUERIES.has(name)) throw new Error('NOT_ALLOWED');
      try {
        return this.deps.queries.run(name, input);
      } catch (error) {
        if (error instanceof QueryError) throw new Error(`${error.code}: ${error.message}`);
        console.error(`[card] query ${name} failed:`, error);
        throw new Error('INTERNAL');
      }
    });
    this.handle(CardIpc.info, (event) => this.info(this.cardOf(event)!));
    this.on(CardIpc.setOnTop, (id, value) => this.update(id, { onTop: z.boolean().parse(value) }));
    this.on(CardIpc.setPinnedOpen, (id, value) => this.update(id, { pinnedOpen: z.boolean().parse(value) }));
    this.on(CardIpc.close, (id) => this.update(id, { enabled: false }));
    this.on(CardIpc.resize, (id, value) => this.resize(id, SizeArgs.parse(value)));
    this.on(CardIpc.openNest, (_id, value) => this.deps.openNest(OpenNestArgs.parse(value)));
    this.on(CardIpc.openSettings, (id) => this.popupSettings(id));
    this.on(CardIpc.openPaper, (_id, value) => {
      const { arxivId, pdf } = OpenPaperArgs.parse(value);
      this.deps.openPaper(arxivId, pdf);
    });

    this.disposers.push(this.deps.commands.onCommitted((topics) => this.broadcast(topics)));
    this.disposers.push(
      this.deps.prefs.onChange((next, previous) => {
        if (JSON.stringify(next.deskCards) !== JSON.stringify(previous.deskCards)) this.sync();
      }),
    );
    for (const name of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      this.listen(screen, name, () => {
        this.keepAllVisible();
        this.layoutDocked();
      });
    }
    // 拖着宠物走的每一步都跟上；她隐藏或出现时一起隐藏或出现
    this.disposers.push(this.deps.pet.onMoving(() => this.layoutDocked()));
    this.disposers.push(this.deps.pet.onVisibilityChange(() => this.sync()));
    this.sync();
  }

  /** 外部全屏时由全屏识别调用：和宠物一起隐藏，退出全屏后恢复 */
  setSuppressed(suppressed: boolean): void {
    if (this.suppressed === suppressed) return;
    this.suppressed = suppressed;
    this.sync();
  }

  /** 宠物菜单、托盘、设置页用：打开或关掉一张卡片 */
  toggle(id: DeskCardId): void {
    this.update(id, { enabled: !this.deps.prefs.value.deskCards[id].enabled });
  }

  /** 卡片上的设置菜单：和小窝设置页、托盘是同一份设置 */
  private popupSettings(id: DeskCardId): void {
    const win = this.windows.get(id);
    if (!win || win.isDestroyed()) return;
    const run = (name: string, input: unknown): void => {
      const result = this.deps.commands.run(name, input, { operationId: `card-menu-${crypto.randomUUID()}`, origin: 'ui' });
      if (!result.ok) console.warn(`[card] ${name} failed:`, result.errorCode);
    };
    const papers =
      id === 'papers'
        ? {
            settings: this.deps.queries.run('paper.settings', {}) as PaperSettings,
            hasWatches: (this.deps.queries.run('paper.watches', {}) as WatchDto[]).some((w) => w.enabled),
            allChecked: (this.deps.queries.run('paper.toCheck', {}) as PaperToCheck).categories.length === 0,
            checking: (this.deps.queries.run('paper.status', {}) as PaperCheckStatus | null)?.state === 'checking',
          }
        : null;
    const template = cardSettingsMenu(id, { cards: this.state, papers }, {
      setDocked: (docked) => this.setDocked(id, docked),
      setPinnedOpen: (pinnedOpen) => this.update(id, { pinnedOpen }),
      setOnTop: (onTop) => this.update(id, { onTop }),
      toggleCard: (other) => this.toggle(other),
      close: () => this.update(id, { enabled: false }),
      openNest: (target) => this.deps.openNest(target),
      // 第一次在这里打开自动查，也算问过了，论文页不再问
      setPapers: (patch) => run('paper.settings.set', patch.enabled ? { ...patch, asked: true } : patch),
      checkPapersNow: () => run('paper.check.run', {}),
    });
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  /** 菜单里改“跟着她 / 自己放”：改成自己放就留在原地，改回跟着她就回到她身边 */
  private setDocked(id: DeskCardId, docked: boolean): void {
    if (this.state[id].docked === docked) return;
    const win = this.windows.get(id);
    if (!docked && win && !win.isDestroyed()) this.savePlacement(id, win);
    this.update(id, { docked });
  }

  /** 打开（还没开就先开）并展开一张卡片：点了简报里的那一行、她说的那句话 */
  expand(id: DeskCardId): void {
    if (!this.state[id].enabled) this.update(id, { enabled: true });
    const win = this.windows.get(id);
    if (!win || win.isDestroyed()) return;
    const send = (): void => {
      if (!win.isDestroyed()) win.webContents.send(CardIpc.expand);
    };
    if (win.webContents.isLoading() || !win.webContents.getURL()) {
      win.webContents.once('did-finish-load', () => setTimeout(send, EXPAND_DELAY_MS));
    } else send();
  }

  /** 数据变化后通知卡片重新查询 */
  broadcast(topics: readonly DataTopic[]): void {
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.webContents.send(CardIpc.changed, topics);
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
  }

  private get state(): DeskCardsPrefs {
    return this.deps.prefs.value.deskCards;
  }

  private update(id: DeskCardId, patch: Partial<DeskCardsPrefs[DeskCardId]>): void {
    this.deps.prefs.update({ deskCards: { ...this.state, [id]: { ...this.state[id], ...patch } } });
  }

  private info(id: DeskCardId): CardInfo {
    const card = this.state[id];
    return { id, onTop: card.onTop, docked: card.docked, pinnedOpen: card.pinnedOpen, side: card.docked ? this.side : null };
  }

  private sizeOf(id: DeskCardId): Size {
    return this.sizes.get(id) ?? { width: WIDTH, height: 200 };
  }

  /** 这张卡片现在该不该显示：跟着宠物的随她；自己放的只有置顶时才在外部全屏时让开 */
  private shouldShow(id: DeskCardId): boolean {
    const card = this.state[id];
    if (card.docked) return this.deps.pet.bounds() !== null;
    return !(this.suppressed && card.onTop);
  }

  /** 按开关、跟随和全屏状态打开、隐藏或关掉每张卡片 */
  private sync(): void {
    for (const { id } of DESK_CARDS) {
      const card = this.state[id];
      const win = this.windows.get(id);
      if (!card.enabled) {
        if (win && !win.isDestroyed()) win.destroy();
        this.windows.delete(id);
        this.slots.delete(id);
        continue;
      }
      const live = win && !win.isDestroyed() ? win : this.create(id);
      // 跟着宠物时和她在同一层，不然一点别的窗口卡片就被盖住、和她分开了
      live.setAlwaysOnTop(card.docked || card.onTop, 'floating');
      if (!card.docked) this.slots.delete(id);
    }
    this.layoutDocked();
    for (const [id, win] of this.windows) {
      if (win.isDestroyed()) continue;
      win.webContents.send(CardIpc.infoChanged, this.info(id));
      if (!this.shouldShow(id)) win.hide();
      else if (!win.isVisible() && win.webContents.getURL()) win.showInactive();
    }
  }

  /** 把跟着宠物的卡片排到她身边 */
  private layoutDocked(): void {
    const pet = this.deps.pet.bounds();
    const docked = DESK_CARDS.filter(({ id }) => this.state[id].enabled && this.state[id].docked && this.windows.has(id));
    if (!pet || docked.length === 0) return;
    const area = screen.getDisplayMatching(pet).workArea;
    const layout = dockLayout(
      pet,
      docked.map(({ id }) => ({ id, ...this.sizeOf(id) })),
      area,
    );
    const side: CardInfo['side'] = pet.x + pet.width / 2 > area.x + area.width / 2 ? 'left' : 'right';
    for (const [id, point] of layout) {
      const win = this.windows.get(id);
      if (!win || win.isDestroyed()) continue;
      this.slots.set(id, point);
      const size = this.sizeOf(id);
      const bounds = win.getBounds();
      if (bounds.x !== point.x || bounds.y !== point.y || bounds.width !== size.width || bounds.height !== size.height) {
        win.setBounds({ ...point, ...size });
      }
    }
    if (side !== this.side) {
      this.side = side;
      for (const { id } of docked) this.windows.get(id)?.webContents.send(CardIpc.infoChanged, this.info(id));
    }
  }

  /** 用户拖完一张卡片：拖离宠物就变成自己放，拖到她身边就重新跟着她 */
  private onDragged(id: DeskCardId, win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const card = this.state[id];
    if (card.docked) {
      const slot = this.slots.get(id);
      if (slot && !draggedAway(slot, bounds)) {
        this.layoutDocked();
        return;
      }
      this.savePlacement(id, win);
      this.update(id, { docked: false });
      return;
    }
    const pet = this.deps.pet.bounds();
    if (pet && droppedNearPet(bounds, pet)) {
      this.update(id, { docked: true });
      return;
    }
    this.savePlacement(id, win);
  }

  private create(id: DeskCardId): BrowserWindow {
    const size = this.sizeOf(id);
    const position = this.initialPosition(id, size.height);
    const win = new BrowserWindow({
      x: Math.round(position.x),
      y: Math.round(position.y),
      width: size.width,
      height: size.height,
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
      // 点卡片不抢走正在打字的窗口的焦点
      focusable: false,
      title: DESK_CARDS.find((c) => c.id === id)?.label ?? '桌面卡片',
      webPreferences: {
        preload: join(__dirname, '../preload/card.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    hardenWebContents(win.webContents);
    win.once('ready-to-show', () => {
      if (this.state[id].enabled && this.shouldShow(id)) win.showInactive();
    });
    // 只在用户拖完时触发（程序里 setBounds 不会触发）
    win.on('moved', () => this.onDragged(id, win));
    win.on('close', (event) => {
      if (this.quitting) return;
      // 系统发来的关闭（例如 Alt+F4）也只是关掉这张卡片
      event.preventDefault();
      this.update(id, { enabled: false });
    });
    win.webContents.on('render-process-gone', () => {
      if (!win.isDestroyed()) void loadPage(win, id);
    });
    if (process.env['PET_DEVTOOLS'] === '1') win.webContents.openDevTools({ mode: 'detach' });
    void loadPage(win, id);
    this.windows.set(id, win);
    return win;
  }

  private initialPosition(id: DeskCardId, height: number): Point {
    const pet = this.deps.pet.bounds();
    if (this.state[id].docked && pet) {
      // 先放在她身边，等 layoutDocked 按真实大小排好
      return { x: pet.x + pet.width, y: pet.y };
    }
    const displays = currentDisplays();
    const saved = this.deps.settings.get(PLACEMENT_KEY, PlacementSchema)?.[id] as SavedPlacement | undefined;
    if (saved) return resolvePlacement(saved, displays, { width: WIDTH, height });
    const area = (displays.find((d) => d.primary) ?? displays[0])?.workArea ?? { x: 0, y: 0, width: 1280, height: 720 };
    const index = DESK_CARDS.findIndex((c) => c.id === id);
    return { x: area.x + area.width - (WIDTH + MARGIN / 2) * (index + 1) - MARGIN / 2, y: area.y + MARGIN };
  }

  private savePlacement(id: DeskCardId, win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const placement = toSavedPlacement(win.getBounds(), currentDisplays());
    if (!placement) return;
    const all = this.deps.settings.get(PLACEMENT_KEY, PlacementSchema) ?? {};
    this.deps.settings.set(PLACEMENT_KEY, { ...all, [id]: placement });
  }

  private resize(id: DeskCardId, content: Size): void {
    const win = this.windows.get(id);
    if (!win || win.isDestroyed()) return;
    const size = {
      width: Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, content.width))),
      height: Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, content.height))),
    };
    this.sizes.set(id, size);
    if (this.state[id].docked && this.deps.pet.bounds()) {
      this.layoutDocked();
      return;
    }
    const bounds = win.getBounds();
    if (bounds.height === size.height && bounds.width === size.width) return;
    const next = { ...bounds, ...size };
    win.setBounds({ ...next, ...keepVisible(next, currentDisplays()) });
  }

  private keepAllVisible(): void {
    for (const win of this.windows.values()) {
      if (win.isDestroyed()) continue;
      const bounds = win.getBounds();
      win.setBounds({ ...bounds, ...keepVisible(bounds, currentDisplays()) });
    }
  }

  private cardOf(event: IpcMainEvent | IpcMainInvokeEvent): DeskCardId | null {
    for (const [id, win] of this.windows) if (!win.isDestroyed() && event.sender === win.webContents) return id;
    return null;
  }

  /** 只接受来自卡片窗口自身的调用 */
  private handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args) => {
      if (!this.cardOf(event)) throw new Error('NOT_ALLOWED');
      return handler(event, ...args);
    });
    this.disposers.push(() => ipcMain.removeHandler(channel));
  }

  private on(channel: string, handler: (id: DeskCardId, value: unknown) => void): void {
    const listener = (event: IpcMainEvent, value: unknown): void => {
      const id = this.cardOf(event);
      if (!id) return;
      try {
        handler(id, value);
      } catch (error) {
        console.warn(`[card] ${channel} rejected:`, error instanceof Error ? error.message : error);
      }
    };
    ipcMain.on(channel, listener);
    this.disposers.push(() => ipcMain.removeListener(channel, listener));
  }

  private listen<E extends { on(name: string, fn: () => void): unknown; removeListener(name: string, fn: () => void): unknown }>(
    emitter: E,
    name: string,
    fn: () => void,
  ): void {
    emitter.on(name, fn);
    this.disposers.push(() => emitter.removeListener(name, fn));
  }
}

function currentDisplays(): DisplayArea[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    bounds: display.bounds,
    workArea: display.workArea,
    primary: display.id === primaryId,
  }));
}

function loadPage(win: BrowserWindow, id: DeskCardId): Promise<void> {
  const devServer = process.env['ELECTRON_RENDERER_URL'];
  return devServer
    ? win.loadURL(`${devServer}/card.html?card=${id}`)
    : win.loadFile(join(__dirname, '../renderer/card.html'), { query: { card: id } });
}
