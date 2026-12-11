// 主动陪伴在桌面上的调度：每分钟看一次能不能开口。
// 只在你忙完一段的间隙开口（专注或番茄钟刚结束、刚勾完一件待办、离开一阵后回来、当天第一次碰她），
// 间隙之后 5 分钟内没轮上就等下一个：研究里这时候被打断的代价最小。
// 顺序：门禁 → 间隙 → 次数 → 依据 → 在事务里预留 → 请模型挑一个、写一句（事务外，最多 20 秒）
// → 再看一次门禁 → 进信箱并显示在气泡里 → 界面确认后记为已显示。
// 一次只跑一个；提醒到期时提醒气泡会替换掉她的话（提醒优先）。
// 每天早上的论文也在间隙里送（应用刚启动也算）：不看主动陪伴的开关和次数，只看你忙不忙。

import { COMPANION_AUTO_HIDE_MS } from '../../shared/contracts/proactive';
import type { Clock } from '../application/clock';
import type { CommandService } from '../application/commands';
import type { BubbleChannel } from '../application/presenter';
import type { ProactiveModel, ProactiveRunner } from '../conversation/proactive-runner';
import { markDigestDelivered, papersBubbleItem, readyDigest } from '../domains/paper-digest';
import type { PaperDigestDto } from '../../shared/contracts/papers';
import {
  WARMUP_MS,
  busyReason,
  companionBubbleItem,
  finalizeDelivery,
  gateReason,
  idleReason,
  LAST_BLOCKED_KEY,
  markDeliveriesShown,
  proactiveCandidates,
  quotaReason,
  readProactiveSettings,
  reserveDelivery,
  settleStaleReservations,
  skipDelivery,
  type ProactiveSignals,
} from '../domains/proactive';
import type { AppSettings } from '../storage/app-settings';
import type { Database } from '../storage/database';
import { localDate } from '../domains/brief';

export const PROACTIVE_TICK_MS = 60_000;
/** 间隙之后多久内可以开口 */
export const BREAK_WINDOW_MS = 5 * 60_000;
/** 离开（没动键盘鼠标或锁屏）这么久再回来，算一个间隙 */
export const BREAK_AWAY_MS = 10 * 60_000;

export type BreakKind = 'focus_end' | 'task_done' | 'back' | 'unlock' | 'hello' | 'start';

export interface ProactiveHostDeps {
  db: Database;
  clock: Clock;
  settings: AppSettings;
  commands: CommandService;
  runner: ProactiveRunner;
  bubble: BubbleChannel;
  timeZone: string;
  newId: () => string;
  signals(): Omit<ProactiveSignals, 'startedAt'>;
  /** 可以用的模型；没配置、用量到上限时为 null（用本地模板） */
  model(): ProactiveModel | null;
  /** 信箱有新的一条 */
  onInboxChanged(): void;
  /** 只用于本机验证：更快地检查、不等启动后的 20 分钟 */
  fast?: boolean;
  /** 桌面上的论文卡片：开着时今天的论文放在卡片上，她只在头顶说一句，不弹气泡 */
  papersCard?: {
    on(): boolean;
    announce(digest: PaperDigestDto): void;
  };
}

export class ProactiveHost {
  private timer: ReturnType<typeof setInterval> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly startedAt: number;
  private lastReason: string | null = null;
  /** 正在气泡里的这一条 */
  private showing: string | null = null;
  /** 最近一个间隙 */
  private lastBreak: { kind: BreakKind; at: number } | null = null;
  private wasFocusing = false;
  private lockedSince: number | null = null;
  private longestIdle = 0;
  private lastIdle = 0;
  private lastCompleted: number;
  private helloDate: string | null = null;

  constructor(private readonly deps: ProactiveHostDeps) {
    this.startedAt = deps.clock.now() - (deps.fast ? WARMUP_MS : 0);
    this.lastCompleted = this.latestCompletion();
    // 应用刚启动算一个间隙（她自己开口要等启动后 20 分钟，这个间隙只有早上的论文用得上）；
    // 本机验证时当作当天第一次碰她，不用真的离开电脑或去做别的事
    this.lastBreak = { kind: deps.fast ? 'hello' : 'start', at: deps.clock.now() };
  }

