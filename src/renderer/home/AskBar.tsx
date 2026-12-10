// 每页顶上的“说一句或搜索”：同一条输入框，三种去向——
// 交给她（打开对话，以这句话发起，和在对话里说一样）；打开本地找到的记录；存为笔记 / 加为待办（不依赖模型）。

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { CommandResult } from '../../shared/contracts/command';
import type { SearchHit } from '../../shared/contracts/notebook';
import { TASK_TITLE_MAX } from '../../shared/contracts/notebook';
import { looksLikeRequest } from '../../shared/nest-layout';
import { describeError, formatTime, runCommand } from './api';
import { Icon, type IconName } from './icons';
import { useNestNav } from './nav';
import { useToast } from './toast';
import avatarUrl from '../pet/art/avatar.webp';

interface Found {
  key: string;
  icon: IconName;
  title: string;
  meta: string;
  open: () => void;
}

type Option = { kind: 'ask' } | { kind: 'found'; found: Found } | { kind: 'note' } | { kind: 'task' };

const MAX_FOUND = 8;

function useFound(query: string): Found[] | null {
  const nav = useNestNav();
  const [found, setFound] = useState<Found[] | null>(null);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setFound(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      const lower = q.toLowerCase();
      void Promise.all([
        window.nest.query('notebook.search', { query: q }).catch((): SearchHit[] => []),
        window.nest.query('reminders.list', {}).catch(() => ({ upcoming: [], history: [] })),
        window.nest.query('reading.list', { query: q }).catch(() => []),
        window.nest.query('favorites.list', { query: q }).catch(() => []),
      ]).then(([hits, reminders, reading, favorites]) => {
        if (!live) return;
        const list: Found[] = [];
        for (const r of reminders.upcoming) {
          if (r.status !== 'scheduled' || !r.content.toLowerCase().includes(lower)) continue;
          list.push({
            key: `r:${r.id}`,
            icon: r.kind === 'follow_up' ? 'chat' : 'bell',
            title: r.content,
            meta: `${r.kind === 'follow_up' ? '跟进' : '提醒'} · ${formatTime(r.dueAt)}`,
            open: () => nav.openDetail({ kind: 'reminder', id: r.id }),
          });
        }
        for (const hit of hits) {
          if (hit.type === 'task') {
            const t = hit.item;
            list.push({
              key: `t:${t.id}`,
              icon: 'task',
              title: t.title,
              meta: t.status === 'done' ? '待办 · 已完成' : t.dueAt !== null ? `待办 · ${formatTime(t.dueAt)}` : '待办',
              open: () => nav.openDetail({ kind: 'task', id: t.id }),
            });
          } else if (hit.type === 'note') {
            const n = hit.item;
            list.push({
              key: `n:${n.id}`,
              icon: 'note',
              title: n.title || n.body.slice(0, 60),
              meta: `笔记 · ${formatTime(n.updatedAt)}`,
              open: () => nav.go('notes', n.id),
            });
          } else {
            list.push({ key: `p:${hit.item.id}`, icon: 'topic', title: hit.item.title, meta: '事项', open: () => nav.go('topics') });
          }
        }
        for (const item of reading) {
          list.push({
            key: `a:${item.id}`,
            icon: 'book',
            title: item.title,
            meta: `阅读${item.source ? ` · ${item.source}` : ''}`,
            open: () => {
              nav.go('reading');
              setTimeout(() => window.dispatchEvent(new CustomEvent('nest:focus-reading', { detail: item.id })), 50);
            },
          });
        }
        for (const fav of favorites) {
          list.push({ key: `f:${fav.id}`, icon: 'star', title: fav.refLabel, meta: '收藏', open: () => nav.go('favorites') });
        }
        setFound(list.slice(0, MAX_FOUND));
      });
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, nav]);

  return found;
}

