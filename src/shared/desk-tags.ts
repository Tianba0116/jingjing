// 跟着宠物的桌面卡片折起来时的小签：一句话说清这张卡片最要紧的事。纯计算，便于测试。

import { daysBetween, localDateKey, type CountdownDto } from './contracts/countdowns';
import type { FocusDto, PomodoroDto } from './contracts/focus';
import type { PaperCardDto } from './contracts/papers';
import type { TaskDto } from './contracts/notebook';
import type { ReminderDto } from './contracts/reminders';
import { formatClock } from './format-time';
import { isSameLocalDay } from './nest-layout';

/** calm 平常；active 正在进行（专注、今天就是倒数日）；urgent 提醒快到了或有待办过期 */
export type TagTone = 'calm' | 'active' | 'urgent';

export interface DeskTag {
  text: string;
  tone: TagTone;
  /** 读屏用的完整说法 */
  label: string;
}

/** 提醒在这么久之内就换颜色 */
export const SOON_MS = 10 * 60_000;
/** 小签上的标题最多几个字 */
const TITLE_CHARS = 8;

export function shortTitle(title: string, max = TITLE_CHARS): string {
  const chars = Array.from(title.trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** 剩余时间：25:00、1:05:00 */
export function clockText(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 倒数卡片：专注进行中时是剩余时间，否则是最近的倒数日 */
export function countdownTag(input: {
  focus: FocusDto | null;
  pomodoro: PomodoroDto | null;
  countdowns: readonly CountdownDto[];
  now: number;
}): DeskTag {
  const { focus, pomodoro, now } = input;
  if (focus?.status === 'running') {
    const left = clockText((focus.dueAt ?? now) - now);
    return { text: `专注 ${left}`, tone: 'active', label: `专注中，还剩 ${left}` };
  }
  if (focus) {
    const left = clockText(focus.remainingMs ?? 0);
    return { text: `暂停 ${left}`, tone: 'calm', label: `专注已暂停，还剩 ${left}` };
  }
  if (pomodoro?.breakDueAt) {
    const left = clockText(pomodoro.breakDueAt - now);
    return { text: `休息 ${left}`, tone: 'active', label: `休息中，还剩 ${left}` };
  }
  if (pomodoro) return { text: '番茄钟等你', tone: 'calm', label: '番茄钟等你开始下一轮' };

  const today = localDateKey(now);
  const next = input.countdowns.filter((c) => c.targetDate >= today).sort((a, b) => a.targetDate.localeCompare(b.targetDate))[0];
  if (!next) return { text: '还没有倒数日', tone: 'calm', label: '还没有倒数日' };
  const days = daysBetween(today, next.targetDate);
  const title = shortTitle(next.title);
  if (days === 0) return { text: `${title} 就是今天`, tone: 'active', label: `今天就是${next.title}` };
  if (days === 1) return { text: `${title} 明天`, tone: 'calm', label: `明天就是${next.title}` };
  return { text: `${title} ${days} 天`, tone: 'calm', label: `离${next.title}还有 ${days} 天` };
}

/** 今天的安排：今天下一件事；提醒快到了、有待办过期时换颜色 */
export function planTag(input: { tasks: readonly TaskDto[]; reminders: readonly ReminderDto[]; now: number }): DeskTag {
  const { now } = input;
  const upcoming = [
    ...input.reminders
      .filter((r) => r.status === 'scheduled' && !r.category?.startsWith('health:') && r.dueAt >= now && isSameLocalDay(r.dueAt, now))
      .map((r) => ({ at: r.dueAt, title: r.content, reminder: true })),
    ...input.tasks
      .filter((t) => t.status === 'open' && t.dueAt !== null && t.dueAt >= now && isSameLocalDay(t.dueAt, now))
      .map((t) => ({ at: t.dueAt as number, title: t.title, reminder: false })),
  ].sort((a, b) => a.at - b.at);
  const overdue = input.tasks.filter((t) => t.status === 'open' && t.dueAt !== null && t.dueAt < now).length;
  const next = upcoming[0];
  const soon = next !== undefined && next.reminder && next.at - now <= SOON_MS;
  const tone: TagTone = soon || overdue > 0 ? 'urgent' : 'calm';
  const overdueText = overdue > 0 ? `，${overdue} 件待办过期了` : '';
  if (next) {
    const at = formatClock(next.at);
    return { text: `${at} ${shortTitle(next.title)}`, tone, label: `下一件：${at} ${next.title}${overdueText}` };
  }
  if (overdue > 0) return { text: `${overdue} 件过期了`, tone, label: `${overdue} 件待办过期了` };
  return { text: '今天没事啦', tone, label: '今天没有别的安排了' };
}

/** 今天的论文：还有几篇没处理；今天的刚到、还没展开看过时亮起来 */
export function papersTag(card: PaperCardDto): DeskTag {
  if (!card.hasWatches) return { text: '论文', tone: 'calm', label: '还没有关注的领域' };
  const left = card.items.length + card.remaining;
  if (left > 0) {
    return card.unread
      ? { text: `论文 ${left}`, tone: 'active', label: `今天有 ${card.matched} 篇新论文和你的关注有关，还没看` }
      : { text: `论文 ${left}`, tone: 'calm', label: `还有 ${left} 篇论文没处理` };
  }
  const state = card.status?.state;
  if (state === 'checking' || state === 'waiting') {
    return { text: '论文 …', tone: 'calm', label: state === 'checking' ? '正在查 arXiv' : 'arXiv 还没更新，等会儿再看' };
  }
  if (card.matched === 0) return { text: '论文 0', tone: 'calm', label: '最近一次公告里没有和你的关注有关的论文' };
  return { text: '论文 ✓', tone: 'calm', label: '这一批论文都处理过了' };
}
