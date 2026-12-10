import { describe, expect, it } from 'vitest';
import type { CountdownDto } from '../../src/shared/contracts/countdowns';
import type { FocusDto, PomodoroDto } from '../../src/shared/contracts/focus';
import type { TaskDto } from '../../src/shared/contracts/notebook';
import type { ReminderDto } from '../../src/shared/contracts/reminders';
import { clockText, countdownTag, planTag, shortTitle } from '../../src/shared/desk-tags';

// 本地时间 2026-12-10 14:00
const NOW = new Date(2026, 11, 10, 14, 0).getTime();
const at = (h: number, m = 0, dayOffset = 0): number => new Date(2026, 11, 10 + dayOffset, h, m).getTime();

const countdown = (title: string, targetDate: string): CountdownDto =>
  ({ id: title, title, targetDate, revision: 1, createdAt: 0, updatedAt: 0, deletedAt: null }) as CountdownDto;
const task = (title: string, dueAt: number | null, status: 'open' | 'done' = 'open'): TaskDto => ({ id: title, title, status, dueAt }) as TaskDto;
const reminder = (content: string, dueAt: number, extra: Partial<ReminderDto> = {}): ReminderDto =>
  ({ id: content, content, dueAt, status: 'scheduled', kind: 'reminder', category: null, ...extra }) as ReminderDto;

describe('倒数卡片的小签', () => {
  const none = { focus: null, pomodoro: null, now: NOW };

  it('专注进行中显示剩余时间；暂停、休息各有说法', () => {
    const running = { status: 'running', dueAt: NOW + 18 * 60_000 + 20_000, remainingMs: null } as FocusDto;
    expect(countdownTag({ ...none, focus: running, countdowns: [] })).toMatchObject({ text: '专注 18:20', tone: 'active' });
    const paused = { status: 'paused', dueAt: null, remainingMs: 5 * 60_000 } as FocusDto;
    expect(countdownTag({ ...none, focus: paused, countdowns: [] }).text).toBe('暂停 05:00');
    const rest = { breakDueAt: NOW + 4 * 60_000 } as PomodoroDto;
    expect(countdownTag({ ...none, pomodoro: rest, countdowns: [] })).toMatchObject({ text: '休息 04:00', tone: 'active' });
  });

  it('没有专注时显示最近的倒数日，过去的不算', () => {
    const list = [countdown('回家', '2027-01-20'), countdown('考试', '2026-12-22'), countdown('早过了', '2026-12-01')];
    expect(countdownTag({ ...none, countdowns: list })).toMatchObject({ text: '考试 12 天', tone: 'calm', label: '离考试还有 12 天' });
    expect(countdownTag({ ...none, countdowns: [countdown('生日', '2026-12-11')] }).text).toBe('生日 明天');
    expect(countdownTag({ ...none, countdowns: [countdown('生日', '2026-12-10')] })).toMatchObject({ text: '生日 就是今天', tone: 'active' });
    expect(countdownTag({ ...none, countdowns: [] }).text).toBe('还没有倒数日');
  });
});

describe('今天安排的小签', () => {
  it('显示今天下一件事；没有了就说今天没事', () => {
    const r = planTag({ tasks: [task('写周报', at(17))], reminders: [reminder('组会', at(15)), reminder('早会', at(9))], now: NOW });
    expect(r).toMatchObject({ text: '15:00 组会', tone: 'calm' });
    expect(planTag({ tasks: [task('明天的事', at(10, 0, 1))], reminders: [], now: NOW })).toMatchObject({ text: '今天没事啦', tone: 'calm' });
  });

  it('提醒十分钟内要到、有待办过期时换颜色', () => {
    expect(planTag({ tasks: [], reminders: [reminder('组会', at(14, 8))], now: NOW }).tone).toBe('urgent');
    expect(planTag({ tasks: [], reminders: [reminder('组会', at(14, 30))], now: NOW }).tone).toBe('calm');
    const late = planTag({ tasks: [task('交表', at(11))], reminders: [], now: NOW });
    expect(late).toMatchObject({ text: '1 件过期了', tone: 'urgent' });
    const both = planTag({ tasks: [task('交表', at(11)), task('写周报', at(17))], reminders: [], now: NOW });
    expect(both).toMatchObject({ text: '17:00 写周报', tone: 'urgent' });
    expect(both.label).toContain('1 件待办过期了');
  });

  it('做完的待办、取消的提醒和健康提醒不算', () => {
    const r = planTag({
      tasks: [task('交表', at(11), 'done'), task('写周报', at(15), 'done')],
      reminders: [reminder('取消了', at(14, 5), { status: 'cancelled' }), reminder('喝水', at(14, 5), { category: 'health:water' })],
      now: NOW,
    });
    expect(r).toMatchObject({ text: '今天没事啦', tone: 'calm' });
  });
});

describe('小签上的文字', () => {
  it('标题太长截断，时间格式', () => {
    expect(shortTitle('期末考试')).toBe('期末考试');
    expect(shortTitle('一二三四五六七八九十')).toBe('一二三四五六七…');
    expect(clockText(65 * 60_000)).toBe('1:05:00');
    expect(clockText(-5)).toBe('00:00');
  });
});