  start(): void {
    settleStaleReservations(this.deps.db, this.deps.clock.now());
    this.timer = setInterval(() => void this.tick(), this.deps.fast ? 5_000 : PROACTIVE_TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.timer = null;
  }

  /** 气泡确认显示了哪些项：她的那一条记为已显示 */
  acknowledge(inboxIds: string[]): void {
    markDeliveriesShown(this.deps.db, inboxIds, this.deps.clock.now());
  }

  /** 记一个间隙（外面看到的：当天第一次碰她） */
  breakpoint(kind: BreakKind): void {
    this.lastBreak = { kind, at: this.deps.clock.now() };
  }

  /** 碰了碰她、点开她：当天第一次算一个间隙 */
  noteInteraction(): void {
    const today = localDate(this.deps.clock.now(), this.deps.timeZone);
    if (this.helloDate === today) return;
    this.helloDate = today;
    this.breakpoint('hello');
  }

  get currentBreak(): { kind: BreakKind; at: number } | null {
    return this.lastBreak;
  }

  private latestCompletion(): number {
    return this.deps.db.get<{ at: number | null }>(`SELECT MAX(completed_at) AS at FROM tasks WHERE status = 'done' AND deleted_at IS NULL`)?.at ?? 0;
  }

  /** 从这一刻的状态里看出间隙：专注刚结束、刚勾完待办、离开或锁屏一阵后回来 */
  private observe(signals: Omit<ProactiveSignals, 'startedAt'>): void {
    const now = this.deps.clock.now();
    if (this.wasFocusing && !signals.focusing) this.breakpoint('focus_end');
    this.wasFocusing = signals.focusing;

    if (signals.locked) this.lockedSince ??= now;
    else if (this.lockedSince !== null) {
      if (now - this.lockedSince >= BREAK_AWAY_MS) this.breakpoint('unlock');
      this.lockedSince = null;
    }

    // 空闲时间变短了：人回来了
    if (signals.idleMs < this.lastIdle && this.longestIdle >= BREAK_AWAY_MS && !signals.locked) {
      this.breakpoint('back');
      this.longestIdle = 0;
    }
    this.longestIdle = signals.idleMs < this.lastIdle ? signals.idleMs : Math.max(this.longestIdle, signals.idleMs);
    this.lastIdle = signals.idleMs;

    const completed = this.latestCompletion();
    if (completed > this.lastCompleted) this.breakpoint('task_done');
    this.lastCompleted = Math.max(this.lastCompleted, completed);
  }

  /** 看一次能不能开口；测试和手动触发也走这里 */
  async tick(): Promise<string | null> {
    if (this.running) return 'BUSY';
    this.running = true;
    try {
      return await this.attempt();
    } catch (error) {
      console.warn('[proactive] attempt failed:', error instanceof Error ? error.name : 'unknown');
      return 'ERROR';
    } finally {
      this.running = false;
    }
  }

  private gate(signals = this.deps.signals()): string | null {
    const { db, clock, timeZone } = this.deps;
    const settings = readProactiveSettings(db);
    return gateReason(settings, { ...signals, startedAt: this.startedAt }, clock.now(), timeZone);
  }

  private inBreak(): boolean {
    return this.lastBreak !== null && this.deps.clock.now() - this.lastBreak.at <= BREAK_WINDOW_MS;
  }

  private async attempt(): Promise<string | null> {
    const { db, clock, timeZone, newId } = this.deps;
    const settings = readProactiveSettings(db);
    const signals = this.deps.signals();
    this.observe(signals);
    if (this.deliverPapers(signals)) return null;
    const blocked = this.gate(signals) ?? (this.inBreak() ? null : 'NO_BREAK') ?? quotaReason(db, settings, clock.now(), timeZone);
    if (blocked) return this.blocked(blocked);
    const candidates = proactiveCandidates(db, settings, clock.now(), timeZone);
    const first = candidates[0];
    if (!first) return this.blocked('NO_CANDIDATE');

    const reserved = reserveDelivery(db, first, clock.now(), timeZone, newId);
    if ('reason' in reserved) return this.blocked(reserved.reason);
    const decision = await this.deps.runner.decide(reserved.id, candidates, this.deps.model());
    if (decision.kind === 'quiet') {
      skipDelivery(db, reserved.id, clock.now());
      // 她决定这个间隙不说：等下一个
      this.lastBreak = null;
      return this.blocked('CHOSE_QUIET');
    }
    // 等模型的这段时间里情况可能变了（开始打字、锁屏、提醒弹出来了）：不说，退回次数
    const late = this.gate();
    if (late) {
      skipDelivery(db, reserved.id, clock.now());
      return this.blocked(late);
    }
    const inboxId = finalizeDelivery(db, reserved.id, { candidate: decision.candidate, text: decision.text, source: decision.source }, clock.now(), newId);
    if (!inboxId) return this.blocked('QUOTA');
    // 一个间隙只说一次
    this.lastBreak = null;
    this.deps.onInboxChanged();
    const item = companionBubbleItem(db, inboxId);
    if (!item) return null;
    this.lastReason = null;
    this.showing = inboxId;
    this.deps.bubble.show([item]);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.autoHide(inboxId), COMPANION_AUTO_HIDE_MS);
    return null;
  }

