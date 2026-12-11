import { opensSource } from '../../shared/contracts/proactive';
import type { InboxItemDto } from '../../shared/contracts/reminders';
import { formatTime } from '../../shared/format-time';
import { useQuery } from './api';
import { FocusResult } from './FocusView';
import { useAction } from './useAction';

export function InboxView() {
  const { data: items } = useQuery('inbox.list', {}, ['inbox', 'reminders', 'focus', 'tasks', 'topics']);
  const { busy, run } = useAction();
  const unread = items?.filter((i) => i.status === 'unread').length ?? 0;

  return (
    <section aria-labelledby="inbox-title">
      <header className="view-header with-action">
        <div>
          <h1 id="inbox-title">信箱</h1>
          <p className="view-hint">到期的提醒和约好的跟进都会留在这里；关闭气泡不会删除，也不会完成待办。</p>
        </div>
        {unread > 0 && (
          <button type="button" disabled={busy} onClick={() => void run('inbox.markAllRead', {})}>
            全部标为已读
          </button>
        )}
      </header>
      {items && items.length === 0 && <p className="empty">信箱是空的。</p>}
      <ul className="card-list" role="list" aria-label="信箱">
        {items?.map((item) => <InboxCard key={item.id} item={item} />)}
      </ul>
    </section>
  );
}

