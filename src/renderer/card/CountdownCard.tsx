// 倒数卡片：专注或番茄钟进行中时顶上是剩余时间；下面是倒数日。

import { countdownText, daysBetween, localDateKey, shortDateText, type CountdownDto } from '../../shared/contracts/countdowns';
import type { FocusDto, PomodoroDto } from '../../shared/contracts/focus';
import { clockText, countdownTag } from '../../shared/desk-tags';
import { Icon } from '../home/icons';
import { useCardQuery, useNow, useRun } from './data';
import { TagButton, type TagProps } from './Tag';

const SHOWN = 5;

export function CountdownCard() {
  const countdowns = useCardQuery<CountdownDto[]>('countdowns.list', ['countdowns']);
  const now = useNow(60_000);
  const today = localDateKey(now);
  const upcoming = countdowns?.filter((c) => c.targetDate >= today) ?? [];

  return (
    <>
      <FocusStrip />
      {countdowns && upcoming.length === 0 && (
        <div className="card-empty">
          <p>还没有倒数日。</p>
          <p className="muted">在小窝“安排”里点“新建倒数日”，或者跟她说“帮我倒数到 1 月 15 日考试”。</p>
          <button type="button" className="soft" onClick={() => window.card.openNest({ page: 'plan' })}>
            去添加
          </button>
        </div>
      )}
      <ul className="days" role="list">
        {upcoming.slice(0, SHOWN).map((c) => {
          const days = daysBetween(today, c.targetDate);
          return (
            <li key={c.id}>
              <button type="button" className="day" onClick={() => window.card.openNest({ detail: { kind: 'countdown', id: c.id } })}>
                <span className="day-text">
                  <span className="day-title">{c.title}</span>
                  <span className="day-date">{shortDateText(c.targetDate)}</span>
                </span>
                {days === 0 ? (
                  <span className="day-num is-today">就是今天</span>
                ) : (
                  <span className="day-num" aria-label={countdownText(days)}>
                    <b>{days}</b>天
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {upcoming.length > SHOWN && (
        <button type="button" className="more" onClick={() => window.card.openNest({ page: 'plan' })}>
          还有 {upcoming.length - SHOWN} 个，在小窝里看
        </button>
      )}
    </>
  );
}

/** 折起来时：专注进行中显示剩余时间，否则是最近的倒数日 */
export function CountdownTag(props: TagProps) {
  const countdowns = useCardQuery<CountdownDto[]>('countdowns.list', ['countdowns']);
  const { active, cycle, now } = useFocusState();
  const tag = countdowns ? countdownTag({ focus: active, pomodoro: cycle, countdowns, now }) : null;
  return <TagButton {...props} tag={tag} />;
}

function useFocusState(): { active: FocusDto | null; cycle: PomodoroDto | null; now: number } {
  const focus = useCardQuery<{ active: FocusDto | null }>('focus.state', ['focus', 'tasks']);
  const pomodoro = useCardQuery<{ active: PomodoroDto | null }>('pomodoro.state', ['focus', 'tasks']);
  const active = focus?.active ?? null;
  const cycle = pomodoro?.active ?? null;
  const ticking = active?.status === 'running' || (cycle?.breakDueAt ?? null) !== null;
  const now = useNow(ticking ? 1000 : 30_000);
  return { active, cycle, now };
}

/** 专注中、暂停、番茄钟休息：剩余时间和几个按钮；都没有时不显示 */
function FocusStrip() {
  const { active, cycle, now } = useFocusState();
  const { busy, run } = useRun();
  if (!active && !cycle) return null;

  let label: string;
  let left: number | null = null;
  if (active) {
    left = active.status === 'running' ? Math.max(0, (active.dueAt ?? now) - now) : (active.remainingMs ?? 0);
    label = active.status === 'running' ? (cycle ? `番茄钟第 ${cycle.round} 轮` : '专注中') : '已暂停';
  } else if (cycle?.breakDueAt) {
    left = Math.max(0, cycle.breakDueAt - now);
    label = cycle.phase === 'long_break' ? '长休息' : '休息一下';
  } else {
    label = '番茄钟等你开始下一轮';
  }
  const task = active?.task ?? cycle?.task ?? null;

  return (
    <section className={`focus${active?.status === 'running' ? ' is-running' : ''}`} aria-label="专注">
      <div className="focus-main">
        <span className="focus-label">{label}</span>
        {left !== null && <span className="focus-clock">{clockText(left)}</span>}
        {task && <span className="focus-task">{task.title}</span>}
      </div>
      <div className="focus-actions">
        {active?.status === 'running' && (
          <button type="button" className="round" title="暂停" aria-label="暂停" disabled={busy} onClick={() => void run('focus.pause', { id: active.id })}>
            <Icon name="pause" />
          </button>
        )}
        {active && active.status !== 'running' && (
          <button type="button" className="round" title="继续" aria-label="继续" disabled={busy} onClick={() => void run('focus.resume', { id: active.id })}>
            <Icon name="play" />
          </button>
        )}
        {active && (
          <button type="button" className="round" title="结束这次专注" aria-label="结束这次专注" disabled={busy} onClick={() => void run('focus.finish', { id: active.id })}>
            <Icon name="stop" />
          </button>
        )}
        {!active && cycle && (
          <button type="button" className="soft" onClick={() => window.card.openNest({ page: 'focus' })}>
            去沙漏
          </button>
        )}
      </div>
    </section>
  );
}