  /** 今天的论文到了该送的时候、正好是个间隙、你不忙：送出去，这个间隙就用掉了 */
  private deliverPapers(signals: Omit<ProactiveSignals, 'startedAt'>): boolean {
    const { db, clock, timeZone } = this.deps;
    if (!this.inBreak()) return false;
    const now = clock.now();
    const digest = readyDigest(db, now, timeZone);
    if (!digest) return false;
    const full = { ...signals, startedAt: this.startedAt };
    if (busyReason(readProactiveSettings(db), full, now, timeZone) ?? idleReason(full)) return false;
    const card = this.deps.papersCard?.on() ? this.deps.papersCard : null;
    // 简报可能刚把它并进去了：在事务里再确认一次
    if (!db.transaction(() => markDigestDelivered(db, digest.announceDate, card ? 'card' : 'bubble', now))) return false;
    this.lastBreak = null;
    if (card) {
      // 卡片上的小签已经亮着；她说一句就够了，信箱里那条等你展开卡片时才记为已读
      card.announce(digest);
      return true;
    }
    this.showing = digest.inboxItemId;
    this.deps.bubble.show([papersBubbleItem(digest, now)]);
    if (this.hideTimer) clearTimeout(this.hideTimer);
    const inboxId = digest.inboxItemId;
    // 一分钟没回应就收起，信箱里那条保持未读
    this.hideTimer = setTimeout(() => {
      if (this.showing !== inboxId) return;
      this.showing = null;
      if (this.deps.bubble.visibleIds.includes(inboxId)) this.deps.bubble.hide();
    }, COMPANION_AUTO_HIDE_MS);
    return true;
  }

  /** 一分钟没有回应：自己收起，留在信箱里（记为已读），不再追问 */
  private autoHide(inboxId: string): void {
    if (this.showing !== inboxId) return;
    this.showing = null;
    if (!this.deps.bubble.visibleIds.includes(inboxId)) return;
    this.deps.bubble.hide();
    this.deps.commands.run('inbox.markRead', { ids: [inboxId] }, { operationId: `companion-hide-${inboxId}`, origin: 'scheduler' });
  }

  private blocked(reason: string): string {
    // 只在原因变化时写一次：设置页显示“最近一次没开口的原因”
    if (reason !== this.lastReason) {
      this.lastReason = reason;
      this.deps.settings.set(LAST_BLOCKED_KEY, { reason, at: this.deps.clock.now() });
    }
    return reason;
  }
}