export function InboxCard({ item }: { item: InboxItemDto }) {
  const { busy, run } = useAction();
  const r = item.reminder;
  const unread = item.status === 'unread';

  // 喂给宠物的资料：读完了、读不了、等你回应；点开到阅读页
  if (item.category === 'reading') {
    const r = item.reading;
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '阅读'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">📚 阅读</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        {r?.summary && r.state === 'done' && <p>{r.summary.oneLine}</p>}
        <div className="card-actions spaced">
          {r && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                window.dispatchEvent(new CustomEvent('nest:navigate', { detail: 'reading' }));
                setTimeout(() => window.dispatchEvent(new CustomEvent('nest:focus-reading', { detail: r.id })), 50);
                if (unread) void run('inbox.markRead', { ids: [item.id] });
              }}
            >
              打开
            </button>
          )}
          {unread && (
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          )}
        </div>
      </li>
    );
  }

  // 她主动说的话：原因来自本地记录；分享打开那一条，其余的接到对话里
  if (item.category === 'paper') {
    const p = item.paper;
    const date = p ? p.announceDate.split('-').map(Number) : null;
    const open = (): void => {
      if (unread) void run('inbox.markRead', { ids: [item.id] });
      window.dispatchEvent(new CustomEvent('nest:navigate', { detail: 'papers' }));
    };
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：arXiv 新论文`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">📄 arXiv 新论文{date ? ` · ${date[1]} 月 ${date[2]} 日` : ''}</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        {p && p.top.length > 0 && (
          <ul className="inbox-papers" role="list">
            {p.top.map((pick) => (
              <li key={pick.arxivId}>
                <span>{pick.title}</span>
                <span className="meta">{pick.why}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="meta">{formatTime(item.createdAt)}</p>
        <div className="card-actions spaced">
          <button type="button" className="primary" onClick={open}>
            看全部
          </button>
          {unread && (
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          )}
        </div>
      </li>
    );
  }

  if (item.category === 'companion' && item.companion) {
    const c = item.companion;
    const feedback = (value: 'open' | 'less' | 'dismiss'): Promise<unknown> => run('proactive.feedback', { deliveryId: c.deliveryId, feedback: value });
    const open = (): void => {
      void feedback('open');
      if (!opensSource(c.target)) void window.nest.openFollowUp(item.id);
      else if (c.target.type === 'favorite') window.dispatchEvent(new CustomEvent('nest:navigate', { detail: 'favorites' }));
      else {
        const id = c.target.id;
        window.dispatchEvent(new CustomEvent('nest:navigate', { detail: 'reading' }));
        setTimeout(() => window.dispatchEvent(new CustomEvent('nest:focus-reading', { detail: id })), 50);
      }
    };
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '鲸鲸想跟你说'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">🐋 鲸鲸想跟你说</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        <p className="meta">
          为什么：{c.reason}（{formatTime(item.createdAt)}）
        </p>
        <div className="card-actions spaced">
          <button type="button" className="primary" onClick={open}>
            {c.openLabel}
          </button>
          {c.feedback !== 'less' && (
            <button type="button" disabled={busy} onClick={() => void feedback('less')}>
              这类少一点
            </button>
          )}
          {unread && (
            <button type="button" disabled={busy} onClick={() => void feedback('dismiss')}>
              知道了
            </button>
          )}
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => void run('proactive.mute', { target: c.target, muted: true, deliveryId: c.deliveryId })}
          >
            别再提这件事
          </button>
        </div>
      </li>
    );
  }

  // 每周回顾：生成时的快照，只进信箱；点一行打开对应页面
  if (item.category === 'weekly_review') {
    const review = item.review;
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '本周回顾'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">📒 每周回顾</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        <ul className="linked-list">
          {review?.lines.map((line) => (
            <li key={line.text}>
              <button type="button" className="link" onClick={() => window.dispatchEvent(new CustomEvent('nest:navigate', { detail: line.view }))}>
                {line.text}
              </button>
            </li>
          ))}
        </ul>
        {review?.summary.status === 'done' && <p className="review-summary">🪺 {review.summary.text}</p>}
        {review?.summary.status === 'pending' && <p className="meta">宠物正在想一句总结…</p>}
        {(review?.summary.status === 'skipped' || review?.summary.status === 'failed') && (
          <p className="meta">没有宠物的总结：{review.summary.reason}</p>
        )}
        {review && (
          <p className="meta">
            <span>
              {formatTime(review.from)} – {formatTime(review.to)}
            </span>
          </p>
        )}
        {unread && (
          <div className="card-actions spaced">
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  // 番茄钟休息结束：点“开始”才计时下一轮
  if (item.category === 'pomodoro_break') {
    const cycle = item.pomodoro;
    const waiting = !!cycle && cycle.status === 'active' && cycle.phase === 'waiting';
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '休息结束'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">🍅 番茄钟</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        {item.dueAt !== null && (
          <p className="meta">
            <span>{formatTime(item.dueAt)} 休息结束</span>
          </p>
        )}
        {unread && (
          <div className="card-actions spaced">
            {waiting && cycle && (
              <button type="button" className="primary" disabled={busy} onClick={() => void run('pomodoro.next', { id: cycle.id, revision: cycle.revision })}>
                开始第 {cycle.round + 1} 轮
              </button>
            )}
            {waiting && cycle && (
              <button type="button" disabled={busy} onClick={() => void run('pomodoro.stop', { id: cycle.id })}>
                结束番茄钟
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  // 专注结束：由你选择完成待办、记录进展或再来一轮；因时间调整暂停的提示
  // 每日简报：生成时的快照
  if (item.category === 'brief') {
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '每日简报'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">☀️ 每日简报</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        <ul className="linked-list">
          {item.brief?.map((line) => (
            <li key={line.text}>{line.text}</li>
          ))}
        </ul>
        {unread && (
          <div className="card-actions spaced">
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  if (item.category === 'focus' || item.category === 'focus_paused') {
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：${item.text ?? '专注'}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">⏳ 专注</span>
          <h3 className="card-title-inline">{item.text}</h3>
        </div>
        {item.category === 'focus' && item.focus && (
          <ul className="card-list" role="list">
            <FocusResult session={item.focus} latest={item.focus.status !== 'running' && item.focus.status !== 'paused'} />
          </ul>
        )}
        {unread && (
          <div className="card-actions spaced">
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  // 跟进因对象完成或删除而自动取消的说明
  if (item.category === 'auto_cancelled') {
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}：跟进已自动取消`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">💬 跟进已自动取消</span>
        </div>
        <p>{item.text}</p>
        {unread && (
          <div className="card-actions spaced">
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  // 跟进到期：按对象的最新状态发问
  if (item.category === 'follow_up') {
    const live = !item.stale && r?.status === 'materialized';
    return (
      <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}跟进：${r?.content ?? ''}`}>
        <div className="inbox-head">
          {unread && <span className="unread-dot" aria-hidden="true" />}
          <span className="badge">💬 约好的跟进</span>
          <h3 className="card-title-inline">{r?.content ?? '（已删除）'}</h3>
        </div>
        {live && <p>{item.text}</p>}
        <p className="meta">
          {item.dueAt !== null && <span>{formatTime(item.dueAt)} 到期</span>}
          {r?.topic && <span>事项：{r.topic.title}</span>}
          {!live && r && <span>{r.status === 'cancelled' ? '已取消' : '已改期'}</span>}
        </p>
        {unread && (
          <div className="card-actions spaced">
            {live && (
              <button type="button" className="primary" onClick={() => void window.nest.openFollowUp(item.id)}>
                去聊聊
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
              知道了
            </button>
          </div>
        )}
      </li>
    );
  }

  // 按提醒的当前状态说明：入箱后被推迟/改期/取消的卡片只显示状态
  let state: string | null = null;
  const recurring = !!r?.recurrence;
  if (!r) state = '提醒已不存在';
  else if (r.status === 'cancelled') state = recurring ? '已停止重复' : '已取消';
  else if (recurring) state = r.status === 'scheduled' ? `${r.recurrence?.text}，下一次 ${formatTime(r.dueAt)}` : '重复已结束';
  else if (item.stale && r.status === 'scheduled') state = `已推迟到 ${formatTime(r.dueAt)}`;
  else if (item.stale) state = '已改期';

  // 重复提醒的每一次各自处理：推进到下一次后，这一次的卡片仍可以推迟
  const actionable = unread && !item.stale && (r?.status === 'materialized' || (recurring && r?.status !== 'cancelled'));

  return (
    <li className={`card inbox-card${unread ? ' is-unread' : ''}`} aria-label={`${unread ? '未读' : '已读'}提醒：${r?.content ?? ''}`}>
      <div className="inbox-head">
        {unread && <span className="unread-dot" aria-hidden="true" />}
        <span className="badge">⏰ 提醒</span>
        <h3 className="card-title-inline">{r?.content ?? '（已删除）'}</h3>
      </div>
      <p className="meta">
        {item.dueAt !== null && <span>{formatTime(item.dueAt)} 到期</span>}
        {r?.task && <span>关联待办：{r.task.title}</span>}
        {state && <span>{state}</span>}
        {item.text && <span>{item.text}</span>}
        {!unread && item.readAt !== null && <span>已读</span>}
      </p>
      {actionable && r && (
        <div className="card-actions spaced">
          <button type="button" className="primary" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
            知道了
          </button>
          {[10, 60].map((minutes) => (
            <button key={minutes} type="button" disabled={busy} onClick={() => void run('reminders.snooze', { id: r.id, minutes, inboxId: item.id })}>
              {minutes === 60 ? '1 小时后' : `${minutes} 分钟后`}再提醒
            </button>
          ))}
        </div>
      )}
      {unread && !actionable && (
        <div className="card-actions spaced">
          <button type="button" disabled={busy} onClick={() => void run('inbox.markRead', { ids: [item.id] })}>
            标为已读
          </button>
        </div>
      )}
    </li>
  );
}
