import { useEffect, useState, type FormEvent } from 'react';
import { HEALTH_NAMES, type HealthDto } from '../../shared/contracts/health';
import type { StartupState } from '../../shared/contracts/nest-ipc';
import { describeRule, nextOccurrence, validateRule, type RecurrenceKind, type RecurrenceRule } from '../../shared/contracts/recurrence';
import { REMINDER_CONTENT_MAX, type ReminderDto } from '../../shared/contracts/reminders';
import { formatFullDateTime, formatTime, fromLocalInputValue, toLocalInputValue } from '../../shared/format-time';
import { useQuery } from './api';
import { useAction } from './useAction';

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const WEEK = ['一', '二', '三', '四', '五', '六', '日'];
const pad = (n: number): string => String(n).padStart(2, '0');

/** 默认时间：一小时后的整点或半点 */
function defaultDue(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return toLocalInputValue(d.getTime());
}

type RepeatChoice = 'none' | RecurrenceKind;

interface RuleDraft {
  kind: RepeatChoice;
  time: string;
  days: number[];
  monthDay: number;
  everyHours: number;
  windowStart: string;
  windowEnd: string;
  weekdaysOnly: boolean;
}

const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

function draftFromRule(rule: RecurrenceRule | null): RuleDraft {
  return {
    kind: rule?.kind ?? 'none',
    time: rule ? `${pad(rule.hour)}:${pad(rule.minute)}` : '09:00',
    days: rule?.days ?? [1, 3, 5],
    monthDay: rule?.monthDay ?? 1,
    everyHours: rule?.everyMinutes ? rule.everyMinutes / 60 : 2,
    windowStart: rule?.windowStart !== undefined ? `${pad(Math.floor(rule.windowStart / 60))}:${pad(rule.windowStart % 60)}` : '09:00',
    windowEnd: rule?.windowEnd !== undefined ? `${pad(Math.floor(rule.windowEnd / 60))}:${pad(rule.windowEnd % 60)}` : '21:00',
    weekdaysOnly: rule?.weekdaysOnly ?? false,
  };
}

function ruleFromDraft(d: RuleDraft): RecurrenceRule | null {
  if (d.kind === 'none') return null;
  const t = minutesOf(d.time);
  const rule: RecurrenceRule = { kind: d.kind, hour: Math.floor(t / 60), minute: t % 60 };
  if (d.kind === 'weekly') rule.days = [...d.days].sort((a, b) => a - b);
  if (d.kind === 'monthly') rule.monthDay = d.monthDay;
  if (d.kind === 'interval') {
    rule.hour = 0;
    rule.minute = 0;
    rule.everyMinutes = Math.round(d.everyHours * 60);
    rule.windowStart = minutesOf(d.windowStart);
    rule.windowEnd = minutesOf(d.windowEnd);
    rule.weekdaysOnly = d.weekdaysOnly;
  }
  return rule;
}

