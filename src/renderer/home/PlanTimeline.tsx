// 安排 · 按时间：待办和提醒混在一起，按到期时间分组。点一条在右侧打开详情。

import { useEffect, useState } from 'react';
import type { TaskDto } from '../../shared/contracts/notebook';
import type { ReminderDto } from '../../shared/contracts/reminders';
import { TIME_BUCKETS, timeBucketOf, type TimeBucket } from '../../shared/nest-layout';
import { formatTime, useQuery } from './api';
import { CountdownStrip } from './Countdowns';
import { Icon } from './icons';
import { useNestNav } from './nav';
import { useAction } from './useAction';

type Entry = { kind: 'task'; at: number | null; task: TaskDto } | { kind: 'reminder'; at: number; reminder: ReminderDto };

export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function PlanTimeline() {
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks', 'topics']);
  const { data: reminders } = useQuery('reminders.list', {}, ['reminders', 'tasks', 'topics']);
  const { data: topics } = useQuery('topics.list', {}, ['topics']);
  const nav = useNestNav();
  const now = useNow();

  const topicTitle = (id: string | null): string | null =>
    id ? ([...(topics?.active ?? []), ...(topics?.closed ?? [])].find((t) => t.id === id)?.title ?? null) : null;

  const entries: Entry[] = [
    ...(tasks?.filter((t) => t.status === 'open').map((task): Entry => ({ kind: 'task', at: task.dueAt, task })) ?? []),
    ...(reminders?.upcoming
      .filter((r) => r.status === 'scheduled' && !r.category?.startsWith('health:'))
      .map((reminder): Entry => ({ kind: 'reminder', at: reminder.dueAt, reminder })) ?? []),
  ];
  const groups = new Map<TimeBucket, Entry[]>();
  for (const entry of entries) {
    const bucket = timeBucketOf(entry.at, now);
    groups.set(bucket, [...(groups.get(bucket) ?? []), entry]);
  }
  for (const list of groups.values()) list.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || titleOf(a).localeCompare(titleOf(b)));
  const done = tasks?.filter((t) => t.status === 'done').sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0)) ?? [];
  const loaded = tasks !== undefined && reminders !== undefined;
  const past = reminders?.history.filter((r) => !r.category?.startsWith('health:')).sort((a, b) => b.dueAt - a.dueAt) ?? [];

  return (
    <section aria-labelledby="timeline-title">
      <header className="view-header">
        <h1 id="timeline-title">按时间</h1>
      </header>
      <CountdownStrip now={now} />
      {loaded && entries.length === 0 && (
        <div className="empty-state">
          <p className="empty-title">手上没有要做的事～</p>
          <p className="empty">点右上角“新建”，或者在顶上的输入框里说一句，例如“明天三点提醒我改简历”。</p>
        </div>
      )}
      {TIME_BUCKETS.map(({ id, label }) => {
        const list = groups.get(id);
        if (!list?.length) return null;
        return (
          <div className="plan-group" key={id}>
            <h2 className={`group-title${id === 'overdue' ? ' is-over' : ''}`}>
              {label}
              <span>{list.length}</span>
            </h2>
            <ul className="rows" role="list" aria-label={label}>
              {list.map((entry) => (
                <PlanRow key={`${entry.kind}:${entry.kind === 'task' ? entry.task.id : entry.reminder.id}`} entry={entry} bucket={id} topic={topicOf(entry, topicTitle)} />
              ))}
            </ul>
          </div>
        );
      })}
      {past.length > 0 && (
        <details className="done-section">
          <summary>最近到点或取消的提醒（{past.length}）</summary>
          <ul className="rows" role="list" aria-label="最近到点或取消的提醒">
            {past.slice(0, 50).map((reminder) => (
              <PlanRow key={reminder.id} entry={{ kind: 'reminder', at: reminder.dueAt, reminder }} bucket="past" topic={reminder.topic?.title ?? null} />
            ))}
          </ul>
        </details>
      )}
      {done.length > 0 && (
        <details className="done-section">
          <summary>已完成（{done.length}）</summary>
          <ul className="rows" role="list" aria-label="已完成的待办">
            {done.slice(0, 50).map((task) => (
              <PlanRow key={task.id} entry={{ kind: 'task', at: task.dueAt, task }} bucket="none" topic={topicTitle(task.topicId)} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function titleOf(entry: Entry): string {
  return entry.kind === 'task' ? entry.task.title : entry.reminder.content;
}

function topicOf(entry: Entry, topicTitle: (id: string | null) => string | null): string | null {
  return entry.kind === 'task' ? topicTitle(entry.task.topicId) : (entry.reminder.topic?.title ?? null);
}

function whenText(at: number | null, bucket: TimeBucket | 'past'): string {
  if (at === null) return '';
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return bucket === 'today' || bucket === 'tomorrow' ? hm : formatTime(at);
}

export function PlanRow({ entry, bucket, topic }: { entry: Entry; bucket: TimeBucket | 'past'; topic: string | null }) {
  const nav = useNestNav();
  const { busy, run } = useAction();
  const title = titleOf(entry);
  const open = (): void => nav.openDetail(entry.kind === 'task' ? { kind: 'task', id: entry.task.id } : { kind: 'reminder', id: entry.reminder.id });
  const done = entry.kind === 'task' && entry.task.status === 'done';

  return (
    <li className={`row${done ? ' is-done' : ''}${bucket === 'past' ? ' is-seen' : ''}`}>
      {entry.kind === 'task' ? (
        <input
          type="checkbox"
          className="check"
          checked={done}
          disabled={busy}
          aria-label={done ? `标记为未完成：${title}` : `标记为完成：${title}`}
          onChange={() => void run('tasks.setStatus', { id: entry.task.id, revision: entry.task.revision, status: done ? 'open' : 'done' })}
        />
      ) : (
        <span className="row-icon" aria-hidden="true">
          <Icon name={entry.reminder.kind === 'follow_up' ? 'chat' : 'bell'} />
        </span>
      )}
      <button type="button" className="row-open" onClick={open}>
        <span className="row-title">{title}</span>
        {entry.kind === 'reminder' && entry.reminder.recurrence && <span className="row-tag">{entry.reminder.recurrence.text}</span>}
        {topic && <span className="row-tag">{topic}</span>}
        <span className={`row-meta${bucket === 'overdue' && !done ? ' is-over' : ''}`}>{whenText(entry.at, bucket)}</span>
      </button>
    </li>
  );
}
