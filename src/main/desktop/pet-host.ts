// 宠物窗口的生命周期：显示/隐藏、拖动、穿透切换、位置保存与恢复、显示器变化、
// 尺寸与外观设置、外部全屏时的自动隐藏。

import {
  ipcMain,
  Menu,
  powerMonitor,
  screen,
  type BrowserWindow,
  type IpcMainEvent,
  type MenuItemConstructorOptions,
  type Rectangle,
} from 'electron';
import { z } from 'zod';
import { FEED_LIMITS, PetIpc, type FeedPayload, type PetActivity, type PetEvent, type PetReaction } from '../../shared/contracts/pet-ipc';
import { petWindowSize, type PetSettings } from '../../shared/contracts/pet-settings';
import { IDLE_CATCH, inside, nextCatchState, type CatchState } from './feed-catcher';
import { PetDragController, type DragEndReason } from './pet-drag';
import type { PetSettingsService } from './pet-settings';
import { createPetWindow } from './pet-window';
import {
  centerOnPrimary,
  keepVisible,
  resizeAnchored,
  resolvePlacement,
  snapToEdges,
  toSavedPlacement,
  type DisplayArea,
  type Size,
} from './placement';
import type { PlacementPersistence } from './placement-store';

const InteractiveSchema = z.boolean();
const ReactionSchema = z.enum(['pat', 'poke', 'pokeMany', 'feed', 'cheer']);
/** 拖进来的东西：只收路径、链接和文字，数量和长度都有上限 */
const FeedSchema = z.object({
  paths: z.array(z.string().min(1).max(FEED_LIMITS.pathChars)).max(FEED_LIMITS.items),
  uris: z.array(z.string().min(1).max(FEED_LIMITS.uriChars)).max(FEED_LIMITS.items),
  text: z.string().max(FEED_LIMITS.textChars).nullable(),
});

/** 松手时离工作区边缘多近就贴边 */
export const EDGE_SNAP_DIP = 24;

/** 眼睛跟随：鼠标在这个距离内时才跟随并提高采样频率，远处每秒看一次，避免静置时空转 */
const LOOK_RADIUS_DIP = 360;
const LOOK_NEAR_MS = 80;
const LOOK_FAR_MS = 1000;

/** 鼠标相对宠物中心的方向，换算成眼睛的偏移（-1～1）；离得太远时返回 null（看正前方） */
export function lookDirection(pet: Rectangle, cursor: { x: number; y: number }): { dx: number; dy: number } | null {
  const cx = pet.x + pet.width / 2;
  const cy = pet.y + pet.height * 0.6;
  const vx = cursor.x - cx;
  const vy = cursor.y - cy;
  const dist = Math.hypot(vx, vy);
  if (dist > LOOK_RADIUS_DIP || dist < 1) return null;
  const strength = Math.min(1, dist / 120);
  return { dx: Number(((vx / dist) * strength).toFixed(2)), dy: Number(((vy / dist) * strength).toFixed(2)) };
}

