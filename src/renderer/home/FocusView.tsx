// 沙漏：开始、暂停、继续、提前结束、取消；结束后由你选择完成待办、记录进展或再来一轮。
// 番茄钟：专注和休息循环；每一轮是一条普通的专注记录，休息结束由你点“开始”。

import { useEffect, useState, type FormEvent } from 'react';
import {
  FOCUS_MAX_MINUTES,
  FOCUS_PRESETS_MINUTES,
  POMODORO_BREAK_MAX_MINUTES,
  POMODORO_LONG_EVERY_RANGE,
  type FocusDto,
  type PomodoroDto,
  type PomodoroSettings,
} from '../../shared/contracts/focus';
import { TASK_PROGRESS_MAX } from '../../shared/contracts/notebook';
import { formatTime, useQuery } from './api';
import { useAction } from './useAction';

function minutesText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 1 ? `${minutes} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

export function FocusView() {
  const { data, error } = useQuery('focus.state', {}, ['focus', 'tasks']);
  const { data: pomodoro } = useQuery('pomodoro.state', {}, ['focus', 'tasks']);
  const [mode, setMode] = useState<'single' | 'pomodoro'>('single');
  const cycle = pomodoro?.active ?? null;
  return (
    <section aria-labelledby="focus-title">
      <header className="view-header">
        <h1 id="focus-title">沙漏</h1>
        <p className="view-hint">按真实经过的时间计时：睡眠、锁屏、应用退出期间也在走；暂停时不计时。专注期间提醒只进信箱，不弹气泡。</p>
      </header>
      {error && <p className="load-error">{error}</p>}
      {data &&
        pomodoro &&
        (cycle ? (
          <PomodoroPanel cycle={cycle} session={data.active && data.active.cycleId === cycle.id ? data.active : null} />
        ) : data.active ? (
          <ActiveFocus session={data.active} />
        ) : (
          <>
            <div className="preset-row mode-switch" role="group" aria-label="专注方式">
              <button type="button" className={mode === 'single' ? 'primary' : ''} aria-pressed={mode === 'single'} onClick={() => setMode('single')}>
                单次专注
              </button>
              <button type="button" className={mode === 'pomodoro' ? 'primary' : ''} aria-pressed={mode === 'pomodoro'} onClick={() => setMode('pomodoro')}>
                番茄钟
              </button>
            </div>
            {mode === 'single' ? <StartFocus /> : <StartPomodoro initial={pomodoro.settings} />}
          </>
        ))}
      {data && data.recent.length > 0 && (
        <>
          <h2 className="section-title">最近的专注</h2>
          <ul className="card-list" role="list" aria-label="最近的专注">
            {data.recent.map((s, i) => (
              <FocusResult key={s.id} session={s} latest={i === 0} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function StartFocus() {
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks']);
  const [minutes, setMinutes] = useState(25);
  const [taskId, setTaskId] = useState('');
  const { busy, run } = useAction();
  const open = tasks?.filter((t) => t.status === 'open') ?? [];
  const start = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await run('focus.start', { plannedMinutes: minutes, taskId: taskId || null });
  };
  return (
    <form className="composer focus-start" onSubmit={start} aria-label="开始专注">
      <div className="preset-row" role="group" aria-label="专注时长">
        {FOCUS_PRESETS_MINUTES.map((m) => (
          <button key={m} type="button" className={minutes === m ? 'primary' : ''} aria-pressed={minutes === m} onClick={() => setMinutes(m)}>
            {m} 分钟
          </button>
        ))}
        <label className="inline-field">
          <span>自定义</span>
          <input
            type="number"
            min={1}
            max={FOCUS_MAX_MINUTES}
            value={minutes}
            aria-label="自定义分钟数"
            onChange={(event) => setMinutes(Math.max(1, Math.min(FOCUS_MAX_MINUTES, Number(event.target.value) || 1)))}
          />
          <span>分钟</span>
        </label>
      </div>
      <label className="field">
        <span>关联待办（可选；专注结束不会自动完成它）</span>
        <select value={taskId} onChange={(event) => setTaskId(event.target.value)}>
          <option value="">不关联</option>
          {open.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </label>
      <div className="card-actions">
        <button type="submit" className="primary" disabled={busy}>
          开始专注 {minutes} 分钟
        </button>
      </div>
    </form>
  );
}

function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  return (
    <label className="inline-field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        aria-label={label}
        onChange={(event) => onChange(Math.max(min, Math.min(max, Number(event.target.value) || min)))}
      />
    </label>
  );
}

/** 番茄钟的设置：开始前可以改，记住上次的 */
function StartPomodoro({ initial }: { initial: PomodoroSettings }) {
  const { data: tasks } = useQuery('notebook.tasks', {}, ['tasks']);
  const [settings, setSettings] = useState<PomodoroSettings>(initial);
  const [taskId, setTaskId] = useState('');
  const { busy, run } = useAction();
  const open = tasks?.filter((t) => t.status === 'open') ?? [];
  const set = (patch: Partial<PomodoroSettings>): void => setSettings((s) => ({ ...s, ...patch }));
  const start = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await run('pomodoro.start', { ...settings, taskId: taskId || null });
  };
  return (
    <form className="composer focus-start" onSubmit={start} aria-label="开始番茄钟">
      <p className="view-hint">
        专注 {settings.focusMinutes} 分钟、休息 {settings.shortMinutes} 分钟，每 {settings.longEvery} 轮一次 {settings.longMinutes} 分钟的长休息。
        一轮结束后自动开始休息；休息结束时提醒你，点“开始”才计时下一轮。
      </p>
      <div className="preset-row" role="group" aria-label="番茄钟时长">
        <NumberField label="专注（分钟）" value={settings.focusMinutes} min={1} max={FOCUS_MAX_MINUTES} onChange={(v) => set({ focusMinutes: v })} />
        <NumberField label="短休息（分钟）" value={settings.shortMinutes} min={1} max={POMODORO_BREAK_MAX_MINUTES} onChange={(v) => set({ shortMinutes: v })} />
        <NumberField label="长休息（分钟）" value={settings.longMinutes} min={1} max={POMODORO_BREAK_MAX_MINUTES} onChange={(v) => set({ longMinutes: v })} />
        <NumberField
          label="每几轮长休息"
          value={settings.longEvery}
          min={POMODORO_LONG_EVERY_RANGE[0]}
          max={POMODORO_LONG_EVERY_RANGE[1]}
          onChange={(v) => set({ longEvery: v })}
        />
      </div>
      <label className="field">
        <span>关联待办（可选；整个循环共用，结束时不会自动完成它）</span>
        <select value={taskId} onChange={(event) => setTaskId(event.target.value)}>
          <option value="">不关联</option>
          {open.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </label>
      <div className="card-actions">
        <button type="submit" className="primary" disabled={busy}>
          开始番茄钟
        </button>
      </div>
    </form>
  );
}

const PHASE_TEXT: Record<NonNullable<PomodoroDto['phase']>, string> = {
  focus: '专注中',
  short_break: '休息中',
  long_break: '长休息中',
  waiting: '等你开始下一轮',
};

/** 进行中的番茄钟：专注的一轮复用单次专注的计时卡片；休息时倒计时；等你回来时有“开始” */
function PomodoroPanel({ cycle, session }: { cycle: PomodoroDto; session: FocusDto | null }) {
  const [now, setNow] = useState(Date.now());
  const { busy, run } = useAction();
  const resting = cycle.phase === 'short_break' || cycle.phase === 'long_break';
  useEffect(() => {
    if (!resting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resting]);
  const phase = cycle.phase ? PHASE_TEXT[cycle.phase] : '';
  const stop = (): void => {
    const what = cycle.phase === 'focus' ? '结束番茄钟？正在进行的这一轮按“提前结束”计入。' : '结束番茄钟？';
    if (window.confirm(what)) void run('pomodoro.stop', { id: cycle.id });
  };
  const waitingHint =
    cycle.waitingReason === 'late'
      ? `第 ${cycle.round} 轮在电脑睡眠、锁屏或应用未运行期间到期了，没有自动开始休息。`
      : `第 ${cycle.round} 轮后的休息结束了。`;
  return (
    <div className="pomodoro" aria-label="番茄钟">
      <p className="meta pomodoro-head">
        <span className="badge">🍅 番茄钟</span>
        <span>
          第 {cycle.round} 轮 · {phase}
        </span>
        <span>
          {cycle.settings.focusMinutes} / {cycle.settings.shortMinutes} / {cycle.settings.longMinutes} 分钟，每 {cycle.settings.longEvery} 轮长休息
        </span>
        {cycle.task && <span>待办：{cycle.task.title}</span>}
      </p>
      {cycle.phase === 'focus' && session && <ActiveFocus session={session} inCycle />}
      {resting && cycle.breakDueAt !== null && (
        <div className="card focus-active" role="timer" aria-label={`休息剩余 ${minutesText(cycle.breakDueAt - now)}`}>
          <p className="focus-clock" aria-hidden="true">
            {minutesText(cycle.breakDueAt - now)}
          </p>
          <p className="meta">
            <span>{phase}</span>
            <span>休息不计入专注时长</span>
          </p>
          <div className="card-actions">
            <button type="button" disabled={busy} onClick={() => void run('pomodoro.next', { id: cycle.id, revision: cycle.revision })}>
              提前开始第 {cycle.round + 1} 轮
            </button>
          </div>
        </div>
      )}
      {cycle.phase === 'waiting' && (
        <div className="card focus-active">
          <p>{waitingHint}</p>
          <div className="card-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void run('pomodoro.next', { id: cycle.id, revision: cycle.revision })}>
              开始第 {cycle.round + 1} 轮
            </button>
          </div>
        </div>
      )}
      <div className="card-actions">
        <button type="button" className="danger" disabled={busy} onClick={stop}>
          结束番茄钟
        </button>
      </div>
    </div>
  );
}

function ActiveFocus({ session, inCycle = false }: { session: FocusDto; inCycle?: boolean }) {
  const [now, setNow] = useState(Date.now());
  const [remaining, setRemaining] = useState(Math.round((session.remainingMs ?? 0) / 60_000) || 1);
  const { busy, run } = useAction();
  useEffect(() => {
    if (session.status !== 'running') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [session.status]);
  useEffect(() => setRemaining(Math.max(1, Math.round((session.remainingMs ?? 0) / 60_000))), [session.remainingMs]);
  const left = session.status === 'running' ? (session.dueAt ?? now) - now : (session.remainingMs ?? 0);
  const clockJump = session.status === 'paused' && session.pauseReason === 'clock_jump';

  return (
    <div className="card focus-active" role="timer" aria-label={`专注剩余 ${minutesText(left)}`}>
      <p className="focus-clock" aria-hidden="true">
        {minutesText(left)}
      </p>
      <p className="meta">
        <span>{session.status === 'running' ? '专注中' : '已暂停'}</span>
        <span>计划 {duration(session.plannedMs)}</span>
        {session.task && <span>待办：{session.task.title}</span>}
        {session.awayMs > 0 && <span>期间锁屏或睡眠 {duration(session.awayMs)}</span>}
      </p>
      {clockJump && (
        <div className="warn" role="alert">
          <p>系统时间变化较大，专注已暂停。请确认剩余时间后继续：</p>
          <label className="inline-field">
            <span>剩余</span>
            <input type="number" min={1} max={FOCUS_MAX_MINUTES} value={remaining} onChange={(event) => setRemaining(Math.max(1, Number(event.target.value) || 1))} />
            <span>分钟</span>
          </label>
        </div>
      )}
      <div className="card-actions">
        {session.status === 'running' ? (
          <button type="button" disabled={busy} onClick={() => void run('focus.pause', { id: session.id })}>
            暂停
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void run('focus.resume', clockJump ? { id: session.id, remainingMinutes: remaining } : { id: session.id })}
          >
            继续
          </button>
        )}
        {!inCycle && (
          <>
            <button type="button" disabled={busy} onClick={() => void run('focus.finish', { id: session.id })}>
              提前结束
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => window.confirm('取消这次专注？取消的不计入专注记录。') && void run('focus.cancel', { id: session.id })}
            >
              取消
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** 单次结果：计入时长以计划时长为上限；锁屏和睡眠时长单独显示 */
export function FocusResult({ session, latest }: { session: FocusDto; latest: boolean }) {
  const [progress, setProgress] = useState('');
  const [mode, setMode] = useState<'view' | 'progress'>('view');
  const { busy, run } = useAction();
  const status =
    session.status === 'finished' ? '提前结束' : session.status === 'expired' ? '已到期' : '已完成';
  const label = session.roundNo !== null ? `番茄钟第 ${session.roundNo} 轮 ${duration(session.plannedMs)}` : `专注 ${duration(session.plannedMs)}`;
  const task = session.task && !session.task.deleted ? session.task : null;

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!task) return;
    const result = await run('tasks.recordProgress', { id: task.id, note: progress });
    if (result.ok) setMode('view');
  };

  return (
    <li className="card" aria-label={`${label}：${status}`}>
      <p className="card-title">
        {label} · {status}
      </p>
      <p className="meta">
        <span>{formatTime(session.endedAt ?? session.startedAt)}</span>
        {session.countedMs !== null && <span>计入 {duration(session.countedMs)}</span>}
        {session.awayMs > 0 && <span>期间锁屏或睡眠 {duration(session.awayMs)}（不计入）</span>}
        {task && <span>待办：{task.title}{task.status === 'done' ? '（已完成）' : ''}</span>}
      </p>
      {session.settledLate && <p className="meta">到期时电脑处于睡眠、锁屏或应用未运行，回来后才结算。</p>}
      {mode === 'progress' && task && (
        <form className="edit-form" onSubmit={save}>
          <textarea
            aria-label={`记录进展：${task.title}`}
            value={progress}
            rows={2}
            maxLength={TASK_PROGRESS_MAX}
            autoFocus
            onChange={(event) => setProgress(event.target.value)}
          />
          <div className="card-actions">
            <button type="submit" className="primary" disabled={busy || !progress.trim()}>
              保存进展
            </button>
            <button type="button" onClick={() => setMode('view')}>
              取消
            </button>
          </div>
        </form>
      )}
      {latest && mode === 'view' && (
        <div className="card-actions">
          {task && task.status === 'open' && (
            <>
              <button type="button" disabled={busy} onClick={() => void run('tasks.setStatus', { id: task.id, status: 'done' })}>
                完成待办
              </button>
              <button type="button" onClick={() => setMode('progress')}>
                记录进展
              </button>
            </>
          )}
          {session.cycleId === null && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run('focus.start', { plannedMinutes: Math.round(session.plannedMs / 60_000), taskId: task?.id ?? null })}
            >
              再来一轮
            </button>
          )}
        </div>
      )}
    </li>
  );
}
