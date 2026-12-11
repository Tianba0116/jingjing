import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BUBBLE_COMMANDS } from '../../shared/contracts/bubble-ipc';
import type { CommandResult } from '../../shared/contracts/command';
import type { ConsentAnswer, ProactiveFeedback } from '../../shared/contracts/proactive';
import type { BubbleItem } from '../../shared/contracts/reminders';
import { formatTime } from '../../shared/format-time';

type BubbleCommand = (typeof BUBBLE_COMMANDS)[number];

const CONSENT_REPLY: Record<ConsentAnswer, string> = { yes: '好呀，那我偶尔来找你～', less: '好，以后一天最多找你一次。', no: '' };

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
  const [why, setWhy] = useState(false);
  const [consentReply, setConsentReply] = useState<string | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => window.bubble.onItems((next) => {
    setItems(next);
    setError(null);
    setWhy(false);
    setConsentReply(null);
    setSaved([]);
  }), []);

  // 实际渲染后再回传确认（发送成功不等于用户看见）
  useEffect(() => {
    if (items.length > 0) window.bubble.shown(items.map((i) => i.inboxId));
  }, [items]);

  useLayoutEffect(() => {
    if (ref.current) window.bubble.resize(ref.current.getBoundingClientRect().height + 16);
  }, [items, error, why, consentReply, saved]);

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

  // 她主动说的一句话：依据可以展开看；看看 / 稍后 / 这类少一点
  const companion = single?.kind === 'companion' ? single.companion : undefined;
  if (single && companion) {
    const feedback = async (value: ProactiveFeedback): Promise<void> => {
      await act('proactive.feedback', { deliveryId: companion.deliveryId, feedback: value });
      // 稍后：留在信箱未读，只收起气泡；其余的已读后气泡会自己收起
      if (value === 'later') window.bubble.close();
    };
    const consent = async (answer: ConsentAnswer): Promise<void> => {
      await act('proactive.consent', { answer });
      if (answer === 'no') await feedback('dismiss');
      else setConsentReply(CONSENT_REPLY[answer]);
    };
    return (
      <div className="bubble companion" ref={ref} role="dialog" aria-labelledby="bubble-title" aria-describedby="companion-text">
        <div className="bubble-head">
          <span id="bubble-title">🐋 鲸鲸想跟你说</span>
          <button type="button" className="icon" aria-label="收起" title="收起" disabled={busy} onClick={() => void feedback('dismiss')}>
            ×
          </button>
        </div>
        <p className="companion-text" id="companion-text">
          {single.content}
        </p>
        <button type="button" className="why" aria-expanded={why} onClick={() => setWhy((v) => !v)}>
          {why ? '收起原因' : '为什么？'}
        </button>
        {why && (
          <div className="companion-why">
            <p>{companion.reason}</p>
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => void act('proactive.mute', { target: companion.target, muted: true, deliveryId: companion.deliveryId })}
            >
              别再提这件事
            </button>
          </div>
        )}
        {error && <p className="error">{error}</p>}
        <div className="bubble-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => window.bubble.openCompanion(companion.deliveryId)}>
            {companion.openLabel}
          </button>
          <button type="button" disabled={busy} onClick={() => void feedback('later')}>
            稍后
          </button>
          <button type="button" disabled={busy} onClick={() => void feedback('less')}>
            这类少一点
          </button>
        </div>
        {companion.askConsent && (
          <div className="consent" role="group" aria-label="以后可以这样偶尔找你说说话吗？">
            {consentReply ? (
              <p className="consent-reply">{consentReply}</p>
            ) : (
              <>
                <p>以后可以这样偶尔找你说说话吗？</p>
                <div className="bubble-actions">
                  <button type="button" disabled={busy} onClick={() => void consent('yes')}>
                    好呀
                  </button>
                  <button type="button" disabled={busy} onClick={() => void consent('less')}>
                    少一点
                  </button>
                  <button type="button" disabled={busy} onClick={() => void consent('no')}>
                    别了
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  // 每天早上的论文：篇数、最相关的几篇（可以直接收藏）；看全部打开论文页，放到桌面上打开论文卡片，稍后留在信箱
  const papers = single?.kind === 'papers' ? single.papers : undefined;
  if (single && papers) {
    const [, month, day] = papers.announceDate.split('-').map(Number);
    const save = async (pick: (typeof papers.top)[number]): Promise<void> => {
      await act('paper.save', { arxivId: pick.arxivId });
      setSaved((prev) => [...prev, pick.arxivId]);
    };
    const openAll = async (): Promise<void> => {
      window.bubble.openNest('papers');
      await act('inbox.markRead', { ids: [single.inboxId] });
    };
    return (
      <div className="bubble papers" ref={ref} role="dialog" aria-labelledby="bubble-title" aria-describedby="papers-count">
        <div className="bubble-head">
          <span id="bubble-title">
            📄 arXiv 新论文 · {month} 月 {day} 日
          </span>
          <button type="button" className="icon" aria-label="知道了" title="知道了" disabled={busy} onClick={() => void act('inbox.markRead', { ids: [single.inboxId] })}>
            ×
          </button>
        </div>
        <p className="papers-count" id="papers-count">
          {papers.matched} 篇和你的关注有关{papers.matched > papers.top.length ? `，最相关的 ${papers.top.length} 篇：` : '：'}
        </p>
        <ul className="bubble-list papers-top">
          {papers.top.map((pick) => (
            <li key={pick.arxivId}>
              <span className="content paper-title" title={pick.title}>
                {pick.title}
              </span>
              <span className="paper-row">
                <span className="time">{pick.why}</span>
                <button
                  type="button"
                  className="save"
                  disabled={busy || saved.includes(pick.arxivId)}
                  onClick={() => void save(pick)}
                >
                  {saved.includes(pick.arxivId) ? '已收藏' : '收藏'}
                </button>
              </span>
            </li>
          ))}
        </ul>
        {error && <p className="error">{error}</p>}
        <div className="bubble-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void openAll()}>
            看全部
          </button>
          <button type="button" disabled={busy} title="以后每天的论文都放在她身边的卡片上，不再弹这个气泡" onClick={() => window.bubble.papersToDesk()}>
            放到桌面上
          </button>
          <button type="button" disabled={busy} onClick={() => window.bubble.close()}>
            稍后
          </button>
        </div>
      </div>
    );
  }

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