/** 重复规则的表单 */
function RuleFields({ draft, onChange, allowNone }: { draft: RuleDraft; onChange: (d: RuleDraft) => void; allowNone: boolean }) {
  const set = (patch: Partial<RuleDraft>): void => onChange({ ...draft, ...patch });
  return (
    <div className="rule-fields">
      <label className="field">
        <span>重复</span>
        <select value={draft.kind} onChange={(event) => set({ kind: event.target.value as RepeatChoice })}>
          {allowNone && <option value="none">不重复（只提醒一次）</option>}
          <option value="daily">每天</option>
          <option value="weekdays">每个工作日</option>
          <option value="weekly">每周的某几天</option>
          <option value="monthly">每月的某一天</option>
          <option value="interval">在一段时间内每隔几小时</option>
        </select>
      </label>
      {draft.kind !== 'none' && draft.kind !== 'interval' && (
        <label className="field">
          <span>时间</span>
          <input type="time" value={draft.time} required onChange={(event) => set({ time: event.target.value })} />
        </label>
      )}
      {draft.kind === 'weekly' && (
        <fieldset className="day-picker">
          <legend>星期</legend>
          {WEEK.map((label, i) => (
            <label key={label} className="inline-check">
              <input
                type="checkbox"
                checked={draft.days.includes(i + 1)}
                onChange={(event) =>
                  set({ days: event.target.checked ? [...draft.days, i + 1] : draft.days.filter((d) => d !== i + 1) })
                }
              />
              <span>周{label}</span>
            </label>
          ))}
        </fieldset>
      )}
      {draft.kind === 'monthly' && (
        <label className="field">
          <span>每月几号（没有这一天的月份在月末提醒）</span>
          <input
            type="number"
            min={1}
            max={31}
            value={draft.monthDay}
            onChange={(event) => set({ monthDay: Math.max(1, Math.min(31, Number(event.target.value) || 1)) })}
          />
        </label>
      )}
      {draft.kind === 'interval' && (
        <>
          <label className="field">
            <span>每隔几小时</span>
            <select value={draft.everyHours} onChange={(event) => set({ everyHours: Number(event.target.value) })}>
              {[0.5, 1, 1.5, 2, 3, 4].map((h) => (
                <option key={h} value={h}>
                  {h === 0.5 ? '半小时' : `${h} 小时`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>从</span>
            <input type="time" value={draft.windowStart} onChange={(event) => set({ windowStart: event.target.value })} />
          </label>
          <label className="field">
            <span>到</span>
            <input type="time" value={draft.windowEnd} onChange={(event) => set({ windowEnd: event.target.value })} />
          </label>
          <label className="inline-check">
            <input type="checkbox" checked={draft.weekdaysOnly} onChange={(event) => set({ weekdaysOnly: event.target.checked })} />
            <span>只在工作日</span>
          </label>
        </>
      )}
    </div>
  );
}

export function RemindersView() {
  const { data } = useQuery('reminders.list', {}, ['reminders', 'tasks']);
  const [created, setCreated] = useState<ReminderDto | null>(null);
  const upcoming = data?.upcoming.filter((r) => !r.category?.startsWith('health:')) ?? [];
  const history = data?.history.filter((r) => !r.category?.startsWith('health:')) ?? [];

  // 成功卡片显示提醒的当前状态（之后若被改期/取消，同步显示）
  const current = created ? (data?.upcoming.find((r) => r.id === created.id) ?? data?.history.find((r) => r.id === created.id) ?? created) : null;

  return (
    <section aria-labelledby="reminders-title">
      <header className="view-header">
        <h1 id="reminders-title">提醒</h1>
        <p className="view-hint">一次性或重复的提醒。到时间会进入信箱，并在宠物旁弹出（安静模式下只进信箱）。</p>
      </header>
      <ReminderComposer onCreated={setCreated} />
      {current && <SuccessCard reminder={current} onClose={() => setCreated(null)} />}
      <h2 className="section-title">即将到来</h2>
      {data && upcoming.length === 0 && <p className="empty">没有待到期的提醒。</p>}
      <ul className="card-list" role="list" aria-label="即将到来的提醒">
        {upcoming.map((r) => (
          <ReminderCard key={r.id} reminder={r} />
        ))}
      </ul>
      <HealthSection />
      {history.length > 0 && (
        <details className="done-section">
          <summary>最近 30 天已到期或已取消（{history.length}）</summary>
          <ul className="card-list" role="list" aria-label="已到期或已取消的提醒">
            {history.map((r) => (
              <ReminderCard key={r.id} reminder={r} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function ReminderComposer({ onCreated }: { onCreated: (r: ReminderDto) => void }) {
  const [content, setContent] = useState('');
  const [due, setDue] = useState(defaultDue);
  const [taskId, setTaskId] = useState('');
  const [rule, setRule] = useState<RuleDraft>(draftFromRule(null));
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks']);
  const { busy, run } = useAction();

  const recurrence = ruleFromDraft(rule);
  const problem = recurrence ? validateRule(recurrence) : null;
  const dueAt = recurrence ? (problem ? null : nextOccurrence(recurrence, Date.now(), TIME_ZONE)) : fromLocalInputValue(due);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!content.trim() || dueAt === null || busy) return;
    const result = await run<ReminderDto>('reminders.create', {
      content,
      dueAt,
      timeZone: TIME_ZONE,
      taskId: taskId || null,
      recurrence,
    });
    if (result.ok) {
      onCreated(result.result);
      setContent('');
      setTaskId('');
      setDue(defaultDue());
      setRule(draftFromRule(null));
    }
  };

  return (
    <form className="composer" onSubmit={submit} aria-label="新建提醒">
      <input
        aria-label="提醒内容"
        placeholder="提醒我做什么，例如“改简历”"
        value={content}
        maxLength={REMINDER_CONTENT_MAX}
        onChange={(event) => setContent(event.target.value)}
      />
      <div className="composer-row">
        <RuleFields draft={rule} onChange={setRule} allowNone />
        {rule.kind === 'none' && (
          <label className="field">
            <span>时间</span>
            <input type="datetime-local" value={due} required onChange={(event) => setDue(event.target.value)} />
          </label>
        )}
        <label className="field">
          <span>关联待办（可选）</span>
          <select value={taskId} onChange={(event) => setTaskId(event.target.value)}>
            <option value="">不关联</option>
            {tasks
              ?.filter((t) => t.status === 'open')
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
          </select>
        </label>
        <button type="submit" className="primary" disabled={!content.trim() || dueAt === null || busy}>
          设置提醒
        </button>
      </div>
      {problem && <p className="warn">{problem}</p>}
      {dueAt !== null && (
        <p className="meta">
          {recurrence ? `${describeRule(recurrence)}，第一次在 ${formatFullDateTime(dueAt)}` : `将在 ${formatFullDateTime(dueAt)} 提醒（只提醒一次）`}
        </p>
      )}
    </form>
  );
}

/** 结果卡片：完整本地日期、星期、时刻，并可立即修改；运行条件提示 */
function SuccessCard({ reminder, onClose }: { reminder: ReminderDto; onClose: () => void }) {
  const [startup, setStartup] = useState<StartupState | null>(null);
  useEffect(() => {
    void window.nest.system({ action: 'getStartup' }).then(setStartup);
  }, []);

  const statusText =
    reminder.status === 'scheduled'
      ? reminder.recurrence
        ? '已设置重复提醒'
        : '已设置提醒'
      : reminder.status === 'cancelled'
        ? '这条提醒已取消'
        : '这条提醒已到期';

  return (
    <div className="card result-card" role="status">
      <div className="result-head">
        <strong>✅ {statusText}</strong>
        <button type="button" className="icon-button" aria-label="关闭结果卡片" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="result-main">{reminder.content}</p>
      <p className="result-time">
        {reminder.recurrence ? `${reminder.recurrence.text} · 下一次 ${formatFullDateTime(reminder.dueAt)}` : `${formatFullDateTime(reminder.dueAt)} · 仅一次`}
      </p>
      {reminder.task && <p className="meta">关联待办：{reminder.task.title}</p>}
      {startup && !startup.openAtLogin && <p className="meta">应用运行时会准时提醒；退出后不会弹出，下次启动可在信箱查看。</p>}
      {startup && startup.supported && !startup.openAtLogin && !startup.promptDismissed && (
        <div className="startup-prompt">
          <span>提醒需要应用在后台运行。要开机自动启动吗？</span>
          <div className="card-actions">
            <button type="button" className="primary" onClick={() => void window.nest.system({ action: 'setOpenAtLogin', value: true }).then(setStartup)}>
              开启开机启动
            </button>
            <button type="button" onClick={() => void window.nest.system({ action: 'dismissStartupPrompt' }).then(setStartup)}>
              不再提示
            </button>
          </div>
        </div>
      )}
      {reminder.status === 'scheduled' && <ReminderActions reminder={reminder} />}
    </div>
  );
}

export function ReminderCard({ reminder }: { reminder: ReminderDto }) {
  const status =
    reminder.status === 'cancelled'
      ? reminder.cancelReason === 'target_deleted'
        ? '已取消（关联的事项或待办已删除）'
        : reminder.cancelReason?.startsWith('target_')
          ? '已自动取消（关联的事项或待办已结束）'
          : reminder.recurrence
            ? '已停止重复'
            : '已取消'
      : reminder.status === 'materialized'
        ? reminder.recurrence
          ? '重复已结束'
          : '已到期'
        : null;
  return (
    <li className={`card${reminder.status === 'scheduled' ? '' : ' is-past'}`} aria-label={`提醒：${reminder.content}`}>
      <div className="reminder-row">
        <div>
          <h3 className="card-title">
            {reminder.kind === 'follow_up' && <span className="badge">💬 跟进</span>}
            {reminder.recurrence && <span className="badge">🔁 重复</span>} {reminder.content}
          </h3>
          <p className="meta">
            {reminder.recurrence && <span>{reminder.recurrence.text}</span>}
            <span>
              {reminder.recurrence && reminder.status === 'scheduled' ? '下一次 ' : ''}
              {formatTime(reminder.dueAt)}
            </span>
            {reminder.task && <span>关联待办：{reminder.task.title}</span>}
            {reminder.topic && <span>事项：{reminder.topic.title}</span>}
            {reminder.kind === 'follow_up' && reminder.stopPolicy === 'none' && <span>完成后复盘</span>}
            {status && <span>{status}</span>}
          </p>
        </div>
      </div>
      {/* 已取消/已到期的历史卡片只显示状态，没有操作按钮 */}
      {reminder.status === 'scheduled' && <ReminderActions reminder={reminder} />}
    </li>
  );
}

function ReminderActions({ reminder }: { reminder: ReminderDto }) {
  const [mode, setMode] = useState<'view' | 'time' | 'rule'>('view');
  const [due, setDue] = useState(toLocalInputValue(reminder.dueAt));
  const [rule, setRule] = useState<RuleDraft>(draftFromRule(reminder.recurrence?.rule ?? null));
  const { busy, run } = useAction();
  const recurring = !!reminder.recurrence;

  const saveTime = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const dueAt = fromLocalInputValue(due);
    if (dueAt === null) return;
    const result = await run('reminders.reschedule', { id: reminder.id, revision: reminder.revision, dueAt });
    if (result.ok) setMode('view');
  };

  const saveRule = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const recurrence = ruleFromDraft(rule);
    if (!recurrence || validateRule(recurrence)) return;
    const result = await run('reminders.updateRecurrence', { id: reminder.id, revision: reminder.revision, recurrence });
    if (result.ok) setMode('view');
  };

  if (mode === 'time') {
    return (
      <form className="edit-form inline-form" onSubmit={saveTime} aria-label={`改期：${reminder.content}`}>
        <input type="datetime-local" aria-label={recurring ? '这一次的新时间' : '新的时间'} value={due} autoFocus onChange={(event) => setDue(event.target.value)} />
        {recurring && <p className="meta">只改这一次，之后仍按“{reminder.recurrence?.text}”提醒。</p>}
        <div className="card-actions">
          <button type="submit" className="primary" disabled={busy}>
            保存
          </button>
          <button type="button" onClick={() => setMode('view')}>
            取消
          </button>
        </div>
      </form>
    );
  }
  if (mode === 'rule') {
    const draftRule = ruleFromDraft(rule);
    const problem = draftRule ? validateRule(draftRule) : '请选择重复方式';
    return (
      <form className="edit-form" onSubmit={saveRule} aria-label={`修改重复规则：${reminder.content}`}>
        <RuleFields draft={rule} onChange={setRule} allowNone={false} />
        {problem ? <p className="warn">{problem}</p> : draftRule && <p className="meta">改为 {describeRule(draftRule)}</p>}
        <div className="card-actions">
          <button type="submit" className="primary" disabled={busy || !!problem}>
            保存规则
          </button>
          <button type="button" onClick={() => setMode('view')}>
            取消
          </button>
        </div>
      </form>
    );
  }
  return (
    <div className="card-actions spaced">
      <button
        type="button"
        onClick={() => {
          setDue(toLocalInputValue(reminder.dueAt));
          setMode('time');
        }}
        aria-label={`${recurring ? '只改这一次' : '改期'}：${reminder.content}`}
      >
        {recurring ? '只改这一次' : '改时间'}
      </button>
      {recurring && (
        <>
          <button type="button" disabled={busy} onClick={() => void run('reminders.skipNext', { id: reminder.id, revision: reminder.revision })}>
            跳过下一次
          </button>
          <button
            type="button"
            onClick={() => {
              setRule(draftFromRule(reminder.recurrence?.rule ?? null));
              setMode('rule');
            }}
          >
            修改规则
          </button>
        </>
      )}
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={() => {
          const what = recurring ? `停止重复提醒“${reminder.content}”？之后不会再提醒。` : `取消提醒“${reminder.content}”？`;
          if (window.confirm(what)) void run('reminders.cancel', { id: reminder.id, revision: reminder.revision });
        }}
        aria-label={`${recurring ? '停止重复' : '取消提醒'}：${reminder.content}`}
      >
        {recurring ? '停止重复' : '取消提醒'}
      </button>
    </div>
  );
}

/** 健康提醒：默认全部关闭；离开期间不补发，专注和安静时跳过 */
export function HealthSection() {
  const { data } = useQuery('health.list', {}, ['reminders']);
  return (
    <div className="composer settings-form" aria-label="健康提醒">
      <h2 className="section-title">健康提醒</h2>
      <p className="view-hint">
        只在设定的时段里提醒。锁屏、睡眠、没开应用的时候不会累积，回来后也不补发；专注、安静模式和全屏时直接跳过这一次。
      </p>
      <ul className="health-list" role="list" aria-label="健康提醒">
        {data?.map((h) => (
          <HealthCard key={h.kind} health={h} />
        ))}
      </ul>
    </div>
  );
}

function HealthCard({ health }: { health: HealthDto }) {
  const savedStart = `${pad(Math.floor(health.windowStart / 60))}:${pad(health.windowStart % 60)}`;
  const savedEnd = `${pad(Math.floor(health.windowEnd / 60))}:${pad(health.windowEnd % 60)}`;
  const [every, setEvery] = useState(health.everyMinutes);
  const [start, setStart] = useState(savedStart);
  const [end, setEnd] = useState(savedEnd);
  const [weekdaysOnly, setWeekdaysOnly] = useState(health.weekdaysOnly);
  const { busy, run } = useAction();
  const changed = every !== health.everyMinutes || start !== savedStart || end !== savedEnd || weekdaysOnly !== health.weekdaysOnly;
  const save = (enabled: boolean): void => {
    void run('health.set', {
      kind: health.kind,
      enabled,
      everyMinutes: every,
      windowStart: minutesOf(start),
      windowEnd: minutesOf(end),
      weekdaysOnly,
      timeZone: TIME_ZONE,
    });
  };
  const name = HEALTH_NAMES[health.kind];
  return (
    <li className={`health-item${health.enabled ? ' is-on' : ''}`} aria-label={`健康提醒：${name}`}>
      <div className="health-head">
        <label className="inline-check">
          <input type="checkbox" checked={health.enabled} disabled={busy} onChange={(event) => save(event.target.checked)} />
          <span className="health-name">{name}</span>
        </label>
        <span className="meta">
          {health.enabled ? (health.nextAt !== null ? `${health.ruleText}，下一次 ${formatTime(health.nextAt)}` : health.ruleText) : '关着'}
        </span>
      </div>
      <div className="health-fields">
        <label className="field">
          <span>每隔</span>
          <select value={every} onChange={(event) => setEvery(Number(event.target.value))}>
            {[30, 45, 60, 90, 120].map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} 分钟` : `${m / 60} 小时`}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>从</span>
          <input type="time" value={start} onChange={(event) => setStart(event.target.value)} />
        </label>
        <label className="field">
          <span>到</span>
          <input type="time" value={end} onChange={(event) => setEnd(event.target.value)} />
        </label>
        <label className="inline-check">
          <input type="checkbox" checked={weekdaysOnly} onChange={(event) => setWeekdaysOnly(event.target.checked)} />
          <span>只在工作日</span>
        </label>
        {changed && (
          <button type="button" className="primary" disabled={busy} onClick={() => save(true)}>
            {health.enabled ? '保存改动' : '保存并打开'}
          </button>
        )}
      </div>
    </li>
  );
}
