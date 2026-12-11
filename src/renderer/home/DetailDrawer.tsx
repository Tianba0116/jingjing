// 右侧面板：列表只负责浏览；查看、编辑、改期、删除，以及新建，都在这里，复用各页已有的卡片和表单。

import { useEffect, useRef } from 'react';
import type { NestCreate } from '../../shared/nest-layout';
import { useQuery } from './api';
import { CountdownComposer, CountdownDetail } from './Countdowns';
import { Icon, type IconName } from './icons';
import type { NestDetail } from './nav';
import { useNestNav } from './nav';
import { NoteComposer } from './NotesView';
import { ReminderCard, ReminderComposer } from './RemindersView';
import { TaskCard, TaskComposer } from './TasksView';
import { useToast } from './toast';
import { WatchPanel } from './WatchPanel';

const noop = (): void => {};

const NEW_TEXT: Record<NestCreate, { title: string; icon: IconName; hint: string }> = {
  task: { title: '新待办', icon: 'task', hint: '截止时间只用来排序和显示，不会到点提醒；要提醒请建一个提醒。' },
  reminder: { title: '新提醒', icon: 'bell', hint: '到点会在宠物旁边弹出，并留在信箱里。可以设成每天、每周重复。' },
  countdown: { title: '新倒数日', icon: 'hourglass', hint: '按日历数还有几天，会显示在这里和桌面的“倒数”卡片上（托盘 → 桌面卡片）。' },
  note: { title: '新笔记', icon: 'note', hint: '只存在这台电脑上，不会发给模型。' },
};

export function DetailDrawer({ detail, onClose }: { detail: NestDetail | null; onClose: () => void }) {
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<Element | null>(null);
  const open = detail !== null;

  useEffect(() => {
    if (!open) return;
    // 新建完转到查看时面板还开着，记住的仍是打开面板之前的位置
    if (!panel.current?.contains(document.activeElement)) opener.current = document.activeElement;
    // 新建时直接把光标放进第一个输入框
    const first = panel.current?.querySelector<HTMLElement>('input, textarea');
    (first ?? panel.current)?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener.current instanceof HTMLElement) opener.current.focus();
    };
  }, [open, detail?.kind, onClose]);

  if (!detail) return null;

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="drawer" ref={panel} tabIndex={-1} role="dialog" aria-modal="false" aria-label={labelOf(detail)}>
        {detail.kind === 'new' ? (
          <CreatePanel what={detail.what} onClose={onClose} />
        ) : detail.kind === 'watch' ? (
          <>
            <Top icon="papers" label={detail.id ? '改关注' : '加一个关注'} onClose={onClose} />
            <p className="drawer-hint">选 arXiv 分类、写几个关键词。每天查到的论文里，和它有关的会排出来；下面能看到按最近一次公告会命中哪些。</p>
            <WatchPanel id={detail.id} onClose={onClose} />
          </>
        ) : (
          <ViewPanel detail={detail} onClose={onClose} />
        )}
      </aside>
    </>
  );
}

function labelOf(detail: NestDetail): string {
  if (detail.kind === 'new') return NEW_TEXT[detail.what].title;
  if (detail.kind === 'watch') return detail.id ? '改关注' : '加一个关注';
  return '详情';
}

function Top({ icon, label, onClose }: { icon: IconName; label: string; onClose: () => void }) {
  return (
    <div className="drawer-top">
      <span className="drawer-kind">
        <Icon name={icon} />
        {label}
      </span>
      <button type="button" className="icon-button" aria-label="关闭面板" title="关闭（Esc）" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function CreatePanel({ what, onClose }: { what: NestCreate; onClose: () => void }) {
  const nav = useNestNav();
  const toast = useToast();
  const text = NEW_TEXT[what];
  return (
    <>
      <Top icon={text.icon} label={text.title} onClose={onClose} />
      <p className="drawer-hint">{text.hint}</p>
      <div className="drawer-form">
        {what === 'task' && <TaskComposer onCreated={(task) => nav.openDetail({ kind: 'task', id: task.id })} />}
        {what === 'reminder' && <ReminderComposer onCreated={(r) => nav.openDetail({ kind: 'reminder', id: r.id })} />}
        {what === 'countdown' && (
          <CountdownComposer
            onCreated={() => {
              onClose();
              toast.show({ message: '倒数日加好啦' });
            }}
          />
        )}
        {what === 'note' && (
          <NoteComposer
            onCreated={() => {
              onClose();
              toast.show({ message: '笔记存好啦' });
            }}
          />
        )}
      </div>
    </>
  );
}

function ViewPanel({ detail, onClose }: { detail: Extract<NestDetail, { kind: 'task' | 'reminder' | 'countdown' }>; onClose: () => void }) {
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks', 'topics']);
  const { data: reminders } = useQuery('reminders.list', {}, ['reminders', 'tasks', 'topics']);
  const { data: countdowns } = useQuery('countdowns.list', {}, ['countdowns']);

  const task = detail.kind === 'task' ? tasks?.find((t) => t.id === detail.id) : undefined;
  const reminder =
    detail.kind === 'reminder' ? (reminders?.upcoming.find((r) => r.id === detail.id) ?? reminders?.history.find((r) => r.id === detail.id)) : undefined;
  const countdown = detail.kind === 'countdown' ? countdowns?.find((c) => c.id === detail.id) : undefined;
  const loaded = detail.kind === 'task' ? tasks !== undefined : detail.kind === 'reminder' ? reminders !== undefined : countdowns !== undefined;
  const gone = loaded && !task && !reminder && !countdown;

  // 记录被删除（例如在面板里点了删除）后面板自己关上，撤销提示仍然在
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  const label = detail.kind === 'task' ? '待办' : detail.kind === 'countdown' ? '倒数日' : reminder?.kind === 'follow_up' ? '跟进' : '提醒';
  const icon: IconName = detail.kind === 'task' ? 'task' : detail.kind === 'countdown' ? 'hourglass' : reminder?.kind === 'follow_up' ? 'chat' : 'bell';

  return (
    <>
      <Top icon={icon} label={label} onClose={onClose} />
      <ul className="card-list drawer-body" role="list">
        {task && <TaskCard key={task.id} task={task} focused={false} onFocused={noop} />}
        {reminder && <ReminderCard key={reminder.id} reminder={reminder} />}
        {countdown && <CountdownDetail key={countdown.id} countdown={countdown} onClose={onClose} />}
      </ul>
      {!loaded && <p className="empty">正在读取…</p>}
    </>
  );
}
