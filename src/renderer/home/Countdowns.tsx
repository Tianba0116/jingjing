// 倒数日：安排页顶上的一排、新建表单、右侧面板里的修改和删除。

import { useState, type FormEvent } from 'react';
import {
  COUNTDOWN_TITLE_MAX,
  countdownText,
  daysBetween,
  localDateKey,
  shortDateText,
  type CountdownDto,
} from '../../shared/contracts/countdowns';
import { UNDO_WINDOW_MS } from '../../shared/contracts/notebook';
import { useQuery } from './api';
import { Icon } from './icons';
import { useNestNav } from './nav';
import { useToast } from './toast';
import { useAction } from './useAction';

/** 安排页顶上：还没到的倒数日一排小卡片；过了的收在后面 */
export function CountdownStrip({ now }: { now: number }) {
  const { data } = useQuery('countdowns.list', {}, ['countdowns']);
  const nav = useNestNav();
  const today = localDateKey(now);
  if (!data || data.length === 0) return null;
  const upcoming = data.filter((c) => c.targetDate >= today);
  const past = data.filter((c) => c.targetDate < today).reverse();
  const chip = (c: CountdownDto) => {
    const days = daysBetween(today, c.targetDate);
    return (
      <li key={c.id}>
        <button type="button" className={`cd-chip${days < 0 ? ' is-past' : ''}`} onClick={() => nav.openDetail({ kind: 'countdown', id: c.id })}>
          <span className="cd-title">{c.title}</span>
          <span className="cd-days">{days > 1 ? <><b>{days}</b> 天</> : countdownText(days)}</span>
        </button>
      </li>
    );
  };
  return (
    <section className="countdowns" aria-label="倒数日">
      <h2 className="group-title">
        <Icon name="hourglass" />
        倒数日
      </h2>
      {upcoming.length > 0 ? (
        <ul className="cd-list" role="list">
          {upcoming.map(chip)}
        </ul>
      ) : (
        <p className="calm">没有还没到的倒数日。</p>
      )}
      {past.length > 0 && (
        <details className="done-section">
          <summary>已过的倒数日（{past.length}）</summary>
          <ul className="cd-list" role="list">
            {past.map(chip)}
          </ul>
        </details>
      )}
    </section>
  );
}

function CountdownForm({
  initial,
  submitLabel,
  onSubmit,
  busy,
}: {
  initial: { title: string; targetDate: string };
  submitLabel: string;
  onSubmit: (value: { title: string; targetDate: string }) => Promise<boolean>;
  busy: boolean;
}) {
  const [title, setTitle] = useState(initial.title);
  const [date, setDate] = useState(initial.targetDate);
  const ready = title.trim().length > 0 && date.length === 10;
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!ready || busy) return;
    if (await onSubmit({ title: title.trim(), targetDate: date })) {
      setTitle('');
      setDate('');
    }
  };
  const days = date.length === 10 ? daysBetween(localDateKey(Date.now()), date) : null;
  return (
    <form className="composer composer-row" onSubmit={submit} aria-label={submitLabel}>
      <label className="field">
        <span>倒数什么</span>
        <input value={title} maxLength={COUNTDOWN_TITLE_MAX} placeholder="例如“期末考试”“回家”" onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="field">
        <span>哪一天</span>
        <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      {days !== null && <p className="meta">{days < 0 ? `这一天已经过去 ${-days} 天了` : countdownText(days)}</p>}
      <button type="submit" className="primary" disabled={!ready || busy}>
        {submitLabel}
      </button>
    </form>
  );
}

export function CountdownComposer({ onCreated }: { onCreated?: (c: CountdownDto) => void }) {
  const { busy, run } = useAction();
  return (
    <CountdownForm
      initial={{ title: '', targetDate: '' }}
      submitLabel="添加"
      busy={busy}
      onSubmit={async (value) => {
        const result = await run<CountdownDto>('countdowns.create', value);
        if (result.ok) onCreated?.(result.result);
        return result.ok;
      }}
    />
  );
}

/** 右侧面板：看、改名改日期、删除（可撤销） */
export function CountdownDetail({ countdown, onClose }: { countdown: CountdownDto; onClose: () => void }) {
  const { busy, run } = useAction();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const days = daysBetween(localDateKey(Date.now()), countdown.targetDate);

  const remove = async (): Promise<void> => {
    const result = await run('countdowns.delete', { id: countdown.id, revision: countdown.revision });
    if (!result.ok) return;
    onClose();
    toast.show({
      message: `已删除倒数日“${countdown.title}”`,
      durationMs: UNDO_WINDOW_MS,
      action: { label: '撤销', run: () => void run('countdowns.restore', { id: countdown.id }) },
    });
  };

  if (editing) {
    return (
      <CountdownForm
        key={countdown.revision}
        initial={{ title: countdown.title, targetDate: countdown.targetDate }}
        submitLabel="保存"
        busy={busy}
        onSubmit={async (value) => {
          const result = await run('countdowns.update', { id: countdown.id, revision: countdown.revision, ...value });
          if (result.ok) setEditing(false);
          return false;
        }}
      />
    );
  }
  return (
    <li className="card countdown-card">
      <h3 className="card-title">{countdown.title}</h3>
      <p className="cd-big">{days > 1 ? <><b>{days}</b> 天</> : countdownText(days)}</p>
      <p className="meta">{shortDateText(countdown.targetDate)}</p>
      <div className="card-actions spaced">
        <button type="button" onClick={() => setEditing(true)}>
          修改
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
          删除
        </button>
      </div>
    </li>
  );
}
