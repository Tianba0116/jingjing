import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRecurrence, type TimeSpec } from '../../src/main/application/time-resolver';
import { OpenAICompatibleAdapter } from '../../src/main/conversation/adapters/openai-compatible';
import type { FetchLike, ModelEvent } from '../../src/main/conversation/model-adapter';
import { ConversationRunner } from '../../src/main/conversation/runner';
import { buildBrief, localDate, maybeCreateBrief } from '../../src/main/domains/brief';
import { registerQuickShortcut, shortcutLabel } from '../../src/main/desktop/quick-shortcut';
import { resetMoveAfterIdle } from '../../src/main/domains/health';
import { HEALTH_GRACE_MS, materializeDue, takePopupCandidates } from '../../src/main/domains/reminders';
import { estimateTokens, recordUsage, usageAllowed, usageSummary } from '../../src/main/domains/usage';
import type { HealthDto } from '../../src/shared/contracts/health';
import { countOccurrences, describeRule, nextOccurrence, validateRule, type RecurrenceRule } from '../../src/shared/contracts/recurrence';
import type { InboxItemDto, ReminderDto } from '../../src/shared/contracts/reminders';
import type { UsageSummary } from '../../src/shared/contracts/usage';
import { createTestCore, type TestCore } from '../helpers/core';
import { calls, mockModel, say } from '../helpers/model';

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 60 * MIN;
const id = () => crypto.randomUUID();
/** 上海时间 → UTC 毫秒 */
const sh = (y: number, m: number, d: number, h: number, mi = 0): number => Date.UTC(y, m - 1, d, h - 8, mi);

