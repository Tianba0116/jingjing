import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { settleDueFocus } from '../../src/main/domains/focus';
import { settleBreaks } from '../../src/main/domains/pomodoro';
import { takePopupCandidates } from '../../src/main/domains/reminders';
import { buildReview, fillPendingSummaries, latestSlot, maybeCreateReview, nextSlot, reviewDto, summaryPrompt } from '../../src/main/domains/review';
import { recordUsage } from '../../src/main/domains/usage';
import type { FocusDto, PomodoroDto, PomodoroSettings } from '../../src/shared/contracts/focus';
import type { InboxItemDto } from '../../src/shared/contracts/reminders';
import { DEFAULT_REVIEW_SETTINGS, type ReviewSettings } from '../../src/shared/contracts/review';
import { createTestCore, type TestCore } from '../helpers/core';
import { mockModel, say } from '../helpers/model';

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const id = () => crypto.randomUUID();
/** 上海时间 → UTC 毫秒 */
const sh = (y: number, m: number, d: number, h: number, mi = 0): number => Date.UTC(y, m - 1, d, h - 8, mi);

type State = { active: PomodoroDto | null; settings: PomodoroSettings };

describe('番茄钟', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(sh(2026, 12, 7, 9));
  });
  afterEach(() => core.dispose());

  const state = () => core.queries.run<State>('pomodoro.state', {});
  const focus = () => core.queries.run<{ active: FocusDto | null; recent: FocusDto[] }>('focus.state', {});
  const inbox = () => core.queries.run<InboxItemDto[]>('inbox.list', {});
  const start = (patch: Partial<PomodoroSettings> & { taskId?: string | null } = {}) =>
    core.ok<PomodoroDto>('pomodoro.start', { focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 4, taskId: null, ...patch });
  /** 到某一时刻并让调度器跑一遍 */
  const tick = (at: number): void => {
    core.clock.set(at);
    settleDueFocus(core.db, at, id);
    settleBreaks(core.db, at, id);
  };

  it('默认设置；开始后第 1 轮专注，记住上次的设置', () => {
    expect(state().settings).toEqual({ focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 4 });
    const p = start({ focusMinutes: 30, shortMinutes: 6 });
    expect(p).toMatchObject({ status: 'active', phase: 'focus', round: 1 });
    expect(focus().active).toMatchObject({ cycleId: p.id, roundNo: 1, plannedMs: 30 * MIN });
    expect(state().settings).toMatchObject({ focusMinutes: 30, shortMinutes: 6 });
  });

  it('一轮按时结束：单独结算、自动进入休息；休息结束只提醒，点“开始”才计时下一轮', () => {
    const t0 = core.clock.now();
    const p = start();
    tick(t0 + 25 * MIN + 1000);
    expect(focus().recent[0]).toMatchObject({ status: 'completed', countedMs: 25 * MIN, roundNo: 1 });
    expect(state().active).toMatchObject({ phase: 'short_break', breakDueAt: t0 + 30 * MIN });
    expect(inbox().find((i) => i.category === 'focus')?.text).toBe('番茄钟第 1 轮结束，休息 5 分钟');
    // 休息结束：停在等你开始，不自动开始下一轮
    tick(t0 + 30 * MIN + 1000);
    expect(state().active).toMatchObject({ phase: 'waiting', waitingReason: 'break_over', round: 1 });
    expect(focus().active).toBeNull();
    expect(inbox().find((i) => i.category === 'pomodoro_break')?.text).toBe('休息好了，开始第 2 轮？');
    // 过了很久也不会自己开始
    tick(t0 + 90 * MIN);
    expect(focus().active).toBeNull();
    const next = core.ok<PomodoroDto>('pomodoro.next', { id: p.id, revision: state().active?.revision });
    expect(next).toMatchObject({ phase: 'focus', round: 2 });
    expect(focus().active).toMatchObject({ roundNo: 2 });
    // 休息结束的提醒处理完了
    expect(inbox().find((i) => i.category === 'pomodoro_break')?.status).toBe('read');
  });

  it('没理会“一轮结束”的提示，休息就结束了：只留下“休息好了”这一条，不会合并成没有“开始”按钮的气泡', () => {
    const t0 = core.clock.now();
    start();
    tick(t0 + 25 * MIN + 1000);
    tick(t0 + 30 * MIN + 1000);
    const unread = inbox().filter((i) => i.status === 'unread');
    expect(unread.map((i) => i.category)).toEqual(['pomodoro_break']);
    const bubble = takePopupCandidates(core.db, core.clock.now());
    expect(bubble).toHaveLength(1);
    expect(bubble[0]).toMatchObject({ kind: 'pomodoro', pomodoro: { waiting: true, round: 1 } });
  });

  it('每一次休息只提醒一次；休息不计入专注时长', () => {
    const t0 = core.clock.now();
    start();
    tick(t0 + 25 * MIN + 1000);
    tick(t0 + 30 * MIN + 1000);
    tick(t0 + 31 * MIN);
    expect(inbox().filter((i) => i.category === 'pomodoro_break')).toHaveLength(1);
    expect(focus().recent.reduce((n, s) => n + (s.countedMs ?? 0), 0)).toBe(25 * MIN);
  });

  it('第 4 轮之后长休息', () => {
    const p = start({ focusMinutes: 1, shortMinutes: 1, longMinutes: 3, longEvery: 4 });
    for (let round = 1; round <= 4; round++) {
      const at = core.clock.now();
      tick(at + MIN + 1000);
      const s = state().active as PomodoroDto;
      expect(s.phase).toBe(round === 4 ? 'long_break' : 'short_break');
      if (round === 4) {
        expect(s.breakDueAt).toBe((focus().recent[0]?.endedAt ?? 0) + 3 * MIN);
        break;
      }
      tick((s.breakDueAt ?? 0) + 1000);
      core.ok('pomodoro.next', { id: p.id });
    }
    expect(inbox().find((i) => i.category === 'focus')?.text).toBe('番茄钟第 4 轮结束，长休息 3 分钟');
  });

  it('一轮在离开期间到期：记为“已到期”，不进入休息，停在“等你回来”', () => {
    const t0 = core.clock.now();
    start();
    tick(t0 + 80 * MIN);
    expect(focus().recent[0]).toMatchObject({ status: 'expired', settledLate: true, countedMs: 25 * MIN });
    expect(state().active).toMatchObject({ phase: 'waiting', waitingReason: 'late', breakDueAt: null });
    expect(inbox().filter((i) => i.category === 'pomodoro_break')).toHaveLength(0);
  });

  it('结束循环：正在进行的一轮按提前结束结算；休息中结束不再提醒', () => {
    const t0 = core.clock.now();
    const p = start();
    core.clock.set(t0 + 10 * MIN);
    core.ok('pomodoro.stop', { id: p.id });
    expect(focus().recent[0]).toMatchObject({ status: 'finished', countedMs: 10 * MIN });
    expect(state().active).toBeNull();
    // 休息中结束
    const q = start();
    tick(core.clock.now() + 25 * MIN + 1000);
    core.ok('pomodoro.stop', { id: q.id });
    tick(core.clock.now() + 10 * MIN);
    expect(inbox().filter((i) => i.category === 'pomodoro_break')).toHaveLength(0);
  });

  it('在沙漏里提前结束或取消这一轮，循环随之结束', () => {
    start();
    const session = focus().active as FocusDto;
    core.ok('focus.cancel', { id: session.id });
    expect(state().active).toBeNull();
  });

  it('同一时刻只有一个：循环中不能另开单次专注，专注中不能开始循环', () => {
    start();
    expect(core.exec('focus.start', { plannedMinutes: 25, taskId: null })).toMatchObject({ ok: false, errorCode: 'INVALID_STATE' });
    expect(core.exec('pomodoro.start', { focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 4 })).toMatchObject({ ok: false });
    core.ok('pomodoro.stop', { id: state().active?.id });
    core.ok('focus.start', { plannedMinutes: 25, taskId: null });
    expect(core.exec('pomodoro.start', { focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 4 })).toMatchObject({ ok: false, errorCode: 'INVALID_STATE' });
  });

  it('专注中不能“开始下一轮”；旧按钮重复点不会开出两轮', () => {
    const t0 = core.clock.now();
    const p = start();
    expect(core.exec('pomodoro.next', { id: p.id })).toMatchObject({ ok: false, errorCode: 'INVALID_STATE' });
    tick(t0 + 25 * MIN + 1000);
    tick(t0 + 30 * MIN + 1000);
    const revision = state().active?.revision;
    core.ok('pomodoro.next', { id: p.id, revision });
    // 气泡上的同一个按钮再点一次（旧的 revision）
    expect(core.exec('pomodoro.next', { id: p.id, revision })).toMatchObject({ ok: true });
    expect(state().active?.round).toBe(2);
  });

  it('暂停与时间跳变在循环中照常；重启后不重复结算', () => {
    const t0 = core.clock.now();
    start();
    const s = focus().active as FocusDto;
    core.clock.set(t0 + 5 * MIN);
    core.ok('focus.pause', { id: s.id });
    core.clock.set(t0 + 60 * MIN);
    core.ok('focus.resume', { id: s.id });
    tick(t0 + 80 * MIN + 1000);
    expect(focus().recent[0]).toMatchObject({ status: 'completed', countedMs: 25 * MIN });
    const reopened = core.reopen();
    settleDueFocus(reopened.db, reopened.clock.now(), id);
    expect(reopened.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox_items WHERE category = 'focus'`)?.n).toBe(1);
    reopened.dispose();
  });

  it('关联待办：整个循环共用；专注结束不自动完成待办', () => {
    const task = core.ok<{ id: string }>('tasks.create', { title: '写周报', dueAt: null });
    const t0 = core.clock.now();
    const p = start({ taskId: task.id });
    tick(t0 + 25 * MIN + 1000);
    tick(t0 + 30 * MIN + 1000);
    core.ok('pomodoro.next', { id: p.id });
    expect(focus().active?.task?.id).toBe(task.id);
    expect(core.queries.run<Array<{ id: string; status: string }>>('notebook.tasks', {}).find((t) => t.id === task.id)?.status).toBe('open');
  });

  it('设置超出范围时拒绝', () => {
    expect(core.exec('pomodoro.start', { focusMinutes: 25, shortMinutes: 0, longMinutes: 15, longEvery: 4 })).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(core.exec('pomodoro.start', { focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 1 })).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });
});

describe('每周回顾', () => {
  let core: TestCore;
  // 2026-12-06 是周日
  const SUNDAY_20 = sh(2026, 12, 6, 20);
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const reviews = () => core.queries.run<InboxItemDto[]>('inbox.list', {}).filter((i) => i.category === 'weekly_review');
  const review = (at: number) => {
    core.clock.set(at);
    return maybeCreateReview(core.db, at, TZ, id);
  };
  const settings = (patch: Partial<ReviewSettings> = {}) =>
    core.ok('review.setSettings', { ...DEFAULT_REVIEW_SETTINGS, ...patch, timeZone: TZ });
  /** 第一次运行只记下起点；从上一周的计划时刻开始算 */
  const begin = (at = sh(2026, 11, 29, 21)) => review(at);

  it('计划时刻：不晚于现在的最近一个周日 20:00；下一个是下周日', () => {
    const s = DEFAULT_REVIEW_SETTINGS;
    expect(latestSlot(s, sh(2026, 12, 6, 20, 30), TZ)).toBe(SUNDAY_20);
    expect(latestSlot(s, sh(2026, 12, 6, 19), TZ)).toBe(sh(2026, 11, 29, 20));
    expect(latestSlot(s, sh(2026, 12, 9, 10), TZ)).toBe(SUNDAY_20);
    expect(nextSlot(s, sh(2026, 12, 6, 20, 30), TZ)).toBe(sh(2026, 12, 13, 20));
    // 跨年
    expect(latestSlot(s, sh(2027, 1, 2, 9), TZ)).toBe(sh(2026, 12, 27, 20));
    // 纽约夏令时：仍是本地周日 20:00
    const ny = 'America/New_York';
    expect(latestSlot(s, Date.UTC(2026, 10, 2, 12), ny)).toBe(Date.UTC(2026, 10, 2, 1));
  });

  it('汇总完成的待办、专注次数和时长、有进展的事项和待办、完成的事项；内容按生成时写入', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    const t1 = core.ok<{ id: string }>('tasks.create', { title: '写周报', dueAt: null });
    core.ok('tasks.setStatus', { id: t1.id, status: 'done' });
    const t2 = core.ok<{ id: string }>('tasks.create', { title: '改简历', dueAt: null });
    core.ok('tasks.recordProgress', { id: t2.id, note: '改完了第一段' });
    const topic = core.ok<{ id: string }>('topics.create', { title: '准备面试' });
    core.ok('topics.recordProgress', { id: topic.id, note: '约了周五面试' });
    const done = core.ok<{ id: string; revision: number }>('topics.create', { title: '搬家' });
    core.ok('topics.setStatus', { id: done.id, status: 'done' });
    core.ok('focus.start', { plannedMinutes: 25, taskId: null });
    core.clock.set(sh(2026, 12, 2, 10, 30));
    settleDueFocus(core.db, core.clock.now(), id);

    expect(review(SUNDAY_20 + 1000)).toBe('created');
    const [card] = reviews();
    expect(card?.status).toBe('unread');
    expect(card?.review?.lines.map((l) => l.text)).toEqual([
      '完成了 1 件待办：“写周报”',
      '专注了 1 次，共 25 分钟',
      '“准备面试”有进展：约了周五面试',
      '待办“改简历”有进展：改完了第一段',
      '完成的事项：“搬家”',
    ]);
    expect(card?.review?.lines.map((l) => l.view)).toEqual(['tasks', 'focus', 'topics', 'tasks', 'topics']);
    // 之后的修改不会改变已经生成的卡片
    core.ok('tasks.setStatus', { id: t2.id, status: 'done' });
    expect(reviews()[0]?.review?.lines).toHaveLength(5);
  });

  it('只进信箱、不弹出；每周只一次，重启不重复', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: 'a', dueAt: null }).id, status: 'done' });
    expect(review(SUNDAY_20 + 1000)).toBe('created');
    expect(core.db.get<{ p: number | null }>(`SELECT popup_skipped_at AS p FROM inbox_items WHERE category = 'weekly_review'`)?.p).not.toBeNull();
    expect(review(SUNDAY_20 + 60 * MIN)).toBe('done');
    const reopened = core.reopen();
    expect(maybeCreateReview(reopened.db, SUNDAY_20 + 2 * 60 * MIN, TZ, id)).toBe('done');
    reopened.dispose();
  });

  it('没有内容的周不生成', () => {
    begin();
    expect(review(SUNDAY_20 + 1000)).toBe('empty');
    expect(reviews()).toHaveLength(0);
  });

  it('相邻两周不重不漏：计划时刻之前的算上一周，之后的算下一周', () => {
    begin();
    core.clock.set(SUNDAY_20 - 1000);
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '前一刻', dueAt: null }).id, status: 'done' });
    expect(review(SUNDAY_20 + 1000)).toBe('created');
    core.clock.set(SUNDAY_20 + 2000);
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '后一刻', dueAt: null }).id, status: 'done' });
    expect(review(sh(2026, 12, 13, 20, 1))).toBe('created');
    const [newest, older] = reviews();
    expect(older?.review?.lines[0]?.text).toContain('前一刻');
    expect(newest?.review?.lines[0]?.text).toContain('后一刻');
    expect(newest?.review?.lines[0]?.text).not.toContain('前一刻');
  });

  it('错过了几周：只补最近一周，覆盖最近 7 天', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '很早以前', dueAt: null }).id, status: 'done' });
    core.clock.set(sh(2026, 12, 15, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '最近', dueAt: null }).id, status: 'done' });
    // 三周没开应用
    expect(review(sh(2026, 12, 21, 9))).toBe('created');
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]?.review).toMatchObject({ from: sh(2026, 12, 13, 20), to: sh(2026, 12, 20, 20) });
    expect(reviews()[0]?.review?.lines[0]?.text).toBe('完成了 1 件待办：“最近”');
  });

  it('第一次运行不会一打开就补出以前的回顾', () => {
    core.clock.set(sh(2026, 12, 1, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: 'x', dueAt: null }).id, status: 'done' });
    expect(review(sh(2026, 12, 3, 10))).toBe('not_yet');
    expect(reviews()).toHaveLength(0);
  });

  it('关闭后不生成；改了时间后从新的计划时刻算，不立刻补一张', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: 'x', dueAt: null }).id, status: 'done' });
    settings({ enabled: false });
    expect(review(SUNDAY_20 + 1000)).toBe('off');
    core.clock.set(sh(2026, 12, 7, 9));
    settings({ enabled: true, weekday: 1, hour: 8 });
    expect(review(sh(2026, 12, 7, 10))).toBe('done');
    const s = core.queries.run<{ nextAt: number; weekdayText: string }>('review.settings', { timeZone: TZ });
    expect(s).toMatchObject({ nextAt: sh(2026, 12, 14, 8), weekdayText: '周一' });
  });

  it('同一天改了时间：新的一张不会和前一张冲突，也不重复已覆盖的时间', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '周三', dueAt: null }).id, status: 'done' });
    expect(review(SUNDAY_20 + 1000)).toBe('created');
    // 周日 20:30 把时间改到当天 21:00，然后又完成了一件
    core.clock.set(SUNDAY_20 + 30 * MIN);
    settings({ hour: 21 });
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '周日晚上', dueAt: null }).id, status: 'done' });
    expect(review(sh(2026, 12, 6, 21, 1))).toBe('created');
    const [newest, older] = reviews();
    expect(older?.review?.lines[0]?.text).toBe('完成了 1 件待办：“周三”');
    expect(newest?.review?.lines[0]?.text).toBe('完成了 1 件待办：“周日晚上”');
  });

  it('番茄钟的各轮计入专注，并注明轮数', () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('pomodoro.start', { focusMinutes: 25, shortMinutes: 5, longMinutes: 15, longEvery: 4 });
    core.clock.set(sh(2026, 12, 2, 10, 26));
    settleDueFocus(core.db, core.clock.now(), id);
    expect(buildReview(core.db, sh(2026, 11, 29, 20), SUNDAY_20).map((l) => l.text)).toEqual(['专注了 1 次，共 25 分钟（其中番茄钟 1 轮）']);
  });

  it('宠物总结：默认关闭；开启后只用卡片数据、不带工具，计入用量', async () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: '写周报', dueAt: null }).id, status: 'done' });
    settings({ modelSummary: true });
    review(SUNDAY_20 + 1000);
    const key = reviews()[0]?.review?.key as string;
    expect(reviewDto(core.db, key)?.summary).toEqual({ status: 'pending', attempts: 0 });
    const model = mockModel([say('这周把周报写完了，辛苦啦。')]);
    const n = await fillPendingSummaries({ db: core.db, now: () => core.clock.now(), timeZone: TZ, newId: id, createAdapter: () => ({ adapter: model, label: 'm' }) });
    expect(n).toBe(1);
    expect(reviewDto(core.db, key)?.summary).toEqual({ status: 'done', text: '这周把周报写完了，辛苦啦。' });
    const request = model.requests[0];
    expect(request?.tools).toBeUndefined();
    expect(request?.messages).toHaveLength(1);
    expect(request?.messages[0]?.content).toBe(summaryPrompt(reviewDto(core.db, key)?.lines ?? []));
    expect(core.db.all<{ source: string }>('SELECT source FROM model_usage')).toEqual([{ source: 'review' }]);
  });

  it('没配模型、到了上限、请求失败时卡片照常，只是没有这句话', async () => {
    begin();
    core.clock.set(sh(2026, 12, 2, 10));
    core.ok('tasks.setStatus', { id: core.ok<{ id: string }>('tasks.create', { title: 'a', dueAt: null }).id, status: 'done' });
    settings({ modelSummary: true });
    review(SUNDAY_20 + 1000);
    const key = reviews()[0]?.review?.key as string;
    const deps = { db: core.db, now: () => core.clock.now(), timeZone: TZ, newId: id };
    await fillPendingSummaries({ ...deps, createAdapter: () => null });
    expect(reviewDto(core.db, key)?.summary).toMatchObject({ status: 'skipped', reason: '没有配置模型' });
    expect(reviews()[0]?.review?.lines).toHaveLength(1);

    // 到了上限
    core.db.run(`UPDATE inbox_items SET payload_json = replace(payload_json, '"status":"skipped","reason":"没有配置模型"', '"status":"pending","attempts":0')`);
    core.ok('usage.setSettings', { dailyLimitTokens: 1000, priceInputPerM: null, priceOutputPerM: null });
    recordUsage(core.db, { source: 'chat', model: 'm', promptTokens: 2000, completionTokens: 0, estimated: false }, core.clock.now(), TZ, id);
    await fillPendingSummaries({ ...deps, createAdapter: () => ({ adapter: mockModel([say('x')]), label: 'm' }) });
    expect(reviewDto(core.db, key)?.summary).toMatchObject({ status: 'skipped', reason: '今天的模型用量到了上限' });

    // 请求失败：重试一次后记为失败
    core.ok('usage.setSettings', { dailyLimitTokens: null, priceInputPerM: null, priceOutputPerM: null });
    core.db.run(`UPDATE inbox_items SET payload_json = replace(payload_json, '"status":"skipped","reason":"今天的模型用量到了上限"', '"status":"pending","attempts":0')`);
    const failing = () => ({ adapter: mockModel([[{ type: 'error', code: 'NETWORK', retryable: true }]]), label: 'm' });
    await fillPendingSummaries({ ...deps, createAdapter: failing });
    expect(reviewDto(core.db, key)?.summary).toEqual({ status: 'pending', attempts: 1 });
    await fillPendingSummaries({ ...deps, createAdapter: failing });
    expect(reviewDto(core.db, key)?.summary).toMatchObject({ status: 'failed' });
  });
});
