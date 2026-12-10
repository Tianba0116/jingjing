import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CommandResult } from '../../shared/contracts/command';
import type { BubbleItem } from '../../shared/contracts/reminders';
import { formatTime } from '../../shared/format-time';

type BubbleCommand = 'inbox.markRead' | 'reminders.snooze' | 'tasks.setStatus' | 'focus.start' | 'pomodoro.next' | 'pomodoro.stop';

async function run(name: BubbleCommand, input: unknown): Promise<CommandResult> {
  const operationId = `bubble-${crypto.randomUUID()}`;
  try {
    return await window.bubble.command(name, input, operationId);
  } catch {
    // 回复丢失：同一 ID 重试，主进程返回已提交的结果
    return window.bubble.command(name, input, operationId);
  }
}

export function Bubble() {
  const [items, setItems] = useState<BubbleItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => window.bubble.onItems((next) => {
    setItems(next);
    setError(null);
  }), []);

  // 实际渲染后再回传确认（发送成功不等于用户看见）
  useEffect(() => {
    if (items.length > 0) window.bubble.shown(items.map((i) => i.inboxId));
  }, [items]);

  useLayoutEffect(() => {
    if (ref.current) window.bubble.resize(ref.current.getBoundingClientRect().height + 16);
  }, [items, error]);

  const act = async (name: BubbleCommand, input: unknown): Promise<void> => {
    setBusy(true);
    try {
      const result = await run(name, input);
      if (!result.ok) setError(result.errorCode === 'INVALID_STATE' ? '提醒已被取消' : '操作没有成功，请在信箱里处理');
    } catch {
      setError('操作没有成功，请在信箱里处理');
    } finally {
      setBusy(false);
    }
  };

  if (items.length === 0) return null;
  const single = items.length === 1 ? items[0] : undefined;

  // 每日简报：一行一项，点它打开小窝对应的页面
  if (single?.kind === 'brief') {
    return (
      <div className="bubble" ref={ref} role="dialog" aria-labelledby="bubble-title">
        <div className="bubble-head">
          <span id="bubble-title">☀️ {single.content}</span>
          <button type="button" className="icon" aria-label="收起（不影响信箱）" title="收起（不影响信箱）" onClick={() => window.bubble.close()}>
            ×
          </button>
        </div>
        <ul className="bubble-list">
          {single.lines?.map((line) => (
            <li key={line.text}>
              <button type="button" className="line-link" onClick={() => window.bubble.openNest(line.view)}>
                {line.text}
              </button>
            </li>
          ))}
        </ul>
        {error && <p className="error">{error}</p>}
        <div className="bubble-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void act('inbox.markRead', { ids: [single.inboxId] })}>
            知道了
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="bubble" ref={ref} role="alertdialog" aria-labelledby="bubble-title">
      <div className="bubble-head">
        <span id="bubble-title">
          {single?.kind === 'follow_up'
            ? '💬 约好的跟进'
            : single?.kind === 'pomodoro'
              ? '🍅 休息结束'
              : single?.kind === 'focus'
                ? single.pomodoro
                  ? '🍅 番茄钟'
                  : '⏳ 专注结束'
              : `⏰ ${single ? '到点啦' : `有 ${items.length} 个提醒到期`}`}
        </span>
        <button type="button" className="icon" aria-label="收起（不影响信箱）" title="收起（不影响信箱）" onClick={() => window.bubble.close()}>
          ×
        </button>
      </div>
      <ul className="bubble-list">
        {items.map((item) => (
          <li key={item.inboxId}>
            <span className="content">{item.content}</span>
            <span className="time">{formatTime(item.dueAt)}</span>
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
      <div className="bubble-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void act('inbox.markRead', { ids: items.map((i) => i.inboxId) })}
        >
          知道了
        </button>
        {single?.kind === 'follow_up' && (
          <button type="button" className="primary" onClick={() => window.bubble.openFollowUp(single.inboxId)}>
            去聊聊
          </button>
        )}
        {single?.kind === 'focus' && single.task && single.task.status === 'open' && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act('tasks.setStatus', { id: single.task?.id, status: 'done' }).then(() =>
                act('inbox.markRead', { ids: [single.inboxId] }),
              )
            }
          >
            完成“{single.task.title}”
          </button>
        )}
        {single?.kind === 'focus' && !single.pomodoro && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act('focus.start', { plannedMinutes: single.plannedMinutes ?? 25, taskId: single.task?.id ?? null }).then(() =>
                act('inbox.markRead', { ids: [single.inboxId] }),
              )
            }
          >
            再来一轮
          </button>
        )}
        {single?.pomodoro?.waiting && (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('pomodoro.next', { id: single.pomodoro?.cycleId, revision: single.pomodoro?.revision }).then(() =>
                act('inbox.markRead', { ids: [single.inboxId] }),
              )
            }
          >
            开始第 {single.pomodoro.round + 1} 轮
          </button>
        )}
        {single?.pomodoro?.active && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act('pomodoro.stop', { id: single.pomodoro?.cycleId }).then(() => act('inbox.markRead', { ids: [single.inboxId] }))
            }
          >
            结束番茄钟
          </button>
        )}
        {single && single.kind !== 'focus' && single.kind !== 'pomodoro' && (
          <button type="button" disabled={busy} onClick={() => void act('reminders.snooze', { id: single.reminderId, minutes: 10, inboxId: single.inboxId })}>
            {single.kind === 'follow_up' ? '10 分钟后再问' : '10 分钟后再提醒'}
          </button>
        )}
        <button type="button" className="link" onClick={() => window.bubble.openInbox()}>
          打开信箱
        </button>
      </div>
    </div>
  );
}
