import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BubbleChannel } from '../../src/main/application/presenter';
import { ProactiveRunner, type ProactiveModel } from '../../src/main/conversation/proactive-runner';
import { ProactiveHost } from '../../src/main/desktop/proactive-host';
import type { ProactiveSignals } from '../../src/main/domains/proactive';
import type { ProactiveStatusDto } from '../../src/shared/contracts/proactive';
import type { BubbleItem, InboxItemDto } from '../../src/shared/contracts/reminders';
import { createTestCore, T0, type TestCore } from '../helpers/core';
import { calls, mockModel } from '../helpers/model';

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

class FakeBubble implements BubbleChannel {
  items: BubbleItem[] = [];
  show(items: BubbleItem[]): void {
    this.items = items;
  }
  hide(): void {
    this.items = [];
  }
  get visibleIds(): string[] {
    return this.items.map((i) => i.inboxId);
  }
}

describe('主动陪伴的调度', () => {
  let core: TestCore;
  let bubble: FakeBubble;
  let signals: Omit<ProactiveSignals, 'startedAt'>;
  let model: ProactiveModel | null;
  let host: ProactiveHost;
  let n = 0;

  beforeEach(() => {
    core = createTestCore();
    core.clock.set(T0 - DAY); // 启动时刻：前一天
    bubble = new FakeBubble();
    signals = { locked: false, asleep: false, focusing: false, quietMode: false, petVisible: true, fullscreen: false, typing: false, idleMs: 10_000, bubbleVisible: false };
    model = null;
    host = new ProactiveHost(hostDeps());
    core.clock.set(T0 + 5 * HOUR); // 11 月 24 日 14:00
    core.db.run(
      `INSERT INTO countdowns (id, title, target_date, created_at, updated_at) VALUES ('cd1', '面试', '2026-11-25', ?, ?)`,
      T0 - 3 * DAY,
      T0 - 3 * DAY,
    );
  });

  /** 刚忙完一段：勾掉一件待办 */
  const finishTask = (): void => {
    const task = core.ok<{ id: string }>('tasks.create', { title: '写周报' });
    core.ok('tasks.setStatus', { id: task.id, status: 'done' });
  };
  afterEach(() => core.dispose());

  function hostDeps(): ConstructorParameters<typeof ProactiveHost>[0] {
    const newId = (): string => `h-${++n}`;
    return {
      db: core.db,
      clock: core.clock,
      settings: core.settings,
      commands: core.commands,
      runner: new ProactiveRunner({ db: core.db, clock: core.clock, queries: core.queries, newId, timeZone: TZ }),
      bubble,
      timeZone: TZ,
      newId,
      signals: () => ({ ...signals, bubbleVisible: bubble.visibleIds.length > 0 }),
      model: () => model,
      onInboxChanged: () => {},
    };
  }

  const status = (): ProactiveStatusDto => core.queries.run<ProactiveStatusDto>('proactive.status', {});

  it('不在间隙里不开口', async () => {
    expect(await host.tick()).toBe('NO_BREAK');
    expect(status().lastBlocked).toMatchObject({ reason: 'NO_BREAK' });
  });

  it('门禁拦下时不开口，并记下最近一次的原因', async () => {
    signals.quietMode = true;
    expect(await host.tick()).toBe('QUIET_MODE');
    expect(bubble.items).toEqual([]);
    expect(status().lastBlocked).toMatchObject({ reason: 'QUIET_MODE' });
  });

  it('没配模型时用模板开口；第一次带着同意；界面确认后算已显示', async () => {
    finishTask();
    expect(await host.tick()).toBeNull();
    const [item] = bubble.items;
    const reason = '你的倒数日“面试”是 11 月 25 日，明天就到了';
    expect(item).toMatchObject({ kind: 'companion', content: '明天就是“面试”啦，今晚早点休息～', companion: { askConsent: true, reason, openLabel: '去聊聊' } });
    host.acknowledge([item?.inboxId as string]);
    expect(status()).toMatchObject({ usedToday: 1, recent: [{ state: 'shown', source: 'template', beat: 'before' }] });
    const inbox = core.queries.run<InboxItemDto[]>('inbox.list', {});
    expect(inbox.find((i) => i.category === 'companion')?.companion?.reason).toBe(reason);
    // 气泡还在显示时不再开口
    core.clock.advance(2 * HOUR);
    expect(await host.tick()).toBe('BUBBLE');
  });

  it('一个间隙只说一次；5 分钟内没轮上就等下一个', async () => {
    finishTask();
    signals.typing = true;
    expect(await host.tick()).toBe('TYPING');
    signals.typing = false;
    core.clock.advance(6 * MIN);
    expect(await host.tick()).toBe('NO_BREAK');
    host.noteInteraction();
    expect(await host.tick()).toBeNull();
    bubble.hide();
    core.clock.advance(2 * HOUR);
    // 当天第一次碰她才算间隙，再碰不算
    host.noteInteraction();
    expect(await host.tick()).toBe('NO_BREAK');
  });

  it('看得出的间隙：专注结束、离开 10 分钟后回来、锁屏 10 分钟后解锁', async () => {
    // 没有要说的事，间隙留着，方便看
    core.db.run('DELETE FROM countdowns');
    signals.focusing = true;
    expect(await host.tick()).toBe('FOCUS');
    signals.focusing = false;
    await host.tick();
    expect(host.currentBreak?.kind).toBe('focus_end');

    const quiet = new ProactiveHost({ ...hostDeps(), signals: () => signals });
    // 应用刚启动算一个间隙
    expect(quiet.currentBreak?.kind).toBe('start');
    signals.idleMs = 4 * MIN;
    await quiet.tick();
    expect(quiet.currentBreak?.kind).toBe('start');
    signals.idleMs = 11 * MIN;
    await quiet.tick();
    signals.idleMs = 3_000;
    await quiet.tick();
    expect(quiet.currentBreak?.kind).toBe('back');

    const locked = new ProactiveHost({ ...hostDeps(), signals: () => signals });
    signals.locked = true;
    await locked.tick();
    core.clock.advance(9 * MIN);
    signals.locked = false;
    await locked.tick();
    expect(locked.currentBreak?.kind).toBe('start');
    signals.locked = true;
    await locked.tick();
    core.clock.advance(11 * MIN);
    signals.locked = false;
    await locked.tick();
    expect(locked.currentBreak?.kind).toBe('unlock');
  });

  it('她决定不说：退回次数，记下原因', async () => {
    finishTask();
    model = { adapter: mockModel([calls([{ name: 'companion_stay_quiet', args: {} }])]), model: 'mock', tools: true };
    expect(await host.tick()).toBe('CHOSE_QUIET');
    expect(status().usedToday).toBe(0);
    expect(bubble.items).toEqual([]);
  });

  it('等模型期间开始打字了：不说，退回次数', async () => {
    finishTask();
    model = {
      adapter: mockModel(() => {
        signals.typing = true;
        return calls([{ name: 'companion_share', args: { candidate: 'c1', text: '明天面试，早点休息～' } }]);
      }),
      model: 'mock',
      tools: true,
    };
    expect(await host.tick()).toBe('TYPING');
    expect(status().usedToday).toBe(0);
  });

  it('依据都没有时不开口', async () => {
    core.db.run('DELETE FROM countdowns');
    finishTask();
    expect(await host.tick()).toBe('NO_CANDIDATE');
  });
});
