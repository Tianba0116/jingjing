// 快速记录：全局快捷键弹出的小输入框。与对话共用命令入口、动作账本和结果卡片，
// 结果同时出现在对话记录里；没配置模型、断网或到了用量上限时，可以直接存为笔记或待办。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  CHAT_MESSAGE_MAX,
  MODEL_ERROR_TEXT,
  type ActionCardDto,
  type ChatMessageDto,
  type ChatStatus,
  type LiveTurn,
} from '../../shared/contracts/chat';
import { ActionCard } from './ActionCard';
import { RichText } from './RichText';

const PHASE_TEXT: Record<LiveTurn['phase'], string> = { requesting: '正在想…', executing: '执行中…', responding: '回复中…' };

export function QuickCapture() {
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<ChatStatus | null>(null);
  const [turnId, setTurnId] = useState<string | null>(null);
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [reply, setReply] = useState<ChatMessageDto | null>(null);
  const [cards, setCards] = useState<ActionCardDto[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const turnRef = useRef<string | null>(null);

  const reload = useCallback(async () => {
    const [history, nextStatus] = await Promise.all([window.chat.history(), window.chat.status()]);
    setStatus(nextStatus);
    const id = turnRef.current;
    if (!id) return;
    setReply(history.messages.filter((m) => m.role === 'assistant' && m.turnId === id).at(-1) ?? null);
    setCards(history.cards.filter((c) => c.turnId === id));
  }, []);

  useEffect(() => {
    const offEvent = window.chat.onEvent((event) => {
      if (event.type === 'prefill') {
        setDraft(event.text);
        setNotice(null);
        setSaved(null);
        inputRef.current?.focus();
      } else if (event.type === 'focus-input') {
        inputRef.current?.focus();
        inputRef.current?.select();
        void reload();
      } else if (event.type === 'live') {
        setLive(event.turn && event.turn.turnId === turnRef.current ? event.turn : null);
      } else if (event.type === 'ended' && event.turnId === turnRef.current) {
        setLive(null);
        if (event.errorCode && event.errorCode !== 'ABORTED') setNotice(MODEL_ERROR_TEXT[event.errorCode]);
      }
    });
    const offChanged = window.chat.onChanged(() => void reload());
    void reload();
    return () => {
      offEvent();
      offChanged();
    };
  }, [reload]);

  // 内容高度变化时让窗口跟着变
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => window.chat.resize(Math.ceil(el.getBoundingClientRect().height)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const canChat = !!status?.configured && !status.limitReached;

  const send = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || busy || live) return;
    setNotice(null);
    setSaved(null);
    if (!canChat) {
      setNotice(status?.limitReached ? MODEL_ERROR_TEXT.LIMIT : '还没有配置模型，可以先存为笔记或待办');
      return;
    }
    setBusy(true);
    try {
      const operationId = `quick-${crypto.randomUUID()}`;
      let result: Awaited<ReturnType<typeof window.chat.send>>;
      try {
        result = await window.chat.send(text, operationId);
      } catch {
        result = await window.chat.send(text, operationId);
      }
      if (result.ok && result.result.turnId) {
        turnRef.current = result.result.turnId;
        setTurnId(result.result.turnId);
        setReply(null);
        setCards([]);
        setDraft('');
      } else if (!result.ok) {
        const detail = result.detail;
        setNotice(
          detail === 'NOT_CONFIGURED'
            ? '还没有配置模型，可以先存为笔记或待办'
            : detail === 'LIMIT'
              ? MODEL_ERROR_TEXT.LIMIT
              : detail === 'BUSY'
                ? MODEL_ERROR_TEXT.BUSY
                : '没有发出去，可以先存为笔记或待办',
        );
      }
    } catch {
      setNotice('没有发出去，可以先存为笔记或待办');
    } finally {
      setBusy(false);
    }
  };

  // 粘贴的是一个网页链接，或者是一段较长的文字：可以直接交给宠物读
  const looksLikeLink = /^https?:\/\/\S+$/i.test(draft.trim());
  const feed = async (intent: 'read' | 'save'): Promise<void> => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      const result = await window.chat.action({ action: 'feedReading', text, intent }, `quick-feed-${crypto.randomUUID()}`);
      if (result.ok) setDraft('');
      else setNotice('没有交给宠物，请再试一次');
    } finally {
      setBusy(false);
    }
  };

  const saveAs = async (kind: 'quickNote' | 'quickTask'): Promise<void> => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await window.chat.action({ action: kind, text }, `quick-save-${crypto.randomUUID()}`);
      if (result.ok) {
        setDraft('');
        setSaved(kind === 'quickNote' ? `已存为笔记：${text.slice(0, 30)}` : `已存为待办：${text.slice(0, 30)}`);
      } else setNotice('没有保存成功，请再试一次');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quick" ref={rootRef}>
      <form className="quick-row" onSubmit={send}>
        <span className="quick-icon" aria-hidden="true">
          🪺
        </span>
        <input
          ref={inputRef}
          className="quick-input"
          aria-label="快速记录：一句话记下或安排"
          placeholder={canChat ? '一句话记下或安排，例如“明天下午三点提醒我改简历”' : '写下要记的事'}
          value={draft}
          maxLength={CHAT_MESSAGE_MAX}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') window.chat.hide();
          }}
        />
        <button type="submit" className="primary" disabled={!draft.trim() || busy || !!live || !canChat}>
          发送
        </button>
      </form>
      <div className="quick-actions">
        <button type="button" className="link" disabled={!draft.trim() || busy} onClick={() => void saveAs('quickNote')}>
          存为笔记
        </button>
        <button type="button" className="link" disabled={!draft.trim() || busy} onClick={() => void saveAs('quickTask')}>
          存为待办
        </button>
        <button type="button" className="link" disabled={!draft.trim() || busy} onClick={() => void feed('read')}>
          {looksLikeLink ? '读一下这篇' : '让宠物读一下'}
        </button>
        {looksLikeLink && (
          <button type="button" className="link" disabled={busy} onClick={() => void feed('save')}>
            稍后读
          </button>
        )}
        <span className="quick-hint">Enter 发送 · Esc 收起</span>
      </div>
      {(live || reply || notice || saved || cards.length > 0) && (
        <div className="quick-result" role="status" aria-live="polite">
          {live && <p className="quick-live">{live.text || PHASE_TEXT[live.phase]}</p>}
          {!live && reply && turnId && <div className="quick-reply"><RichText text={reply.content} /></div>}
          {cards.map((card) => (
            <ActionCard key={card.operationId} card={card} />
          ))}
          {saved && <p className="ok-text">{saved}</p>}
          {notice && (
            <p className="notice-text">
              {notice}{' '}
              {!status?.configured || status.limitReached ? (
                <button type="button" className="link" onClick={() => window.chat.openSettings()}>
                  打开设置
                </button>
              ) : null}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