export function AskBar() {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const nav = useNestNav();
  const listId = useId();
  const found = useFound(text);
  const trimmed = text.trim();

  const options: Option[] = trimmed
    ? [{ kind: 'ask' }, ...(found ?? []).map((f): Option => ({ kind: 'found', found: f })), { kind: 'note' }, { kind: 'task' }]
    : [];
  const preferred = looksLikeRequest(trimmed) || !found?.length ? 0 : 1;

  // 输入变化时，默认选中“交给她”或第一条结果
  useEffect(() => setActive(preferred), [trimmed, preferred]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const done = (): void => {
    setText('');
    setOpen(false);
  };

  const create = async (kind: 'notes' | 'tasks'): Promise<void> => {
    const input = kind === 'notes' ? { title: '', body: trimmed } : { title: [...trimmed].slice(0, TASK_TITLE_MAX).join(''), dueAt: null, topicId: null };
    const result = await runCommand<{ id: string }>(`${kind}.create`, input);
    if (!result.ok) {
      toast.error(describeError(result));
      return;
    }
    const id = result.result.id;
    done();
    toast.show({
      message: kind === 'notes' ? '已存为笔记' : '已加为待办（没定时间）',
      durationMs: 8000,
      action: { label: '撤销', run: () => void runCommand(`${kind}.delete`, { id }) },
    });
  };

  const ask = async (): Promise<void> => {
    const operationId = `ui-${crypto.randomUUID()}`;
    let result: CommandResult;
    try {
      result = await window.nest.ask(trimmed, operationId);
    } catch {
      toast.error('没能打开对话，请稍后重试');
      return;
    }
    if (result.ok) {
      done();
      toast.show({ message: '已交给她，结果在对话窗口里' });
    } else if (result.errorCode === 'INVALID_STATE' && result.detail === 'NOT_CONFIGURED') {
      toast.show({
        message: '还没有设置模型服务，她暂时接不了话。可以先存为笔记或加为待办。',
        tone: 'error',
        durationMs: 8000,
        action: { label: '去设置', run: () => nav.go('settings') },
      });
    } else {
      toast.error(describeError(result));
    }
  };

  const choose = async (option: Option | undefined): Promise<void> => {
    if (!option || busy) return;
    if (option.kind === 'found') {
      done();
      option.found.open();
      return;
    }
    setBusy(true);
    try {
      if (option.kind === 'ask') await ask();
      else await create(option.kind === 'note' ? 'notes' : 'tasks');
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!options.length) return;
      event.preventDefault();
      setOpen(true);
      setActive((i) => (i + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void choose(options[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (open && text) setOpen(false);
      else done();
    }
  };

  const showList = open && options.length > 0;
  const optionId = (i: number): string => `${listId}-${i}`;

  return (
    <div className="ask" role="search">
      <div className="ask-bar">
        <Icon name="spark" />
        <input
          ref={input}
          role="combobox"
          aria-label="说一句或搜索"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList ? optionId(active) : undefined}
          placeholder="说一句或搜索：“明天三点提醒我改简历”“简历”"
          value={text}
          maxLength={2000}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setText(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        <kbd aria-hidden="true">Ctrl K</kbd>
      </div>
      {showList && (
        <ul className="ask-pop" id={listId} role="listbox" aria-label="说一句或搜索的结果" onMouseDown={(event) => event.preventDefault()}>
          {options.map((option, i) => {
            const selected = i === active;
            const common = {
              id: optionId(i),
              role: 'option' as const,
              'aria-selected': selected,
              className: `ask-opt${selected ? ' is-active' : ''}`,
              onMouseEnter: () => setActive(i),
              onClick: () => void choose(option),
            };
            if (option.kind === 'ask') {
              return [
                <li key="ask" {...common}>
                  <img src={avatarUrl} alt="" />
                  <span className="ask-tx">
                    交给她：<q>{trimmed}</q>
                  </span>
                  <span className="ask-k">{selected ? '回车' : '打开对话'}</span>
                </li>,
                found !== null && found.length === 0 && (
                  <li key="none" className="ask-none" role="presentation">
                    本地记录里没找到“{trimmed}”
                  </li>
                ),
              ];
            }
            if (option.kind === 'found') {
              const f = option.found;
              return (
                <li key={f.key} {...common} className={`${common.className}${i === 1 ? ' first-found' : ''}`}>
                  <Icon name={f.icon} />
                  <span className="ask-tx">{f.title}</span>
                  <span className="ask-k">{selected ? '回车' : f.meta}</span>
                </li>
              );
            }
            return (
              <li key={option.kind} {...common} className={`${common.className}${option.kind === 'note' ? ' first-make' : ''}`}>
                <Icon name={option.kind === 'note' ? 'note' : 'task'} />
                <span className="ask-tx">{option.kind === 'note' ? '存为笔记' : '加为待办'}</span>
                <span className="ask-k">{selected ? '回车' : '不需要模型'}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