describe('重复规则', () => {
  const base = sh(2026, 11, 24, 9); // 周二 09:00

  it('每天、工作日、每周几、每月几号', () => {
    expect(nextOccurrence({ kind: 'daily', hour: 8, minute: 0 }, base, TZ)).toBe(sh(2026, 11, 25, 8));
    expect(nextOccurrence({ kind: 'daily', hour: 9, minute: 30 }, base, TZ)).toBe(sh(2026, 11, 24, 9, 30));
    // 周五 18:00 之后的下一个工作日是周一
    expect(nextOccurrence({ kind: 'weekdays', hour: 9, minute: 0 }, sh(2026, 11, 27, 18), TZ)).toBe(sh(2026, 11, 30, 9));
    expect(nextOccurrence({ kind: 'weekly', hour: 19, minute: 30, days: [1, 3, 5] }, base, TZ)).toBe(sh(2026, 11, 25, 19, 30));
    expect(nextOccurrence({ kind: 'monthly', hour: 10, minute: 0, monthDay: 15 }, base, TZ)).toBe(sh(2026, 12, 15, 10));
  });

  it('每月 31 日：没有这一天的月份在月末；跨年', () => {
    const rule: RecurrenceRule = { kind: 'monthly', hour: 10, minute: 0, monthDay: 31 };
    expect(nextOccurrence(rule, sh(2026, 11, 24, 9), TZ)).toBe(sh(2026, 11, 30, 10));
    expect(nextOccurrence(rule, sh(2026, 12, 31, 11), TZ)).toBe(sh(2027, 1, 31, 10));
    expect(nextOccurrence(rule, sh(2027, 1, 31, 11), TZ)).toBe(sh(2027, 2, 28, 10));
    // 闰年 2 月 29 日
    expect(nextOccurrence({ kind: 'monthly', hour: 8, minute: 0, monthDay: 29 }, sh(2028, 2, 1, 0), TZ)).toBe(sh(2028, 2, 29, 8));
  });

  it('时段内每隔 N 小时；只在工作日', () => {
    const rule: RecurrenceRule = { kind: 'interval', hour: 0, minute: 0, everyMinutes: 120, windowStart: 9 * 60, windowEnd: 18 * 60 };
    expect(nextOccurrence(rule, base, TZ)).toBe(sh(2026, 11, 24, 11));
    expect(nextOccurrence(rule, sh(2026, 11, 24, 17, 30), TZ)).toBe(sh(2026, 11, 25, 9));
    expect(countOccurrences(rule, sh(2026, 11, 24, 8), sh(2026, 11, 24, 18), TZ)).toBe(5);
    const weekdays = { ...rule, weekdaysOnly: true };
    expect(nextOccurrence(weekdays, sh(2026, 11, 27, 18), TZ)).toBe(sh(2026, 11, 30, 9));
  });

  it('结束时间；非上海时区', () => {
    expect(nextOccurrence({ kind: 'daily', hour: 8, minute: 0, until: sh(2026, 11, 25, 12) }, sh(2026, 11, 25, 9), TZ)).toBeNull();
    // 纽约夏令时结束前后每天 9 点仍是本地 9 点
    const ny = 'America/New_York';
    const a = nextOccurrence({ kind: 'daily', hour: 9, minute: 0 }, Date.UTC(2026, 10, 1, 0), ny);
    expect(a).toBe(Date.UTC(2026, 10, 1, 14));
    const b = nextOccurrence({ kind: 'daily', hour: 9, minute: 0 }, a as number, ny);
    expect(b).toBe(Date.UTC(2026, 10, 2, 14));
  });

  it('中文描述与校验', () => {
    expect(describeRule({ kind: 'weekdays', hour: 9, minute: 0 })).toBe('每个工作日 09:00');
    expect(describeRule({ kind: 'weekly', hour: 19, minute: 30, days: [5, 1, 3] })).toBe('每周一、三、五 19:30');
    expect(describeRule({ kind: 'interval', hour: 0, minute: 0, everyMinutes: 90, windowStart: 540, windowEnd: 1080, weekdaysOnly: true })).toBe(
      '工作日 09:00–18:00 每隔 90 分钟',
    );
    expect(validateRule({ kind: 'weekly', hour: 9, minute: 0, days: [] })).toBe('请选择星期几');
    expect(validateRule({ kind: 'interval', hour: 0, minute: 0, everyMinutes: 10 })).toContain('间隔');
  });

  it('从中文语义得到规则：模型漏填的从原文补；超出范围的不支持', () => {
    const spec = (s: Partial<TimeSpec>): TimeSpec => s as TimeSpec;
    expect(resolveRecurrence('daily', spec({ period: 'morning', hour: 8 }), base, TZ, '每天早上八点提醒我喝水')).toMatchObject({
      ok: true,
      firstDueAt: sh(2026, 11, 25, 8),
    });
    expect(resolveRecurrence('weekly', spec({ hour: 7, period: 'evening' }), base, TZ, '每周一三五晚上七点提醒我跑步')).toMatchObject({
      ok: true,
      rule: { days: [1, 3, 5], hour: 19 },
    });
    expect(resolveRecurrence('monthly', spec({ hour: 10 }), base, TZ, '每月15号十点交房租')).toMatchObject({ ok: true, rule: { monthDay: 15 } });
    expect(resolveRecurrence('interval', spec({}), base, TZ, '每隔两小时提醒我喝水，九点到十八点')).toMatchObject({
      ok: true,
      rule: { everyMinutes: 120, windowStart: 540, windowEnd: 1080 },
    });
    expect(resolveRecurrence('interval', spec({}), base, TZ, '每隔半小时提醒我站起来')).toMatchObject({ ok: true, rule: { everyMinutes: 30 } });
    expect(resolveRecurrence('daily', spec({}), base, TZ, '每天提醒我吃药')).toEqual({ ok: false, reason: 'MISSING_TIME' });
    expect(resolveRecurrence('weekly', spec({ hour: 9 }), base, TZ, '每周提醒我')).toEqual({ ok: false, reason: 'MISSING_DAYS' });
    expect(resolveRecurrence('monthly', spec({ hour: 10 }), base, TZ, '每月最后一个工作日提醒我报销')).toMatchObject({ ok: false, reason: 'UNSUPPORTED' });
    expect(resolveRecurrence('yearly', spec({ hour: 10 }), base, TZ, '每年提醒我')).toMatchObject({ ok: false, reason: 'UNSUPPORTED' });
  });
});

