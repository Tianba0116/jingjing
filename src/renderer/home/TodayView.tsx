// 今天：打开小窝先看到的页面。只用现有查询在本地拼出来，不经过模型。

import { handled } from '../../shared/contracts/papers';
import type { ReminderDto } from '../../shared/contracts/reminders';
import { formatClock } from '../../shared/format-time';
import { greetingOf, isSameLocalDay, timeBucketOf } from '../../shared/nest-layout';
import avatarUrl from '../pet/art/avatar.webp';
import { useQuery } from './api';
import { Icon } from './icons';
import { InboxCard } from './InboxView';
import { useNestNav } from './nav';
import { PlanRow, useNow } from './PlanTimeline';
import { useAction } from './useAction';

const ATTENTION_SHOWN = 4;

export function TodayView() {
  const { data: inbox } = useQuery('inbox.list', {}, ['inbox', 'reminders', 'focus', 'tasks', 'topics']);
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks', 'topics']);
  const { data: reminders } = useQuery('reminders.list', {}, ['reminders', 'tasks', 'topics']);
  const { busy, run } = useAction();
  const nav = useNestNav();
  const now = useNow();

  const unread = inbox?.filter((i) => i.status === 'unread') ?? [];
  const todayTasks =
    tasks
      ?.filter((t) => t.status === 'open' && t.dueAt !== null && ['overdue', 'today'].includes(timeBucketOf(t.dueAt, now)))
      .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0)) ?? [];
  const undated = tasks?.filter((t) => t.status === 'open' && t.dueAt === null).length ?? 0;
  const todayReminders = [...(reminders?.upcoming ?? []), ...(reminders?.history ?? [])]
    .filter((r) => isSameLocalDay(r.dueAt, now) && r.status !== 'cancelled' && !r.category?.startsWith('health:'))
    .sort((a, b) => a.dueAt - b.dueAt);
  const remindersLeft = todayReminders.filter((r) => r.dueAt >= now).length;
  const loaded = inbox !== undefined && tasks !== undefined && reminders !== undefined;

  return (
    <section aria-labelledby="today-title" className="today">
      <div className="hello">
        <img src={avatarUrl} alt="" />
        <div className="hello-bubble">
          <h1 id="today-title">
            {greetingOf(now)}～<span>{dayTitle(now)}</span>
          </h1>
          {loaded && <p>{overview(unread.length, remindersLeft, todayTasks.length)}</p>}
        </div>
      </div>
      <div className="today-cols">
        <div className="today-col">
          <div className="panel">
            <h2 className="panel-title">
              需要你看一下
              {unread.length > 1 && (
                <button type="button" className="link-button" disabled={busy} onClick={() => void run('inbox.markAllRead', {})}>
                  全部标为已读
                </button>
              )}
            </h2>
            {loaded && unread.length === 0 && <p className="calm">都看完啦。到点的提醒和读完的资料会出现在这里。</p>}
            <ul className="card-list attention" role="list" aria-label="需要你看一下">
              {unread.slice(0, ATTENTION_SHOWN).map((item) => (
                <InboxCard key={item.id} item={item} />
              ))}
            </ul>
            <button type="button" className="link-button more" onClick={() => nav.go('inbox')}>
              {unread.length > ATTENTION_SHOWN ? `还有 ${unread.length - ATTENTION_SHOWN} 条，打开信箱` : '打开信箱'}
            </button>
          </div>
          <div className="panel">
            <h2 className="panel-title">
              今天的提醒
              <button type="button" className="link-button" onClick={() => nav.go('timeline')}>
                全部安排
              </button>
            </h2>
            {loaded && todayReminders.length === 0 && <p className="calm">今天没有提醒。</p>}
            {todayReminders.length > 0 && <Timeline reminders={todayReminders} now={now} />}
          </div>
        </div>
        <div className="today-col">
          <div className="panel">
            <h2 className="panel-title">
              今天的待办
              <button type="button" className="link-button" onClick={() => nav.go('timeline')}>
                全部安排
              </button>
            </h2>
            {loaded && todayTasks.length === 0 && (
              <p className="calm">{undated > 0 ? `今天没有到期的待办；另有 ${undated} 件没定时间。` : '今天没有到期的待办。'}</p>
            )}
            <ul className="rows" role="list" aria-label="今天的待办">
              {todayTasks.map((task) => (
                <PlanRow key={task.id} entry={{ kind: 'task', at: task.dueAt, task }} bucket={timeBucketOf(task.dueAt, now)} topic={null} />
              ))}
            </ul>
          </div>
          <FocusPanel />
          <PapersPanel />
        </div>
      </div>
    </section>
  );
}

