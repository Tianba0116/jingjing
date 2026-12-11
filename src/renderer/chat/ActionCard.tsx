// 结果卡片：只按本地记录渲染，不使用模型文字。
// 按钮全部走 UI 命令入口（chat.action），不经过模型。

import { useState } from 'react';
import type { ActionCardDto, ChatActionRequest } from '../../shared/contracts/chat';
import type { CommandResult } from '../../shared/contracts/command';
import { countdownText, daysBetween, localDateKey, shortDateText } from '../../shared/contracts/countdowns';
import { formatFullDateTime, fromLocalInputValue, toLocalInputValue } from '../../shared/format-time';

const ACTION_ERROR: Record<string, string> = {
  PAST_TIME: '这个时间已经过去了，请选择以后的时间',
  EXPIRED: '这个确认已经过期了，可以重新说一遍',
  REVISION_CONFLICT: '提醒已在别处修改，请看最新的卡片',
  INVALID_STATE: '当前状态下不能这样操作',
  NOT_FOUND: '找不到这条记录',
};

async function runAction(request: ChatActionRequest): Promise<CommandResult> {
  const operationId = `card-${crypto.randomUUID()}`;
  try {
    return await window.chat.action(request, operationId);
  } catch {
    // 回复丢失：用同一个 operationId 重试一次，不会重复执行
    return window.chat.action(request, operationId);
  }
}

const TITLE: Record<string, string> = {
  'reminders.create': '提醒',
  'followUps.create': '约定跟进',
  'notes.create': '随手记',
  'preferences.setNickname': '称呼',
  'preferences.setStyle': '说话方式',
  'topics.create': '事项',
  'topics.recordProgress': '事项进展',
  'topics.setStatus': '事项',
  'topics.forget': '忘记事项',
  'memories.create': '记忆',
  'memories.update': '改正记忆',
  'memories.forget': '忘记',
  'reminders.reschedule': '提醒改期',
  'reminders.cancel': '取消提醒',
  'tasks.create': '待办',
  'tasks.setStatus': '待办',
  'tasks.delete': '删除待办',
  'notes.delete': '删除笔记',
  'favorite.delete': '删除收藏',
  'countdowns.create': '倒数日',
  'topics.setCheckin': '事项',
  'proactive.setLevel': '主动找你说话',
  'proactive.addQuietHours': '安静时段',
};

const STYLE_TEXT: Record<string, string> = { brief: '简短', lively: '活泼', gentle: '温柔' };
const TOPIC_STATUS: Record<string, string> = { active: '进行中', done: '已完成', archived: '已归档' };