describe('重复提醒', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const daily8: RecurrenceRule = { kind: 'daily', hour: 8, minute: 0 };
  const create = (rule = daily8, first = sh(2026, 11, 25, 8)): ReminderDto =>
    core.ok<ReminderDto>('reminders.create', { content: '喝水', dueAt: first, timeZone: TZ, recurrence: rule });
  const inbox = () => core.queries.run<InboxItemDto[]>('inbox.list', {});
  const list = () => core.queries.run<{ upcoming: ReminderDto[]; history: ReminderDto[] }>('reminders.list', {});
  const tick = (at: number): number => {
    core.clock.set(at);
    return materializeDue(core.db, at, id);
  };

  it('每次到期单独入箱，并推进到下一次；规则描述和下一次时间', () => {
    const r = create();
    expect(r.recurrence?.text).toBe('每天 08:00');
    expect(tick(sh(2026, 11, 25, 8, 0) + 1000)).toBe(1);
    expect(list().upcoming[0]).toMatchObject({ id: r.id, dueAt: sh(2026, 11, 26, 8), occurrenceCount: 1, status: 'scheduled' });
    expect(tick(sh(2026, 11, 26, 8) + 1000)).toBe(1);
    expect(inbox().filter((i) => i.category === 'reminder')).toHaveLength(2);
    // 前一次的卡片不会因为推进而失效
    expect(inbox().every((i) => !i.stale)).toBe(true);
  });

  it('同一次到期重复扫描不会重复入箱', () => {
    create();
    tick(sh(2026, 11, 25, 8) + 1000);
    expect(tick(sh(2026, 11, 25, 8) + 2000)).toBe(0);
  });

  it('离线期间错过的多次只汇总为一条', () => {
    create();
    // 三天后才打开
    expect(tick(sh(2026, 11, 28, 12))).toBe(1);
    const [item] = inbox();
    expect(item?.text).toContain('错过了 3 次');
    expect(list().upcoming[0]?.dueAt).toBe(sh(2026, 11, 29, 8));
    // 超过 24 小时的旧到期只进信箱，不弹出
    expect(takePopupCandidates(core.db, core.clock.now())).toHaveLength(0);
  });

  it('推迟只影响这一次：另建一次性提醒，规则不变', () => {
    const r = create();
    tick(sh(2026, 11, 25, 8) + 1000);
    const occurrence = inbox()[0] as InboxItemDto;
    const snoozed = core.ok<ReminderDto>('reminders.snooze', { id: r.id, minutes: 10, inboxId: occurrence.id });
    expect(snoozed).toMatchObject({ recurrence: null, dueAt: core.clock.now() + 10 * MIN, content: '喝水' });
    expect(list().upcoming.find((x) => x.id === r.id)?.dueAt).toBe(sh(2026, 11, 26, 8));
    expect(inbox().find((i) => i.id === occurrence.id)?.status).toBe('read');
  });

  it('跳过下一次、只改这一次、修改规则、停止', () => {
    const r = create();
    const skipped = core.ok<ReminderDto>('reminders.skipNext', { id: r.id, revision: r.revision });
    expect(skipped.dueAt).toBe(sh(2026, 11, 26, 8));
    // 只改这一次：改到 10:30，之后仍是每天 8:00
    const moved = core.ok<ReminderDto>('reminders.reschedule', { id: r.id, revision: skipped.revision, dueAt: sh(2026, 11, 26, 10, 30) });
    expect(moved.recurrence?.text).toBe('每天 08:00');
    tick(sh(2026, 11, 26, 10, 31));
    expect(list().upcoming[0]?.dueAt).toBe(sh(2026, 11, 27, 8));
    // 修改规则
    const current = list().upcoming[0] as ReminderDto;
    const changed = core.ok<ReminderDto>('reminders.updateRecurrence', {
      id: r.id,
      revision: current.revision,
      recurrence: { kind: 'weekdays', hour: 9, minute: 0 },
    });
    expect(changed).toMatchObject({ recurrence: { text: '每个工作日 09:00' }, dueAt: sh(2026, 11, 27, 9) });
    // 停止
    core.ok('reminders.cancel', { id: r.id, revision: changed.revision });
    expect(list().history[0]).toMatchObject({ id: r.id, status: 'cancelled' });
    expect(tick(sh(2026, 12, 1, 12))).toBe(0);
  });

  it('只改这一次改得更早：之后不会在原来的时刻再提醒一次', () => {
    const r = create();
    core.ok('reminders.reschedule', { id: r.id, revision: r.revision, dueAt: sh(2026, 11, 25, 7) });
    tick(sh(2026, 11, 25, 7, 1));
    expect(list().upcoming[0]?.dueAt).toBe(sh(2026, 11, 26, 8));
  });

  it('次数用完后结束', () => {
    create({ ...daily8, count: 2 });
    tick(sh(2026, 11, 25, 8, 1));
    tick(sh(2026, 11, 26, 8, 1));
    expect(list().upcoming).toHaveLength(0);
    expect(list().history[0]).toMatchObject({ status: 'materialized', occurrenceCount: 2 });
  });

  it('规则不合法时拒绝', () => {
    expect(
      core.exec('reminders.create', { content: 'x', dueAt: sh(2026, 11, 25, 8), timeZone: TZ, recurrence: { kind: 'weekly', hour: 8, minute: 0, days: [] } }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });
});

describe('健康提醒', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(sh(2026, 11, 24, 9, 10));
  });
  afterEach(() => core.dispose());

  const enable = (kind: 'water' | 'move' | 'eyes', patch: Partial<Record<string, unknown>> = {}): HealthDto =>
    core.ok<HealthDto>('health.set', { kind, enabled: true, everyMinutes: 60, windowStart: 540, windowEnd: 1080, weekdaysOnly: true, timeZone: TZ, ...patch });
  const health = () => core.queries.run<HealthDto[]>('health.list', {});
  const inbox = () => core.queries.run<InboxItemDto[]>('inbox.list', {});

  it('默认全部关闭；开启后在时段内按间隔提醒，不出现在普通提醒列表的“健康”以外', () => {
    expect(health().every((h) => !h.enabled)).toBe(true);
    const water = enable('water');
    expect(water).toMatchObject({ enabled: true, nextAt: sh(2026, 11, 24, 10), ruleText: '工作日 09:00–18:00 每隔 1 小时' });
    core.clock.set(sh(2026, 11, 24, 10, 0) + 1000);
    expect(materializeDue(core.db, core.clock.now(), id)).toBe(1);
    expect(inbox()[0]?.reminder?.content).toBe('喝口水吧');
  });

  it('离开期间不累积，回来后不补发', () => {
    enable('water');
    core.clock.set(sh(2026, 11, 24, 14));
    expect(materializeDue(core.db, core.clock.now(), id)).toBe(0);
    expect(health().find((h) => h.kind === 'water')?.nextAt).toBe(sh(2026, 11, 24, 15));
    // 在宽限时间内仍然提醒
    core.clock.set(sh(2026, 11, 24, 15) + HEALTH_GRACE_MS - 1000);
    expect(materializeDue(core.db, core.clock.now(), id)).toBe(1);
  });

  it('专注、安静模式、全屏时跳过这一次，不进信箱', () => {
    enable('eyes');
    core.clock.set(sh(2026, 11, 24, 10) + 1000);
    expect(materializeDue(core.db, core.clock.now(), id, 50, { healthAllowed: () => false })).toBe(0);
    expect(inbox()).toHaveLength(0);
    expect(health().find((h) => h.kind === 'eyes')?.nextAt).toBe(sh(2026, 11, 24, 11));
  });

  it('“起来活动”在空闲超过间隔一半后重新计时', () => {
    enable('move', { everyMinutes: 60 });
    core.clock.set(sh(2026, 11, 24, 9, 50));
    expect(resetMoveAfterIdle(core.db, core.clock.now(), 20 * MIN)).toBe(false);
    expect(resetMoveAfterIdle(core.db, core.clock.now(), 40 * MIN)).toBe(true);
    expect(health().find((h) => h.kind === 'move')?.nextAt).toBe(sh(2026, 11, 24, 11));
  });

  it('关闭后不再提醒', () => {
    enable('water');
    core.ok('health.set', { kind: 'water', enabled: false, everyMinutes: 60, windowStart: 540, windowEnd: 1080, weekdaysOnly: true, timeZone: TZ });
    core.clock.set(sh(2026, 11, 24, 10, 1));
    expect(materializeDue(core.db, core.clock.now(), id)).toBe(0);
  });
});