export class PetHost {
  private win: BrowserWindow | null = null;
  private drag: PetDragController | null = null;
  private interactive = false;
  private size: Size;
  /** 用户希望宠物显示（托盘、右键菜单的显示/隐藏） */
  private userVisible = true;
  /** 系统原因（外部全屏）要求暂时隐藏；不改变 userVisible */
  private suppressed = false;
  /** 全屏期间用户手动要求显示：本次全屏结束前不再自动隐藏 */
  private suppressionOverridden = false;
  private contextMenu: (() => MenuItemConstructorOptions[]) | null = null;
  private touchHandler: (() => void) | null = null;
  private reactionHandler: ((kind: PetReaction) => void) | null = null;
  private feedHandler: ((payload: FeedPayload) => void) | null = null;
  /** 渲染层报告指针停在角色上 */
  private hover = false;
  /** 正在接住拖过来的东西 */
  private catchState: CatchState = IDLE_CATCH;
  private eyeFollow = true;
  private lookTimer: NodeJS.Timeout | null = null;
  private lastLook: { dx: number; dy: number } | null = null;
  private unread = 0;
  private readonly visibilityListeners = new Set<() => void>();
  private readonly moveListeners = new Set<() => void>();
  private readonly movingListeners = new Set<() => void>();
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly store: PlacementPersistence,
    private readonly settings: PetSettingsService,
    /** 读取鼠标主键状态（平台实现，读不到时为 false：不接收拖放） */
    private readonly pointer: { primaryButtonDown(): boolean } = { primaryButtonDown: () => false },
  ) {
    this.size = petWindowSize(settings.value.size);
  }

  start(): void {
    const position = resolvePlacement(this.store.load(), currentDisplays(), this.size);
    const win = createPetWindow({ ...position, ...this.size });
    this.win = win;
    this.drag = new PetDragController(win, () => this.size, (reason) => this.onDragEnded(reason));

    win.on('move', () => {
      for (const listener of this.movingListeners) listener();
    });
    win.on('show', () => this.notifyVisibility());
    win.on('hide', () => {
      this.drag?.end('system');
      this.setInteractive(false);
      this.notifyVisibility();
    });

    this.listenIpc(PetIpc.ready, () => {
      this.sendAppearance();
      this.send({ type: 'inbox', unread: this.unread });
    });
    this.listenIpc(PetIpc.dragStart, () => this.drag?.start());
    this.listenIpc(PetIpc.dragEnd, () => this.drag?.end('pointer'));
    this.listenIpc(PetIpc.setInteractive, (_event, value: unknown) => {
      const parsed = InteractiveSchema.safeParse(value);
      if (parsed.success) this.setInteractive(parsed.data);
    });
    this.listenIpc(PetIpc.openMenu, () => this.popupContextMenu());
    this.listenIpc(PetIpc.touched, () => this.touchHandler?.());
    this.listenIpc(PetIpc.reaction, (_event, value: unknown) => {
      const parsed = ReactionSchema.safeParse(value);
      if (parsed.success) this.reactionHandler?.(parsed.data);
    });
    this.listenIpc(PetIpc.feed, (_event, value: unknown) => {
      const parsed = FeedSchema.safeParse(value);
      this.endCatch();
      if (parsed.success && (parsed.data.paths.length || parsed.data.uris.length || parsed.data.text)) this.feedHandler?.(parsed.data);
    });
    this.scheduleLook(LOOK_FAR_MS);
    this.disposers.push(() => {
      if (this.lookTimer) clearTimeout(this.lookTimer);
    });

    // 锁屏、睡眠时结束拖动，不会停在“被拎起”状态
    this.listen(powerMonitor, 'lock-screen', () => this.drag?.end('system'));
    this.listen(powerMonitor, 'suspend', () => this.drag?.end('system'));

    // 显示器拔出、分辨率或任务栏变化后，把宠物移回可见区域
    for (const name of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      this.listen(screen, name, () => this.ensureVisible());
    }

    this.disposers.push(this.settings.onChange((next, previous) => this.applySettings(next, previous)));
  }

  get visible(): boolean {
    return this.alive(this.win) && this.win.isVisible();
  }

  /** 单击宠物时做什么由组合根决定（起：打开或收起对话） */
  onTouched(handler: () => void): void {
    this.touchHandler = handler;
  }

  /** 轻互动发生时（摸头、戳、喂零食），由组合根决定说什么 */
  onReaction(handler: (kind: PetReaction) => void): void {
    this.reactionHandler = handler;
  }

  /** 有东西拖到宠物身上并松手：由组合根决定怎么处理 */
  onFeed(handler: (payload: FeedPayload) => void): void {
    this.feedHandler = handler;
  }

  /** 拖进来的东西处理结果：吞下或摇头 */
  fed(result: 'accepted' | 'refused'): void {
    this.send({ type: 'fed', result });
  }

  /** 宠物正在做的事（例如在读），渲染层据此显示待机时的样子 */
  setActivity(activity: PetActivity): void {
    this.send({ type: 'activity', activity });
  }

  /** 主进程发起的轻互动：右键菜单“喂零食” */
  react(kind: PetReaction): void {
    this.send({ type: 'react', reaction: kind });
    this.reactionHandler?.(kind);
  }

  /** 眼睛跟随鼠标；关闭时看正前方 */
  setEyeFollow(enabled: boolean): void {
    this.eyeFollow = enabled;
    if (!enabled) this.sendLook(null);
  }

  /** 右键菜单的内容由组合根提供，宿主只负责弹出 */
  setContextMenu(build: () => MenuItemConstructorOptions[]): void {
    this.contextMenu = build;
  }

  show(): void {
    this.userVisible = true;
    if (this.suppressed) this.suppressionOverridden = true;
    this.applyVisibility();
  }

  hide(): void {
    this.userVisible = false;
    this.suppressionOverridden = false;
    this.applyVisibility();
  }

  toggle(): void {
    if (this.visible) this.hide();
    else this.show();
  }

  /** 外部全屏等系统原因的临时隐藏；用户的显示/隐藏选择保持不变 */
  setSuppressed(suppressed: boolean): void {
    if (suppressed === this.suppressed) return;
    this.suppressed = suppressed;
    if (!suppressed) this.suppressionOverridden = false;
    this.applyVisibility();
  }

  /** 宠物可见时的窗口位置，供气泡定位 */
  bounds(): Rectangle | null {
    return this.visible && this.win ? this.win.getBounds() : null;
  }

  /** 信箱未读数（宠物显示未读标记） */
  setUnread(count: number): void {
    if (count === this.unread) return;
    this.unread = count;
    this.send({ type: 'inbox', unread: count });
  }

  /** 宠物窗口每次移动（包括拖动途中）：跟在她身边的卡片用 */
  onMoving(listener: () => void): () => void {
    this.movingListeners.add(listener);
    return () => this.movingListeners.delete(listener);
  }

  /** 宠物位置变化（拖动结束、尺寸变化、找回、显示器变化） */
  onMoved(listener: () => void): () => void {
    this.moveListeners.add(listener);
    return () => this.moveListeners.delete(listener);
  }

  nativeHandle(): Buffer | null {
    return this.alive(this.win) ? this.win.getNativeWindowHandle() : null;
  }

  /** 再次启动应用时：显示宠物并打个招呼 */
  summon(): void {
    this.show();
    this.send({ type: 'summoned' });
  }

  /** 托盘“找回宠物”：移到主屏中心 */
  recall(): void {
    if (!this.alive(this.win)) return;
    this.drag?.end('system');
    const position = centerOnPrimary(currentDisplays(), this.size);
    this.win.setBounds({ ...position, ...this.size });
    this.savePlacement();
    this.notifyMoved();
    this.summon();
  }

  onVisibilityChange(listener: () => void): () => void {
    this.visibilityListeners.add(listener);
    return () => this.visibilityListeners.delete(listener);
  }

  dispose(): void {
    this.drag?.end('system');
    for (const dispose of this.disposers.splice(0)) dispose();
    this.visibilityListeners.clear();
    this.moveListeners.clear();
  }

  private applyVisibility(): void {
    if (!this.alive(this.win)) return;
    const shouldShow = this.userVisible && (!this.suppressed || this.suppressionOverridden);
    if (shouldShow && !this.win.isVisible()) this.win.showInactive();
    else if (!shouldShow && this.win.isVisible()) this.win.hide();
  }

  private applySettings(next: PetSettings, previous: PetSettings): void {
    if (next.size !== previous.size) this.resize(petWindowSize(next.size));
    if (next.reducedMotion !== previous.reducedMotion) this.sendAppearance();
  }

  /** 尺寸变化：底部中点不动，留在可见区域，保存新位置 */
  private resize(size: Size): void {
    this.size = size;
    if (!this.alive(this.win)) return;
    this.drag?.end('system');
    const position = resizeAnchored(this.win.getBounds(), size, currentDisplays());
    this.win.setBounds({ ...position, ...size });
    this.savePlacement();
    this.notifyMoved();
  }

  private onDragEnded(reason: DragEndReason): void {
    if (!this.alive(this.win)) return;
    // 允许拖到任何位置，但松手后整体留在某个显示器的可用区内；靠近边缘时贴边
    const bounds = { ...this.win.getBounds(), ...this.size };
    const position =
      reason === 'pointer' ? snapToEdges(bounds, currentDisplays(), EDGE_SNAP_DIP) : keepVisible(bounds, currentDisplays());
    this.win.setBounds({ ...position, ...this.size });
    this.savePlacement();
    this.notifyMoved();
    if (reason === 'system') this.send({ type: 'drag-cancelled' });
  }

  /** 显示器变化引起的移动不保存：原显示器接回后，下次启动仍回到用户放的位置 */
  private ensureVisible(): void {
    if (!this.alive(this.win) || this.drag?.active) return;
    const bounds = this.win.getBounds();
    const position = keepVisible(bounds, currentDisplays());
    if (position.x !== bounds.x || position.y !== bounds.y) {
      this.win.setBounds({ ...position, ...this.size });
      this.notifyMoved();
    }
  }

  private popupContextMenu(): void {
    if (!this.alive(this.win) || !this.contextMenu || this.drag?.active) return;
    const win = this.win;
    Menu.buildFromTemplate(this.contextMenu()).popup({
      window: win,
      // 菜单关闭后指针可能已离开角色，恢复穿透，由渲染层在下一次移动时重新判断
      callback: () => this.setInteractive(false),
    });
  }

  private savePlacement(): void {
    if (!this.alive(this.win)) return;
    const placement = toSavedPlacement(this.win.getBounds(), currentDisplays());
    if (placement) this.store.save(placement);
  }

  private setInteractive(interactive: boolean): void {
    this.hover = interactive;
    this.applyInteractive();
  }

  /** 指针在角色上、拖动宠物、正在接住拖过来的东西时接收鼠标；其余时候穿透 */
  private applyInteractive(): void {
    if (!this.alive(this.win)) return;
    // 拖动过程中始终接收鼠标，避免松手事件被穿透到下层窗口
    const next = this.hover || !!this.drag?.active || this.catchState.catching;
    if (next === this.interactive) return;
    this.interactive = next;
    if (next) this.win.setIgnoreMouseEvents(false);
    else this.win.setIgnoreMouseEvents(true, { forward: true });
  }

  /** 读取鼠标后更新“接住”状态；状态变化时告诉渲染层，让它准备张嘴 */
  private updateCatch(cursor: { x: number; y: number }): void {
    if (!this.alive(this.win)) return;
    const next = nextCatchState(this.catchState, {
      buttonDown: this.pointer.primaryButtonDown(),
      cursorInside: inside(this.win.getBounds(), cursor),
      overPet: this.hover,
      draggingPet: !!this.drag?.active,
    });
    const changed = next.catching !== this.catchState.catching;
    this.catchState = next;
    if (changed) {
      this.applyInteractive();
      this.send({ type: 'catching', active: next.catching });
    }
  }

  private endCatch(): void {
    if (!this.catchState.catching) return;
    this.catchState = { ...this.catchState, catching: false };
    this.applyInteractive();
    this.send({ type: 'catching', active: false });
  }

  private scheduleLook(ms: number): void {
    if (this.lookTimer) clearTimeout(this.lookTimer);
    this.lookTimer = setTimeout(() => this.tickLook(), ms);
  }

  /**
   * 定时读取鼠标：眼睛跟随和接住拖过来的东西共用。
   * 鼠标在附近或主键按着时提高频率，远处每秒一次，静置时不空转。
   */
  private tickLook(): void {
    if (!this.alive(this.win) || !this.visible) {
      this.sendLook(null);
      this.endCatch();
      this.catchState = IDLE_CATCH;
      this.scheduleLook(LOOK_FAR_MS);
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const bounds = this.win.getBounds();
    const direction = lookDirection(bounds, cursor);
    this.updateCatch(cursor);
    const follow = this.eyeFollow && !this.settings.value.reducedMotion && !this.drag?.active;
    this.sendLook(follow ? direction : null);
    const near = direction !== null || this.catchState.pressOrigin !== 'none';
    this.scheduleLook(near ? LOOK_NEAR_MS : LOOK_FAR_MS);
  }

  /** 只在方向明显变化时推送，减少 IPC */
  private sendLook(look: { dx: number; dy: number } | null): void {
    const prev = this.lastLook;
    if (look === null && prev === null) return;
    if (look && prev && Math.abs(look.dx - prev.dx) < 0.08 && Math.abs(look.dy - prev.dy) < 0.08) return;
    this.lastLook = look;
    this.send(look ? { type: 'look', dx: look.dx, dy: look.dy } : { type: 'look', dx: null, dy: null });
  }

  private sendAppearance(): void {
    this.send({ type: 'appearance', reducedMotion: this.settings.value.reducedMotion });
  }

  private send(event: PetEvent): void {
    if (this.alive(this.win)) this.win.webContents.send(PetIpc.event, event);
  }

  private notifyVisibility(): void {
    for (const listener of this.visibilityListeners) listener();
  }

  private notifyMoved(): void {
    for (const listener of this.moveListeners) listener();
  }

  /** 只接受来自宠物窗口自身的消息 */
  private listenIpc(channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void): void {
    const wrapped = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (!this.alive(this.win) || event.sender !== this.win.webContents) return;
      handler(event, ...args);
    };
    ipcMain.on(channel, wrapped);
    this.disposers.push(() => ipcMain.removeListener(channel, wrapped));
  }

  private listen<E extends string>(
    emitter: { on(event: E, listener: () => void): unknown; removeListener(event: E, listener: () => void): unknown },
    event: E,
    listener: () => void,
  ): void {
    emitter.on(event, listener);
    this.disposers.push(() => emitter.removeListener(event, listener));
  }

  private alive(win: BrowserWindow | null): win is BrowserWindow {
    return !!win && !win.isDestroyed();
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