function dayTitle(now: number): string {
  const d = new Date(now);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]}`;
}

function overview(unread: number, reminders: number, tasks: number): string {
  const parts: string[] = [];
  if (reminders > 0) parts.push(`${reminders} 个提醒`);
  if (tasks > 0) parts.push(`${tasks} 件待办`);
  const rest = parts.length ? `今天还有 ${parts.join('、')}。` : '今天没有别的安排，可以歇一歇～';
  return unread > 0 ? `有 ${unread} 件事要你看一下；${rest}` : rest;
}

function Timeline({ reminders, now }: { reminders: ReminderDto[]; now: number }) {
  const nav = useNestNav();
  const nowIndex = reminders.findIndex((r) => r.dueAt >= now);
  const items = reminders.map((r) => (
    <li key={r.id} className={r.dueAt < now ? 'is-past' : ''}>
      <button type="button" onClick={() => nav.openDetail({ kind: 'reminder', id: r.id })}>
        <time dateTime={new Date(r.dueAt).toISOString()}>{formatClock(r.dueAt)}</time>
        <span className="pin" aria-hidden="true" />
        <span className="tl-text">
          {r.kind === 'follow_up' && <Icon name="chat" />}
          {r.content}
        </span>
      </button>
    </li>
  ));
  const line = (
    <li key="now" className="tl-now" aria-label={`现在 ${formatClock(now)}`}>
      <time>{formatClock(now)}</time>
      <hr />
    </li>
  );
  items.splice(nowIndex === -1 ? items.length : nowIndex, 0, line);
  return (
    <ol className="timeline" aria-label="今天的提醒">
      {items}
    </ol>
  );
}

function FocusPanel() {
  const { data: focus } = useQuery('focus.state', {}, ['focus', 'tasks']);
  const { data: pomodoro } = useQuery('pomodoro.state', {}, ['focus', 'tasks']);
  const nav = useNestNav();
  const now = useNow(15_000);
  const active = focus?.active ?? null;
  const cycle = pomodoro?.active ?? null;
  const left = active ? (active.status === 'running' ? (active.dueAt ?? now) - now : (active.remainingMs ?? 0)) : null;
  const minutes = left === null ? null : Math.max(0, Math.ceil(left / 60_000));
  const state = active
    ? active.status === 'running'
      ? cycle
        ? `番茄钟第 ${cycle.round} 轮`
        : '专注中'
      : '已暂停'
    : cycle
      ? cycle.phase === 'short_break' || cycle.phase === 'long_break'
        ? '番茄钟休息中'
        : '番茄钟等你开始下一轮'
      : '没有在专注';
  const today = focus?.recent.filter((s) => isSameLocalDay(s.startedAt, now)) ?? [];
  const countedMin = Math.round(today.reduce((sum, s) => sum + (s.countedMs ?? 0), 0) / 60_000);

  return (
    <div className="panel focus-panel">
      <div className="ring" aria-hidden="true">
        <span>{minutes === null ? '—' : minutes}</span>
      </div>
      <div className="focus-text">
        <h2 className="panel-title plain">专注</h2>
        <p className="meta">
          <span>{minutes === null ? state : `${state}，还剩 ${minutes} 分钟`}</span>
          {active?.task && <span>{active.task.title}</span>}
          {countedMin > 0 && <span>今天已专注 {countedMin} 分钟</span>}
        </p>
        <button type="button" className={active || cycle ? '' : 'primary'} onClick={() => nav.go('focus')}>
          {active || cycle ? '查看' : '开始专注'}
        </button>
      </div>
    </div>
  );
}

function PapersPanel() {
  const { data: days } = useQuery('paper.days', { limit: 1 }, ['papers', 'inbox']);
  const nav = useNestNav();
  const day = days?.[0];
  if (!day || day.papers.length === 0) return null;
  // 已经按相关度排好：没处理的在前
  const papers = [...day.papers].sort((a, b) => Number(handled(a)) - Number(handled(b))).slice(0, 3);
  const unseen = day.papers.filter((p) => !handled(p)).length;
  return (
    <div className="panel">
      <h2 className="panel-title">
        新论文 · {Number(day.date.slice(5, 7))}月{Number(day.date.slice(8))}日
        <button type="button" className="link-button" onClick={() => nav.go('papers')}>
          {unseen > 0 ? `${unseen} 篇没处理` : '全部'}
        </button>
      </h2>
      <ul className="rows" role="list" aria-label="最新一期论文">
        {papers.map((p) => (
          <li key={p.arxivId} className={`row${handled(p) ? ' is-seen' : ''}`}>
            <span className="row-icon" aria-hidden="true">
              <Icon name="book" />
            </span>
            <button type="button" className="row-open" onClick={() => nav.go('papers')}>
              <span className="row-title">{p.title}</span>
              <span className="row-tag">{p.primaryCategory ?? p.category}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