describe('每日简报', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(sh(2026, 11, 24, 8, 30));
  });
  afterEach(() => core.dispose());

  const brief = (gateOpen = true, mode: 'popup' | 'inbox' | 'off' = 'popup') =>
    maybeCreateBrief(core.db, core.clock.now(), TZ, { mode, gateOpen }, id);

  it('没有任何内容时不出现，当天不再检查', () => {
    expect(brief()).toBe('empty');
    core.ok('tasks.create', { title: '写周报' });
    expect(brief()).toBe('done');
  });

  it('汇总今天的提醒（时刻）、未完成待办、进行中的事项；每天只一次', () => {
    core.ok('reminders.create', { content: '交周报', dueAt: sh(2026, 11, 24, 15), timeZone: TZ });
    core.ok('reminders.create', { content: '明天的不算', dueAt: sh(2026, 11, 25, 9), timeZone: TZ });
    core.ok('tasks.create', { title: '写周报' });
    core.ok('topics.create', { title: '准备面试' });
    expect(buildBrief(core.db, core.clock.now(), TZ).map((l) => l.text)).toEqual(['15:00 交周报', '1 件待办还没完成', '正在进行：准备面试']);
    expect(brief()).toBe('popup');
    expect(brief()).toBe('done');
    const [bubble] = takePopupCandidates(core.db, core.clock.now());
    expect(bubble).toMatchObject({ kind: 'brief', lines: [{ view: 'reminders' }, { view: 'tasks' }, { view: 'topics' }] });
  });

  it('倒数日当天和前一天写进简报，其他日子不提', () => {
    // 测试时钟在 2026-11-24
    core.ok('countdowns.create', { title: '生日', targetDate: '2026-11-24' });
    core.ok('countdowns.create', { title: '考试', targetDate: '2026-11-25' });
    core.ok('countdowns.create', { title: '回家', targetDate: '2026-11-30' });
    expect(buildBrief(core.db, core.clock.now(), TZ).map((l) => l.text)).toEqual(['今天就是“生日”', '明天就是“考试”啦']);
  });

  it('门禁不通过时延后；到了晚上还没机会就只进信箱', () => {
    core.ok('tasks.create', { title: '写周报' });
    expect(brief(false)).toBe('deferred');
    core.clock.set(sh(2026, 11, 24, 20, 5));
    expect(brief(false)).toBe('inbox');
    expect(takePopupCandidates(core.db, core.clock.now())).toHaveLength(0);
    expect(core.queries.run<InboxItemDto[]>('inbox.list', {})[0]).toMatchObject({ category: 'brief', brief: [{ text: '1 件待办还没完成' }] });
  });

  it('设为只进信箱或关闭', () => {
    core.ok('tasks.create', { title: '写周报' });
    expect(brief(true, 'off')).toBe('off');
    expect(brief(true, 'inbox')).toBe('inbox');
    expect(takePopupCandidates(core.db, core.clock.now())).toHaveLength(0);
  });

  it('第二天重新生成', () => {
    core.ok('tasks.create', { title: '写周报' });
    brief();
    core.clock.set(sh(2026, 11, 25, 9));
    expect(localDate(core.clock.now(), TZ)).toBe('2026-11-25');
    expect(brief()).toBe('popup');
  });
});

