// 今天的安排：今天的提醒和到期、过期的待办，按时间排，带“现在”线。今天没有时显示明天最早的几条。

import type { NestRecordRef } from '../../shared/contracts/nest-ipc';
import type { TaskDto } from '../../shared/contracts/notebook';
import type { ReminderDto } from '../../shared/contracts/reminders';
import { planTag } from '../../shared/desk-tags';
import { formatClock } from '../../shared/format-time';
import { isSameLocalDay } from '../../shared/nest-layout';
import { Icon } from '../home/icons';
import { useCardQuery, useNow, useRun } from './data';
import { TagButton, type TagProps } from './Tag';

const TOMORROW_SHOWN = 3;
const DAY_MS = 86_400_000;

interface Item {
  key: string;
  at: number;
  title: string;
  ref: NestRecordRef;
  task: TaskDto | null;
  icon: 'bell' | 'chat' | null;
}

/** 折起来时：今天下一件事；提醒快到了、有待办过期时换颜色 */
export function PlanTag(props: TagProps) {
  const tasks = useCardQuery<TaskDto[]>('notebook.tasks', ['tasks', 'topics']);
  const reminders = useCardQuery<{ upcoming: ReminderDto[]; history: ReminderDto[] }>('reminders.list', ['reminders', 'tasks', 'topics']);
  const now = useNow(30_000);
  const tag = tasks && reminders ? planTag({ tasks, reminders: [...reminders.upcoming, ...reminders.history], now }) : null;
  return <TagButton {...props} tag={tag} />;
}

export function PlanCard() {
  const tasks = useCardQuery<TaskDto[]>('notebook.tasks', ['tasks', 'topics']);
  const reminders = useCardQuery<{ upcoming: ReminderDto[]; history: ReminderDto[] }>('reminders.list', ['reminders', 'tasks', 'topics']);
  const now = useNow(30_000);
  const { busy, run } = useRun();
  if (!tasks || !reminders) return <p className="muted card-loading">正在看今天的安排…</p>;

  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const onDay = (at: number, dayStart: number): boolean => isSameLocalDay(at, dayStart);
  const reminderItems = (day: number): Item[] =>
    [...reminders.upcoming, ...reminders.history]
      .filter((r) => onDay(r.dueAt, day) && r.status !== 'cancelled' && !r.category?.startsWith('health:'))
      .map((r) => ({ key: `r:${r.id}`, at: r.dueAt, title: r.content, ref: { kind: 'reminder', id: r.id }, task: null, icon: r.kind === 'follow_up' ? 'chat' : 'bell' }));
  const taskItems = (day: number, withOverdue: boolean): Item[] =>
    tasks
      .filter((t) => t.dueAt !== null && (onDay(t.dueAt, day) || (withOverdue && t.status === 'open' && t.dueAt < day)))
      .map((t) => ({ key: `t:${t.id}`, at: t.dueAt as number, title: t.title, ref: { kind: 'task', id: t.id }, task: t, icon: null }));

  const today = [...reminderItems(startOfToday), ...taskItems(startOfToday, true)].sort((a, b) => a.at - b.at);
  const tomorrowStart = new Date(startOfToday + DAY_MS * 1.5).setHours(0, 0, 0, 0);
  const tomorrow =
    today.length === 0
      ? [...reminderItems(tomorrowStart), ...taskItems(tomorrowStart, false).filter((i) => i.task?.status === 'open')]
          .sort((a, b) => a.at - b.at)
          .slice(0, TOMORROW_SHOWN)
      : [];
  const nowIndex = today.findIndex((i) => i.at >= now);

  const row = (item: Item, past: boolean) => {
    const done = item.task?.status === 'done';
    const overdue = item.task !== null && !done && item.at < startOfToday;
    return (
      <li key={item.key} className={`item${past ? ' is-past' : ''}${done ? ' is-done' : ''}`}>
        {item.task ? (
          <input
            type="checkbox"
            checked={done}
            disabled={busy}
            aria-label={done ? `标记为未完成：${item.title}` : `标记为完成：${item.title}`}
            onChange={() =>
              item.task && void run('tasks.setStatus', { id: item.task.id, revision: item.task.revision, status: done ? 'open' : 'done' })
            }
          />
        ) : (
          <span className="item-icon" aria-hidden="true">
            <Icon name={item.icon ?? 'bell'} />
          </span>
        )}
        <button type="button" className="item-open" onClick={() => window.card.openNest({ detail: item.ref })}>
          <span className="item-title">{item.title}</span>
          <time className={overdue ? 'is-over' : ''}>{overdue ? '已过期' : formatClock(item.at)}</time>
        </button>
      </li>
    );
  };

  return (
    <>
      <p className="plan-date">{dateLine(now)}</p>
      {today.length > 0 && (
        <ol className="items">
          {today.map((item, i) => [
            i === nowIndex && <NowLine key="now" now={now} />,
            row(item, item.at < now && item.task === null),
          ])}
          {nowIndex === -1 && <NowLine now={now} />}
        </ol>
      )}
      {today.length === 0 && (
        <div className="card-empty">
          <p>今天没有安排啦，歇一歇～</p>
          {tomorrow.length > 0 && <p className="muted">明天：</p>}
        </div>
      )}
      {tomorrow.length > 0 && <ol className="items">{tomorrow.map((item) => row(item, false))}</ol>}
      <button type="button" className="more" onClick={() => window.card.openNest({ page: 'plan' })}>
        全部安排
      </button>
    </>
  );
}

function NowLine({ now }: { now: number }) {
  return (
    <li className="now" aria-label={`现在 ${formatClock(now)}`}>
      <time>{formatClock(now)}</time>
      <hr />
    </li>
  );
}

function dateLine(now: number): string {
  const d = new Date(now);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]}`;
}
