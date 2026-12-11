import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  CHAT_MESSAGE_MAX,
  MODEL_ERROR_TEXT,
  type ActionCardDto,
  type ChatMessageDto,
  type ChatStatus,
  type LiveTurn,
  type ModelErrorCode,
} from '../../shared/contracts/chat';
import type { CommandResult } from '../../shared/contracts/command';
import { formatTime } from '../../shared/format-time';
import avatarUrl from '../pet/art/avatar.webp';
import { ActionCard } from './ActionCard';
import { RichText } from './RichText';

function opId(): string {
  return `chat-${crypto.randomUUID()}`;
}

/** 回复丢失时用同一 operationId 重试一次，不会重复保存消息 */
async function withRetry<T>(call: (operationId: string) => Promise<CommandResult<T>>): Promise<CommandResult<T>> {
  const operationId = opId();
  try {
    return await call(operationId);
  } catch {
    return call(operationId);
  }
}

/** 卡片放在所属轮次的回复后面；轮次没有回复文字时放在对应的用户消息后面 */
function anchorCards(messages: ChatMessageDto[], cards: ActionCardDto[]): { byIndex: Map<number, ActionCardDto[]>; tail: ActionCardDto[] } {
  const byIndex = new Map<number, ActionCardDto[]>();
  const tail: ActionCardDto[] = [];
  for (const card of cards) {
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as ChatMessageDto;
      if (m.role === 'assistant' && m.turnId === card.turnId) {
        index = i;
        break;
      }
    }
    if (index < 0) index = messages.findIndex((m) => m.id === card.userMessageId);
    if (index < 0) tail.push(card);
    else byIndex.set(index, [...(byIndex.get(index) ?? []), card]);
  }
  return { byIndex, tail };
}

/** 和上一条隔了这么久才在中间显示一次时间 */
const TIME_GAP_MS = 10 * 60_000;

const SUGGESTIONS_WITH_TOOLS = ['明天下午三点提醒我改简历', '我明天有哪些提醒？', '记一下：周五前交周报'];
const SUGGESTIONS_CHAT = ['今天有点累', '陪我聊聊天吧', '给我讲个冷笑话'];

function Icon({ d }: { d: string }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  );
}

const ICON = {
  send: 'M5 12h13M13 6l6 6-6 6',
  stop: 'M8 8h8v8H8z',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z',
  trash: 'M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12',
} as const;

const PHASE_TEXT: Record<LiveTurn['phase'], string> = { requesting: '正在想', executing: '执行中', responding: '回复中' };

const STATUS_TEXT: Partial<Record<ChatMessageDto['status'], string>> = {
  pending_retry: '未收到回复',
  cancelled: '已停止',
  failed: '回复没有完成',
  interrupted: '已中断',
};