describe('模型用量与花费', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const summary = () => core.queries.run<UsageSummary>('usage.summary', { timeZone: TZ });

  it('估算：中文约 1.25 字一个 token，英文约 4 个字符一个 token', () => {
    expect(estimateTokens('你好你好你')).toBe(4);
    expect(estimateTokens('hello world!')).toBe(3);
  });

  it('对话请求记录用量：服务返回值优先，否则估算；不含聊天内容', async () => {
    const runner = new ConversationRunner(core.db, core.clock, { onLive: () => undefined, onEnded: () => undefined }, id, TZ, core.commands);
    const { turnId } = core.ok<{ turnId: string }>('chat.send', { text: '明天下午三点提醒我改简历', model: 'DeepSeek · deepseek-chat' });
    const withUsage = mockModel([
      [...calls([{ name: 'reminders_create', args: { content: '改简历', when: { relativeDays: 1, period: 'afternoon', hour: 3 } } }]).slice(0, -1), { type: 'usage', promptTokens: 900, completionTokens: 40 }, { type: 'end', reason: 'tool_calls' }],
      say('好的'),
    ]);
    await runner.run(turnId, withUsage);
    const rows = core.db.all<{ prompt_tokens: number; completion_tokens: number; estimated: number; model: string; source: string }>(
      'SELECT prompt_tokens, completion_tokens, estimated, model, source FROM model_usage ORDER BY created_at',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ prompt_tokens: 900, completion_tokens: 40, estimated: 0, model: 'DeepSeek · deepseek-chat', source: 'chat' });
    expect(rows[1]?.estimated).toBe(1);
    expect(JSON.stringify(core.db.all('SELECT * FROM model_usage'))).not.toContain('简历');
    expect(summary().today).toMatchObject({ requests: 2, estimated: true });
  });

  it('请求没有到达服务时不记用量', async () => {
    const runner = new ConversationRunner(core.db, core.clock, { onLive: () => undefined, onEnded: () => undefined }, id, TZ, core.commands);
    const { turnId } = core.ok<{ turnId: string }>('chat.send', { text: '你好', model: 'm' });
    await runner.run(turnId, mockModel([[{ type: 'error', code: 'NETWORK', retryable: true }]]));
    expect(summary().today.requests).toBe(0);
  });

  it('填写单价后估算花费；每日上限到了暂停发送，当天可以临时放开', () => {
    const record = (p: number, c: number) =>
      recordUsage(core.db, { source: 'chat', model: 'm', promptTokens: p, completionTokens: c, estimated: false }, core.clock.now(), TZ, id);
    record(400_000, 100_000);
    expect(summary().costToday).toBeNull();
    core.ok('usage.setSettings', { dailyLimitTokens: 500_000, priceInputPerM: 2, priceOutputPerM: 8 });
    expect(summary().costToday).toBeCloseTo(1.6);
    expect(summary().limitReached).toBe(true);
    expect(usageAllowed(core.db, core.clock.now(), TZ)).toBe(false);
    core.ok('usage.liftToday', { timeZone: TZ });
    expect(usageAllowed(core.db, core.clock.now(), TZ)).toBe(true);
    // 第二天恢复
    core.clock.advance(24 * HOUR);
    expect(summary().today.totalTokens).toBe(0);
    expect(summary().month.totalTokens).toBe(500_000);
  });

  it('OpenAI 兼容适配器：请求用量；服务返回时产出 usage 事件；不认 stream_options 时去掉重试', async () => {
    const encoder = new TextEncoder();
    const sse = (chunks: string[]): Response =>
      new Response(new ReadableStream<Uint8Array>({ start: (c) => (chunks.forEach((x) => c.enqueue(encoder.encode(x))), c.close()) }), { status: 200 });
    const bodies: Array<Record<string, unknown>> = [];
    let rejectOnce = true;
    const fetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      if (rejectOnce && body['stream_options']) {
        rejectOnce = false;
        return new Response('{"error":{"message":"Unrecognized request argument: stream_options"}}', { status: 400 });
      }
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 1 } })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    };
    const adapter = new OpenAICompatibleAdapter({ baseUrl: 'https://api.example.com/v1', model: 'm' }, 'k', fetch);
    const events: ModelEvent[] = [];
    for await (const e of adapter.stream({ messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal)) events.push(e);
    expect(bodies[0]?.['stream_options']).toEqual({ include_usage: true });
    expect('stream_options' in (bodies[1] ?? {})).toBe(false);
    expect(events).toEqual([
      { type: 'text_delta', text: '好' },
      { type: 'usage', promptTokens: 12, completionTokens: 1 },
      { type: 'end', reason: 'stop' },
    ]);
  });
});