export function ActionCard({ card }: { card: ActionCardDto }) {
  const [editing, setEditing] = useState(false);
  const [due, setDue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (request: ChatActionRequest): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const result = await runAction(request);
      if (!result.ok) setError(ACTION_ERROR[result.errorCode] ?? result.detail ?? '没有成功，请稍后再试');
      return result.ok;
    } catch {
      setError('没有成功，请稍后再试');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const title = TITLE[card.kind] ?? '操作';

  /** 可撤销的操作：卡片上的“撤销”走 UI 命令入口 */
  const undo = card.canUndo ? (
    <button type="button" disabled={busy} onClick={() => void act({ action: 'undo', operationId: card.operationId })}>
      撤销
    </button>
  ) : null;
  const undone = card.undone ? <span className="tag">已撤销</span> : null;

  // 查询结果：按查询当时的本地记录列出
  if (card.lookup) {
    const { items, total } = card.lookup;
    return (
      <div className="action-card done" role="status">
        <div className="card-title">查了一下 · {card.lookup.title}</div>
        {total === 0 ? (
          <p className="card-sub">没有找到</p>
        ) : (
          <ul className="card-list">
            {items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        )}
        {total > items.length && <p className="card-sub">还有 {total - items.length} 条</p>}
      </div>
    );
  }

  if (card.state === 'resolved') {
    return <div className="action-card compact">{title}：{card.approval ? '已换成新的确认' : '已补充信息，见下方'}</div>;
  }
  if (card.state === 'expired') {
    return <div className="action-card compact">{title}：{card.approval ? '没有确认，已作废' : '没有补全，已作废'}</div>;
  }
  if (card.state === 'cancelled' && !card.errorText) {
    return <div className="action-card compact">{title}：{card.approval ? '不用了，没有执行' : '已取消，没有创建'}</div>;
  }
  if (card.state === 'failed' || card.state === 'cancelled') {
    return (
      <div className="action-card failed" role="status">
        <div className="card-title">{title} · 没有完成</div>
        <p>{card.errorText}</p>
      </div>
    );
  }

  // 删除类操作：用户点确认才执行
  if (card.state === 'awaiting_input' && card.approval) {
    return (
      <div className="action-card pending" role="status">
        <div className="card-title">{title} · 需要你确认</div>
        <p>{card.question}</p>
        <div className="card-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void act({ action: 'confirmDraft', draftId: card.operationId })}>
            {card.suggestionLabel ?? '确认'}
          </button>
          <button type="button" disabled={busy} onClick={() => void act({ action: 'dismissDraft', draftId: card.operationId })}>
            不用了
          </button>
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.state === 'awaiting_input') {
    return (
      <div className="action-card pending" role="status">
        <div className="card-title">{title} · 等待补充信息</div>
        <p>{card.question}</p>
        <div className="card-actions">
          {card.suggestionLabel && (
            <button type="button" className="primary" disabled={busy} onClick={() => void act({ action: 'confirmDraft', draftId: card.operationId })}>
              {card.suggestionLabel}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void act({ action: 'dismissDraft', draftId: card.operationId })}>
            不用了
          </button>
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  // 已执行
  if (card.kind.startsWith('reminders.') || card.kind === 'followUps.create') {
    const r = card.reminder;
    if (!r) return <div className="action-card compact">{title}：记录已不存在</div>;
    const follow = r.kind === 'follow_up';
    const recurring = !!r.recurrence;
    const status =
      r.status === 'cancelled'
        ? r.cancelReason?.startsWith('target_')
          ? '已自动取消'
          : recurring
            ? '已停止重复'
            : '已取消'
        : r.status === 'materialized'
          ? follow
            ? '已来问过'
            : recurring
              ? '重复已结束'
              : '已提醒'
          : recurring
            ? '重复中'
            : r.revision > 1
              ? '已改期'
              : follow
                ? '已约好'
                : '已创建';
    return (
      <div className={`action-card done${r.status === 'cancelled' ? ' stale' : ''}`} role="status">
        <div className="card-title">
          {follow ? '约定跟进' : recurring ? '重复提醒' : '提醒'} · {status}
          {card.onceOnly && <span className="tag">仅一次</span>}
        </div>
        <p className="card-main">{follow ? `到时候来问：${r.content}` : r.content}</p>
        {recurring && <p className="card-sub">{r.recurrence?.text}</p>}
        <p className="card-time">
          {recurring && r.status === 'scheduled' ? '下一次 ' : ''}
          {formatFullDateTime(r.dueAt)}
        </p>
        {r.topic && <p className="card-sub">事项：{r.topic.title}</p>}
        {follow && r.stopPolicy === 'none' && <p className="card-sub">完成后也会来问（复盘）</p>}
        {undone && <p className="card-sub">{undone}</p>}
        {r.status === 'scheduled' && !editing && (
          <div className="card-actions">
            {undo}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setDue(toLocalInputValue(r.dueAt));
                setEditing(true);
              }}
            >
              {recurring ? '只改这一次' : '修改时间'}
            </button>
            {recurring && (
              <button type="button" disabled={busy} onClick={() => void act({ action: 'skipNext', id: r.id, revision: r.revision })}>
                跳过下一次
              </button>
            )}
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void act({ action: 'cancelReminder', id: r.id, revision: r.revision })}
            >
              {follow ? '取消跟进' : recurring ? '停止重复' : '取消提醒'}
            </button>
          </div>
        )}
        {editing && (
          <form
            className="card-edit"
            onSubmit={(event) => {
              event.preventDefault();
              const dueAt = fromLocalInputValue(due);
              if (dueAt === null) return;
              void act({ action: 'rescheduleReminder', id: r.id, revision: r.revision, dueAt }).then((ok) => {
                if (ok) setEditing(false);
              });
            }}
          >
            <input type="datetime-local" aria-label="新的提醒时间" value={due} required onChange={(event) => setDue(event.target.value)} />
            <button type="submit" className="primary" disabled={busy}>
              保存
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(false)}>
              取消
            </button>
          </form>
        )}
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind === 'notes.create' || card.kind === 'notes.delete') {
    const n = card.note;
    const deleting = card.kind === 'notes.delete';
    return (
      <div className={`action-card done${!n || (n.deleted && !deleting) ? ' stale' : ''}`} role="status">
        <div className="card-title">
          随手记 · {!n ? '记录已不存在' : deleting ? (n.deleted ? '已删到回收站' : '已恢复') : n.deleted ? '已删除' : '已记下'}
          {undone}
        </div>
        {n && <p className="card-main">{n.label}</p>}
        {deleting && n?.deleted && <p className="card-sub">30 天内可以在小窝的回收站恢复</p>}
        {n && (
          <div className="card-actions">
            {deleting && n.deleted && undo}
            {!n.deleted && (
              <button type="button" onClick={() => window.chat.openNest('notes')}>
                在小窝打开
              </button>
            )}
          </div>
        )}
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind.startsWith('tasks.')) {
    const t = card.task;
    if (!t) return <div className="action-card compact">{title}：记录已不存在</div>;
    const head =
      card.kind === 'tasks.delete'
        ? t.deleted
          ? '已删到回收站'
          : '已恢复'
        : t.deleted
          ? '已删除'
          : card.kind === 'tasks.create'
            ? '已添加'
            : t.status === 'done'
              ? '已完成'
              : '未完成';
    return (
      <div className={`action-card done${t.deleted && card.kind !== 'tasks.delete' ? ' stale' : ''}`} role="status">
        <div className="card-title">
          待办 · {head}
          {undone}
        </div>
        <p className="card-main">{t.title}</p>
        {card.kind === 'tasks.delete' && t.deleted && <p className="card-sub">关联的提醒已一起取消；30 天内可以在小窝的回收站恢复</p>}
        <div className="card-actions">
          {undo}
          {!t.deleted && (
            <button type="button" onClick={() => window.chat.openNest('tasks')}>
              在小窝查看
            </button>
          )}
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind === 'countdowns.create') {
    const c = card.countdown;
    if (!c) return <div className="action-card compact">{title}：记录已不存在</div>;
    return (
      <div className={`action-card done${c.deleted ? ' stale' : ''}`} role="status">
        <div className="card-title">
          倒数日 · {c.deleted ? '已删除' : '已添加'}
          {undone}
        </div>
        <p className="card-main">{c.title}</p>
        <p className="card-sub">
          {shortDateText(c.targetDate)}，{countdownText(daysBetween(localDateKey(Date.now()), c.targetDate))}
        </p>
        <div className="card-actions">
          {!c.deleted && undo}
          {!c.deleted && (
            <button type="button" onClick={() => window.chat.openNest('tasks')}>
              在小窝查看
            </button>
          )}
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind === 'favorite.delete') {
    const f = card.favorite;
    return (
      <div className="action-card done" role="status">
        <div className="card-title">收藏 · {!f ? '记录已不存在' : f.deleted ? '已删除' : '已恢复'}</div>
        {f && <p className="card-main">{f.label}</p>}
      </div>
    );
  }

  if (card.kind.startsWith('topics.')) {
    const t = card.topic;
    if (!t) return <div className="action-card compact">{title}：记录已删除</div>;
    const forgotten = t.forgottenAt !== null;
    const head =
      card.kind === 'topics.create'
        ? '已记住'
        : card.kind === 'topics.recordProgress'
          ? '已记下进展'
          : card.kind === 'topics.forget'
            ? '已忘记'
            : card.kind === 'topics.setCheckin'
              ? t.checkinAllowed
                ? '可以问问进展'
                : '不再主动问'
              : `已标为${TOPIC_STATUS[t.status] ?? ''}`;
    return (
      <div className={`action-card done${forgotten && card.kind !== 'topics.forget' ? ' stale' : ''}`} role="status">
        <div className="card-title">
          {title} · {head}
          {undone}
          {forgotten && card.kind !== 'topics.forget' && <span className="tag">已忘记</span>}
        </div>
        <p className="card-main">{t.title}</p>
        {t.progressNote && !forgotten && <p className="card-sub">最新进展：{t.progressNote}</p>}
        {card.kind === 'topics.forget' && !card.undone && <p className="card-sub">之后不会再提起；可以在小窝里恢复</p>}
        {card.kind === 'topics.setStatus' && !card.undone && t.status !== 'active' && (
          <p className="card-sub">未到期的跟进已自动取消</p>
        )}
        <div className="card-actions">
          {undo}
          <button type="button" onClick={() => window.chat.openNest('topics')}>
            在小窝查看
          </button>
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind.startsWith('memories.')) {
    const m = card.memory;
    if (!m) return <div className="action-card compact">{title}：记录已删除</div>;
    const forgotten = m.forgottenAt !== null;
    return (
      <div className={`action-card done${forgotten && card.kind === 'memories.create' ? ' stale' : ''}`} role="status">
        <div className="card-title">
          {card.kind === 'memories.forget' ? '已忘记' : card.kind === 'memories.update' ? '记忆 · 已改正' : '记忆 · 已记住'}
          {undone}
          {forgotten && card.kind === 'memories.create' && <span className="tag">已忘记</span>}
        </div>
        <p className="card-main">{m.content}</p>
        {m.eventDate && <p className="card-sub">{shortDateText(m.eventDate)}</p>}
        {m.expiresAt !== null && <p className="card-sub">有效到 {formatFullDateTime(m.expiresAt - 1)}</p>}
        <div className="card-actions">
          {undo}
          <button type="button" onClick={() => window.chat.openNest('settings')}>
            在小窝查看
          </button>
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  // 主动陪伴的频率、安静时段：显示改成了什么，可以撤销
  if (card.setting) {
    return (
      <div className="action-card done" role="status">
        <div className="card-title">
          {title} · 已设置
          {undone}
        </div>
        <p className="card-main">{card.setting.value}</p>
        {card.kind === 'proactive.addQuietHours' && !card.undone && <p className="card-sub">这段时间不主动找你说话，提醒照常</p>}
        <div className="card-actions">
          {undo}
          <button type="button" onClick={() => window.chat.openNest('settings')}>
            在小窝查看
          </button>
        </div>
        {error && <p className="card-error">{error}</p>}
      </div>
    );
  }

  if (card.kind === 'preferences.setStyle') {
    return (
      <div className="action-card done" role="status">
        <div className="card-title">说话方式 · 已设置</div>
        <p className="card-main">{card.style ? `之后说话${STYLE_TEXT[card.style] ?? ''}一些` : '恢复默认'}</p>
        <div className="card-actions">
          <button type="button" onClick={() => window.chat.openNest('settings')}>
            修改
          </button>
        </div>
      </div>
    );
  }

  if (card.kind === 'preferences.setNickname') {
    return (
      <div className="action-card done" role="status">
        <div className="card-title">称呼 · {card.nickname ? '已设置' : '已清除'}</div>
        {card.nickname && <p className="card-main">以后叫你“{card.nickname}”</p>}
        <div className="card-actions">
          <button type="button" onClick={() => window.chat.openNest('settings')}>
            修改
          </button>
        </div>
      </div>
    );
  }

  return <div className="action-card compact">{title}：已完成</div>;
}