export function Chat() {
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [cards, setCards] = useState<ActionCardDto[]>([]);
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [status, setStatus] = useState<ChatStatus | null>(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<{ text: string; settings?: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const reload = useCallback(async () => {
    const [history, nextStatus] = await Promise.all([window.chat.history(), window.chat.status()]);
    setMessages(history.messages);
    setCards(history.cards);
    setLive(history.live);
    setStatus(nextStatus);
  }, []);

  useEffect(() => {
    const offEvent = window.chat.onEvent((event) => {
      if (event.type === 'live') setLive(event.turn);
      else if (event.type === 'focus-input') inputRef.current?.focus();
      else if (event.type === 'ended') {
        setLive(null);
        if (event.errorCode && event.errorCode !== 'ABORTED') showError(event.errorCode);
      }
    });
    const offChanged = window.chat.onChanged(() => void reload());
    void reload();
    return () => {
      offEvent();
      offChanged();
    };
  }, [reload]);

  const showError = (code: ModelErrorCode): void =>
    setNotice({
      text: MODEL_ERROR_TEXT[code],
      settings: code === 'AUTH' || code === 'MODEL_NOT_FOUND' || code === 'NOT_CONFIGURED' || code === 'LIMIT',
    });

  // 新消息和流式文字出现时滚到底部
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, cards.length, live?.text, live?.phase]);

  // 输入框随内容长高，最多约五行
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 124)}px`;
  }, [draft]);

  const busy = sending || live !== null;

  const send = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    setNotice(null);
    setSending(true);
    try {
      const result = await withRetry((id) => window.chat.send(text, id));
      if (result.ok) setDraft('');
      else if (result.detail === 'NOT_CONFIGURED') showError('NOT_CONFIGURED');
      else if (result.detail === 'LIMIT') showError('LIMIT');
      else if (result.detail === 'BUSY') showError('BUSY');
      else setNotice({ text: '消息没有发出去，请重试' });
    } catch {
      setNotice({ text: '消息没有发出去，请重试' });
    } finally {
      setSending(false);
    }
  };

  const retry = async (userMessageId: string): Promise<void> => {
    setNotice(null);
    const result = await withRetry((id) => window.chat.retry(userMessageId, id));
    if (!result.ok) {
      if (result.detail === 'NOT_CONFIGURED') showError('NOT_CONFIGURED');
      else if (result.detail === 'LIMIT') showError('LIMIT');
      else if (result.detail === 'BUSY') showError('BUSY');
      else setNotice({ text: '重试没有成功' });
    }
  };

  /** 删除单条消息：用户消息连同它的回复一起删除 */
  const removeMessage = async (m: ChatMessageDto): Promise<void> => {
    const what = m.role === 'user' ? '这条消息和它的回复' : '这条回复';
    if (!window.confirm(`删除${what}？删除后不能恢复，宠物也不会再参考它。`)) return;
    const result = await window.chat.action({ action: 'deleteMessage', messageId: m.id }, `del-${crypto.randomUUID()}`);
    if (!result.ok) setNotice({ text: result.errorCode === 'INVALID_STATE' ? '回复进行中，稍后再删除' : '删除没有成功' });
  };

  const anchored = anchorCards(messages, cards);
  // 停止或失败、但已经有操作执行了：如实标为“部分完成”
  const doneTurns = new Set(cards.filter((c) => c.state === 'done').map((c) => c.turnId));
  const doneMessages = new Set(cards.filter((c) => c.state === 'done').map((c) => c.userMessageId));
  const partial = new Set(
    messages
      .filter((m) =>
        m.role === 'assistant'
          ? (m.status === 'cancelled' || m.status === 'failed') && !!m.turnId && doneTurns.has(m.turnId)
          : m.status === 'pending_retry' && doneMessages.has(m.id),
      )
      .map((m) => m.id),
  );
  const retryable = new Set(
    messages.filter((m) => m.role === 'user' && m.status === 'pending_retry').map((m) => m.id),
  );

  return (
    <div className="chat">
      <header className="chat-head">
        <img className="avatar" src={avatarUrl} alt="" />
        <div className="chat-title">
          <strong>和鲸鲸聊天</strong>
          <span className={`model${status?.configured ? ' is-on' : ''}`}>
            {status ? (status.configured ? `${status.modelLabel ?? ''}${status.toolCalls ? '' : ' · 只能聊天'}` : '未配置模型') : ''}
          </span>
        </div>
        <button type="button" className="round" aria-label="设置" title="设置" onClick={() => window.chat.openSettings()}>
          <Icon d={ICON.gear} />
        </button>
      </header>
      {status?.reading && (
        <div className="reading-chip" role="status">
          <span>
            正在问《{status.reading.title}》，只根据这份资料回答
          </span>
          <button type="button" className="link" onClick={() => void window.chat.action({ action: 'clearReading' }, `clear-reading-${crypto.randomUUID()}`)}>
            结束
          </button>
        </div>
      )}

      <div className="chat-list" ref={listRef} role="log" aria-live="polite" aria-label="聊天记录">
        {status && !status.configured && messages.length === 0 && (
          <div className="hint-card">
            <p>还没有配置模型，暂时只能用小窝里的笔记、待办和提醒。</p>
            <p>支持 DeepSeek、通义千问、Kimi、智谱、本地 Ollama 等 OpenAI 兼容服务。</p>
            <button type="button" className="primary" onClick={() => window.chat.openSettings()}>
              去配置模型
            </button>
          </div>
        )}
        {status?.configured && messages.length === 0 && !live && (
          <div className="empty">
            <img className="avatar" src={avatarUrl} alt="" />
            <p className="hello">说点什么吧～</p>
            <div className="suggestions" role="group" aria-label="试试这样说">
              {(status.toolCalls ? SUGGESTIONS_WITH_TOOLS : SUGGESTIONS_CHAT).map((text) => (
                <button
                  key={text}
                  type="button"
                  className="chip"
                  onClick={() => {
                    setDraft(text);
                    inputRef.current?.focus();
                  }}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, index) => {
          const prev = index > 0 ? messages[index - 1] : undefined;
          const showTime = !prev || m.createdAt - prev.createdAt > TIME_GAP_MS;
          // 连续几条回复只在第一条旁边放头像；中间隔了卡片或时间就重新放
          const firstOfRun = m.role === 'assistant' && (showTime || prev?.role !== 'assistant' || !!anchored.byIndex.get(index - 1)?.length);
          const state = m.superseded ? '旧回复：内容已更新，已按新内容重来' : partial.has(m.id) ? '部分完成' : STATUS_TEXT[m.status];
          const hasMeta = !!m.followUp || !!state || (retryable.has(m.id) && !busy);
          return (
            <Fragment key={m.id}>
              {showTime && (
                <p className="time-divider">
                  <span>{formatTime(m.createdAt)}</span>
                </p>
              )}
              <div className={`msg ${m.role}${m.status === 'complete' || m.status === 'sent' ? '' : ' muted'}${firstOfRun ? ' first' : ''}`}>
                {firstOfRun && <img className="avatar" src={avatarUrl} alt="" />}
                <div className="bubble-text" title={formatTime(m.createdAt)}>
                  {m.role === 'assistant' ? <RichText text={m.content} /> : m.content}
                  {!busy && (
                    <button
                      type="button"
                      className="msg-delete"
                      title="删除"
                      aria-label={`删除这条消息：${m.content.slice(0, 20)}`}
                      onClick={() => void removeMessage(m)}
                    >
                      <Icon d={ICON.trash} />
                    </button>
                  )}
                </div>
                {hasMeta && (
                  <div className="msg-meta">
                    {m.followUp && <span className="follow">{m.companion ? '她来问问' : '约好的跟进'}</span>}
                    {state && <span className="state">{state}</span>}
                    {retryable.has(m.id) && !busy && (
                      <button type="button" className="link" onClick={() => void retry(m.id)}>
                        重试
                      </button>
                    )}
                  </div>
                )}
              </div>
              {anchored.byIndex.get(index)?.map((card) => <ActionCard key={card.operationId} card={card} />)}
            </Fragment>
          );
        })}
        {anchored.tail.map((card) => (
          <ActionCard key={card.operationId} card={card} />
        ))}
        {live && (
          <div className={`msg assistant live${messages.at(-1)?.role === 'assistant' ? '' : ' first'}`}>
            {messages.at(-1)?.role !== 'assistant' && <img className="avatar" src={avatarUrl} alt="" />}
            <div className="bubble-text">
              {live.text ? (
                <RichText text={live.text} />
              ) : (
                <span className="thinking" aria-label={PHASE_TEXT[live.phase]}>
                  <i />
                  <i />
                  <i />
                  <span className="thinking-text">{PHASE_TEXT[live.phase]}</span>
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {notice && (
        <div className="notice" role="alert">
          <span>{notice.text}</span>
          {notice.settings && (
            <button type="button" className="link" onClick={() => window.chat.openSettings()}>
              打开设置
            </button>
          )}
          <button type="button" className="link" aria-label="关闭提示" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}

      <form className="composer" onSubmit={send}>
        <textarea
          ref={inputRef}
          aria-label="输入消息"
          placeholder={
            status?.configured === false
              ? '先在设置里配置模型'
              : status?.reading
                ? '问问这篇，例如“用了什么数据集？”“主要结论是什么？”'
                : '说点什么…（Shift+Enter 换行）'
          }
          value={draft}
          maxLength={CHAT_MESSAGE_MAX}
          rows={1}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
            if (event.key === 'Escape' && !busy) window.chat.hide();
          }}
        />
        {live ? (
          <button type="button" className="send stop" aria-label="停止" title="停止" onClick={() => window.chat.stop()}>
            <Icon d={ICON.stop} />
          </button>
        ) : (
          <button type="submit" className="send" aria-label="发送" title="发送（Enter）" disabled={!draft.trim() || busy}>
            <Icon d={ICON.send} />
          </button>
        )}
      </form>
    </div>
  );
}