describe('快速记录与对话共用命令入口', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  it('不经过模型时可以直接存为笔记或待办', () => {
    core.ok('notes.create', { title: '', body: '周末买猫粮' });
    core.ok('tasks.create', { title: '写周报', dueAt: null });
    expect(core.queries.run<Array<{ body: string }>>('notebook.notes', {})[0]?.body).toBe('周末买猫粮');
    expect(core.queries.run<Array<{ title: string }>>('notebook.tasks', {})[0]?.title).toBe('写周报');
  });

  it('来自快速记录的请求计入用量，来源为 quick', async () => {
    const runner = new ConversationRunner(core.db, core.clock, { onLive: () => undefined, onEnded: () => undefined }, id, TZ, core.commands);
    const { turnId } = core.ok<{ turnId: string }>('chat.send', { text: '你好', model: 'm' });
    await runner.run(turnId, mockModel([say('x'), say('你好')]), { source: 'quick' });
    expect(core.db.all<{ source: string }>('SELECT source FROM model_usage').map((r) => r.source)).toEqual(['quick', 'quick']);
  });
});

describe('快速记录快捷键', () => {
  const OPTIONS = ['Control+Alt+Space', 'Control+Shift+Space', 'Control+Alt+N', 'Alt+Shift+Q'];
  const DEFAULT = 'Control+Alt+Space';
  const taken = (...keys: string[]) => (accelerator: string) => !keys.includes(accelerator);

  it('默认的能注册就用默认的', () => {
    expect(registerQuickShortcut(DEFAULT, DEFAULT, OPTIONS, taken())).toEqual({ active: DEFAULT, registered: true, fallbackFrom: null });
  });

  it('默认的被占用：改用下一个能注册的备选，并记下原来的', () => {
    expect(registerQuickShortcut(DEFAULT, DEFAULT, OPTIONS, taken(DEFAULT, 'Control+Shift+Space'))).toEqual({
      active: 'Control+Alt+N',
      registered: true,
      fallbackFrom: DEFAULT,
    });
  });

  it('用户自己选的被占用：不替换，只报告失败；注册时抛异常也算失败', () => {
    expect(registerQuickShortcut('Alt+Shift+Q', DEFAULT, OPTIONS, taken('Alt+Shift+Q'))).toEqual({ active: 'Alt+Shift+Q', registered: false, fallbackFrom: null });
    const throwing = () => {
      throw new Error('bad accelerator');
    };
    expect(registerQuickShortcut(DEFAULT, DEFAULT, OPTIONS, throwing)).toEqual({ active: DEFAULT, registered: false, fallbackFrom: null });
  });

  it('关闭快捷键时不注册；显示写法', () => {
    expect(registerQuickShortcut(null, DEFAULT, OPTIONS, taken())).toEqual({ active: null, registered: false, fallbackFrom: null });
    expect(shortcutLabel('Control+Alt+Space')).toBe('Ctrl + Alt + 空格');
  });
});
