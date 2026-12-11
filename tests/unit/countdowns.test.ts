import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppPrefs } from '../../src/main/application/app-prefs';
import {
  COUNTDOWN_RETENTION_MS,
  countdownText,
  daysBetween,
  isRealDate,
  shortDateText,
  type CountdownDto,
} from '../../src/shared/contracts/countdowns';
import { createTestCore, T0, type TestCore } from '../helpers/core';

const TZ = 'Asia/Shanghai';

describe('倒数日的日期计算', () => {
  it('按日历算天数，跨月、跨年、闰年都对', () => {
    expect(daysBetween('2026-12-10', '2026-12-10')).toBe(0);
    expect(daysBetween('2026-12-10', '2027-01-15')).toBe(36);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(daysBetween('2026-12-10', '2026-12-01')).toBe(-9);
  });

  it('说法和日期显示', () => {
    expect(countdownText(0)).toBe('就是今天');
    expect(countdownText(1)).toBe('明天');
    expect(countdownText(12)).toBe('还有 12 天');
    expect(countdownText(-3)).toBe('已过 3 天');
    expect(shortDateText('2026-12-31')).toBe('12月31日 周四');
  });

  it('不存在的日期不算数', () => {
    expect(isRealDate('2026-02-30')).toBe(false);
    expect(isRealDate('2028-02-29')).toBe(true);
    expect(isRealDate('2026-1-5')).toBe(false);
  });
});

describe('倒数日命令', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const list = (): CountdownDto[] => core.queries.run('countdowns.list', {});

  it('新建、按日期排序、改名改日期', () => {
    core.ok('countdowns.create', { title: '回家', targetDate: '2027-01-20' });
    const exam = core.ok<CountdownDto>('countdowns.create', { title: '考试', targetDate: '2027-01-15' });
    expect(list().map((c) => c.title)).toEqual(['考试', '回家']);
    const moved = core.ok<CountdownDto>('countdowns.update', { id: exam.id, revision: exam.revision, title: '期末考试', targetDate: '2027-02-01' });
    expect(moved.revision).toBe(2);
    expect(list().map((c) => c.title)).toEqual(['回家', '期末考试']);
  });

  it('名字为空、日期不存在时拒绝', () => {
    expect(core.exec('countdowns.create', { title: ' ', targetDate: '2027-01-15' })).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(core.exec('countdowns.create', { title: '考试', targetDate: '2027-02-30' })).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('删除可以撤销；保留期过了以后清理', () => {
    const c = core.ok<CountdownDto>('countdowns.create', { title: '考试', targetDate: '2027-01-15' });
    core.ok('countdowns.delete', { id: c.id });
    expect(list()).toHaveLength(0);
    core.ok('countdowns.restore', { id: c.id });
    expect(list()).toHaveLength(1);

    core.ok('countdowns.delete', { id: c.id });
    core.clock.advance(COUNTDOWN_RETENTION_MS + 1000);
    expect(core.exec('countdowns.restore', { id: c.id })).toMatchObject({ ok: false, errorCode: 'EXPIRED' });
    core.maintain();
    expect(core.exec('countdowns.restore', { id: c.id })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });

  it('同一个 operationId 重试不会建两个', () => {
    core.ok('countdowns.create', { title: '考试', targetDate: '2027-01-15' }, { operationId: 'same-op-123' });
    core.ok('countdowns.create', { title: '考试', targetDate: '2027-01-15' }, { operationId: 'same-op-123' });
    expect(list()).toHaveLength(1);
  });
});

describe('对话里加倒数日', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const prepare = (args: unknown, userText: string) =>
    core.commands.prepareTool('countdowns_create', args, { db: core.db, baseTime: T0, timeZone: TZ, userText });

  it('明确说了倒数：日期在本地换算，直接执行', () => {
    // T0 是 2026-11-24（周二）
    const r = prepare({ title: '考试', when: { date: '2027-01-15' } }, '帮我倒数到 1 月 15 日考试');
    expect(r).toMatchObject({ ok: true, prepared: { kind: 'ready', input: { title: '考试', targetDate: '2027-01-15' } } });
    const friday = prepare({ title: '回家', when: { weekday: 5, weekOffset: 1 } }, '下周五回家，帮我倒计时');
    expect(friday).toMatchObject({ ok: true, prepared: { kind: 'ready', input: { targetDate: '2026-12-04' } } });
  });

  it('没说日期、日期已过：追问，不执行', () => {
    expect(prepare({ title: '考试', when: {} }, '帮我倒数考试')).toMatchObject({ ok: true, prepared: { kind: 'needs_input', missing: ['date'] } });
    expect(prepare({ title: '考试', when: { date: '2026-11-01' } }, '倒数到 11 月 1 日')).toMatchObject({
      ok: true,
      prepared: { kind: 'needs_input', missing: ['date'] },
    });
  });

  it('用户没明确要倒数：先在卡片上确认', () => {
    const r = prepare({ title: '考试', when: { date: '2027-01-15' } }, '我 1 月 15 日考试');
    expect(r).toMatchObject({ ok: true, prepared: { kind: 'needs_input', missing: ['confirm'] } });
  });
});

describe('桌面卡片的开关', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  it('默认都不显示、跟着她、折成小签；保存后重启还在；存坏了的值退回默认', () => {
    const prefs = new AppPrefs(core.settings);
    const off = { enabled: false, onTop: false, docked: true, pinnedOpen: false };
    expect(prefs.value.deskCards).toEqual({ countdown: off, plan: off, papers: off });
    prefs.update({ deskCards: { countdown: { enabled: true, onTop: true, docked: false, pinnedOpen: true }, plan: off, papers: off } });
    expect(new AppPrefs(core.settings).value.deskCards.countdown).toEqual({ enabled: true, onTop: true, docked: false, pinnedOpen: true });

    core.settings.set('app.prefs', { ...prefs.value, deskCards: { countdown: 'oops', plan: { enabled: true, onTop: false } } });
    const reloaded = new AppPrefs(core.settings).value.deskCards;
    expect(reloaded.countdown).toEqual(off);
    // 旧版本只存了开关和置顶：补上跟着她、折成小签
    expect(reloaded.plan).toEqual({ enabled: true, onTop: false, docked: true, pinnedOpen: false });
  });
});
