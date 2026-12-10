// 阅读：喂给宠物的资料都在这里。可以把文件、链接、文字拖进来或粘贴进来；
// 每份显示读书卡片，要点标出处，点开看原文片段；可以问问这篇、细读、重新读、打开原文。

import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import type { ReadingChunkDto, ReadingItemDto, ReadingPoint, ReadingSettings } from '../../shared/contracts/reading';
import { formatTime, useQuery } from './api';
import { useToast } from './toast';
import { useAction } from './useAction';

type Filter = 'all' | 'unread' | 'paper' | 'article' | 'text';

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'unread', label: '没看过' },
  { id: 'paper', label: '论文' },
  { id: 'article', label: '文章' },
  { id: 'text', label: '文字' },
];

const STATE_TEXT: Record<ReadingItemDto['state'], string> = {
  queued: '排队中',
  reading: '正在读',
  summarizing: '正在总结',
  done: '读完了',
  saved: '已保存',
  failed: '没读成',
  stopped: '已停下',
  waiting_consent: '等你同意',
  waiting_confirm: '等你确认',
};

const KIND_ICON: Record<ReadingItemDto['kind'], string> = { paper: '📄', article: '📰', text: '📝' };

function originText(item: ReadingItemDto): string {
  if (item.origin === 'file') return item.pages ? `本地文件 · ${item.pages} 页` : '本地文件';
  if (item.origin === 'link') return item.source ?? '网页';
  return `一段文字 · ${item.chars} 字`;
}

export function ReadingView() {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const { data: items, error } = useQuery('reading.list', { query }, ['reading']);
  const listRef = useRef<HTMLUListElement>(null);

  // 点了“读完了”的气泡、信箱里的卡片：展开那一份
  useEffect(() => {
    const focus = (id: string): void => {
      setQuery('');
      setFilter('all');
      setOpenId(id);
    };
    const off = window.nest.onFocusReading(focus);
    const onLocal = (event: Event): void => focus((event as CustomEvent<string>).detail);
    window.addEventListener('nest:focus-reading', onLocal);
    return () => {
      off();
      window.removeEventListener('nest:focus-reading', onLocal);
    };
  }, []);
  useEffect(() => {
    if (!openId) return;
    const el = listRef.current?.querySelector(`[data-id="${openId}"]`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [openId, items]);

  const shown =
    items?.filter((i) =>
      filter === 'all' ? true : filter === 'unread' ? i.readAt === null && i.state === 'done' : i.kind === filter,
    ) ?? [];

  return (
    <section aria-labelledby="reading-title" className="reading">
      <header className="view-header">
        <h1 id="reading-title">阅读</h1>
        <p className="view-hint">
          把论文 PDF、网页或公众号链接、一段文字拖到桌面上的宠物身上，它会吞下去读完，给出带页码出处的要点。也可以拖到下面，或粘贴进来。
        </p>
      </header>
      <FeedBox onAdded={(id) => setOpenId(id)} />
      <div className="reading-tools">
        <input
          type="search"
          aria-label="搜索阅读清单"
          placeholder="搜索标题、作者、要点和正文"
          value={query}
          maxLength={200}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="preset-row" role="group" aria-label="筛选">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={filter === f.id ? 'primary' : ''} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="load-error">{error}</p>}
      {items && shown.length === 0 && (
        <p className="empty">{query || filter !== 'all' ? '没有找到。' : '还没喂过它东西。拖一篇论文到宠物身上试试？'}</p>
      )}
      <ul className="card-list" role="list" aria-label="阅读清单" ref={listRef}>
        {shown.map((item) => (
          <ReadingCard key={item.id} item={item} open={openId === item.id} onToggle={() => setOpenId(openId === item.id ? null : item.id)} />
        ))}
      </ul>
      <ReadingSettingsSection />
    </section>
  );
}

/** 投放区：拖进来、粘贴链接或文字、选文件 */
function FeedBox({ onAdded }: { onAdded: (id: string) => void }) {
  const [text, setText] = useState('');
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const report = (r: { ok: boolean; message: string; ids?: string[] }): void => {
    if (r.message) toast.show({ message: r.message, tone: r.ok ? 'info' : 'error' });
    if (r.ok && r.ids?.[0]) onAdded(r.ids[0]);
  };
  const add = async (intent: 'read' | 'save', event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const isUrl = /^https?:\/\/\S+$/i.test(value);
      const r = await window.nest.reading(isUrl ? { action: 'add', url: value, intent } : { action: 'add', text: value, intent });
      report(r);
      if (r.ok) setText('');
    } finally {
      setBusy(false);
    }
  };
  const drop = async (event: DragEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setOver(false);
    const dt = event.dataTransfer;
    const files = Array.from(dt.files);
    if (files.length > 0) {
      report(await window.nest.feedFiles(files));
      return;
    }
    const uri = (dt.getData('text/uri-list') || '').split(/\r?\n/).find((l) => /^https?:\/\//i.test(l.trim()));
    const value = uri?.trim() ?? dt.getData('text/plain').trim();
    if (!value) return;
    const isUrl = /^https?:\/\/\S+$/i.test(value);
    report(await window.nest.reading(isUrl ? { action: 'add', url: value, intent: 'read' } : { action: 'add', text: value, intent: 'read' }));
  };

  return (
    <form
      className={`composer feed-box${over ? ' is-over' : ''}`}
      aria-label="喂给宠物"
      onSubmit={(event) => void add('read', event)}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => void drop(event)}
    >
      <textarea
        aria-label="粘贴链接或文字"
        placeholder="把文件拖到这里，或者粘贴一个链接（公众号、arXiv、网页）或一段文字"
        rows={2}
        value={text}
        maxLength={50_000}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="card-actions">
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          喂给它读
        </button>
        <button type="button" disabled={!text.trim() || busy} onClick={() => void add('save')}>
          稍后读
        </button>
        <button type="button" disabled={busy} onClick={() => void window.nest.reading({ action: 'pickFiles' }).then(report)}>
          选文件…
        </button>
      </div>
    </form>
  );
}

function ReadingCard({ item, open, onToggle }: { item: ReadingItemDto; open: boolean; onToggle: () => void }) {
  const { busy, run } = useAction();
  const toast = useToast();
  const working = item.state === 'queued' || item.state === 'reading' || item.state === 'summarizing';
  const unread = item.state === 'done' && item.readAt === null;

  // 展开看过就算看过
  useEffect(() => {
    if (open && unread) void run('reading.markRead', { id: item.id, read: true });
  }, [open, unread, item.id, run]);

  const system = async (request: Parameters<typeof window.nest.reading>[0]): Promise<void> => {
    const r = await window.nest.reading(request);
    if (!r.ok && r.message) toast.error(r.message);
  };

  return (
    <li className={`card reading-card${open ? ' is-open' : ''}${unread ? ' is-unread' : ''}`} data-id={item.id} aria-label={`${item.title}：${STATE_TEXT[item.state]}`}>
      <button type="button" className="reading-head" aria-expanded={open} onClick={onToggle}>
        <span className="reading-icon" aria-hidden="true">
          {KIND_ICON[item.kind]}
        </span>
        <span className="reading-main">
          <span className="card-title-inline">{item.title}</span>
          <span className="meta">
            {item.authors && <span>{item.authors}</span>}
            <span>{originText(item)}</span>
            <span>{formatTime(item.addedAt)}</span>
          </span>
          {item.summary && !open && <span className="reading-oneline">{item.summary.oneLine}</span>}
        </span>
        <span className={`badge state-${item.state}`}>
          {working && item.progress ? item.progress : STATE_TEXT[item.state]}
        </span>
      </button>

      {open && (
        <div className="reading-body">
          {item.state === 'waiting_consent' && (
            <div className="warn" role="alert">
              <p>这是本地文件。要总结它，文件里的文字会发送到你配置的模型服务。可以吗？</p>
              <div className="card-actions">
                <button type="button" className="primary" disabled={busy} onClick={() => void run('reading.consent', { id: item.id, answer: 'always' })}>
                  可以，以后都可以
                </button>
                <button type="button" disabled={busy} onClick={() => void run('reading.consent', { id: item.id, answer: 'once' })}>
                  只这一次
                </button>
                <button type="button" disabled={busy} onClick={() => void run('reading.consent', { id: item.id, answer: 'never' })}>
                  本地文件只保存不总结
                </button>
              </div>
            </div>
          )}
          {item.state === 'waiting_confirm' && (
            <div className="warn" role="alert">
              <p>细读全文大约要 {item.fullEstimate?.toLocaleString() ?? '?'} tokens（会计入模型用量）。开始吗？</p>
              <div className="card-actions">
                <button type="button" className="primary" disabled={busy} onClick={() => void run('reading.confirmFull', { id: item.id, go: true })}>
                  开始细读
                </button>
                <button type="button" disabled={busy} onClick={() => void run('reading.confirmFull', { id: item.id, go: false })}>
                  算了
                </button>
              </div>
            </div>
          )}
          {(item.state === 'failed' || (item.state === 'saved' && item.progress)) && (
            <p className={item.state === 'failed' ? 'warn' : 'meta'}>{item.failureText ?? item.progress}</p>
          )}

          {item.summary && <SummaryCard item={item} points={item.summary.points} />}

          <div className="card-actions spaced">
            {item.summary && item.hasText && (
              <button type="button" className="primary" onClick={() => void system({ action: 'ask', id: item.id })}>
                问问这篇
              </button>
            )}
            {!working && item.state !== 'waiting_consent' && item.state !== 'waiting_confirm' && item.hasText && (
              <button type="button" disabled={busy} onClick={() => void run('reading.reread', { id: item.id, depth: 'quick' })}>
                {item.summary ? '重新读' : '读一下'}
              </button>
            )}
            {!working && item.hasText && item.summary?.depth === 'quick' && (
              <button type="button" disabled={busy} onClick={() => void run('reading.reread', { id: item.id, depth: 'full' })}>
                细读全文…
              </button>
            )}
            {working && (
              <button type="button" disabled={busy} onClick={() => void run('reading.stop', { id: item.id })}>
                别读了
              </button>
            )}
            {item.filePath && (
              <>
                <button type="button" disabled={item.fileExists === false} onClick={() => void system({ action: 'openFile', id: item.id })}>
                  打开原文件
                </button>
                <button type="button" className="link" disabled={item.fileExists === false} onClick={() => void system({ action: 'showFile', id: item.id })}>
                  在文件夹中显示
                </button>
              </>
            )}
            {item.url && (
              <button type="button" className="link" onClick={() => void system({ action: 'openUrl', id: item.id })}>
                打开原文
              </button>
            )}
            {item.readAt !== null && (
              <button type="button" className="link" disabled={busy} onClick={() => void run('reading.markRead', { id: item.id, read: false })}>
                标为没看过
              </button>
            )}
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => window.confirm(`删除《${item.title}》？读出的文字和卡片都会删掉（原文件不受影响）。`) && void run('reading.delete', { id: item.id })}
            >
              删除
            </button>
          </div>
          {item.fileExists === false && <p className="meta">原文件已经不在原来的位置了；读出的文字和卡片还在。</p>}
          {!item.hasText && item.summary && <p className="meta">正文已经过了保留期，卡片还在；要追问可以重新喂一次。</p>}
        </div>
      )}
    </li>
  );
}

/** 读书卡片：一句话、要点（点出处看原文片段）、关键词 */
function SummaryCard({ item, points }: { item: ReadingItemDto; points: ReadingPoint[] }) {
  const summary = item.summary;
  if (!summary) return null;
  return (
    <div className="reading-summary">
      <p className="reading-oneline-full">{summary.oneLine}</p>
      <ul className="reading-points">
        {points.map((p, i) => (
          <PointRow key={i} itemId={item.id} point={p} />
        ))}
      </ul>
      <p className="meta">
        {summary.keywords.length > 0 && <span>关键词：{summary.keywords.join('、')}</span>}
        <span>{summary.depth === 'full' ? '细读全文' : '快速读'}</span>
        {summary.truncatedAt !== null && <span>只基于其中约 {summary.truncatedAt.toLocaleString()} 字</span>}
        <span>{formatTime(summary.createdAt)}</span>
      </p>
    </div>
  );
}

function PointRow({ itemId, point }: { itemId: string; point: ReadingPoint }) {
  const [chunks, setChunks] = useState<ReadingChunkDto[] | null>(null);
  const toggle = async (): Promise<void> => {
    if (chunks) {
      setChunks(null);
      return;
    }
    setChunks(await window.nest.query('reading.chunks', { id: itemId, ords: point.chunks }));
  };
  return (
    <li>
      {point.label && <strong className="point-label">{point.label}</strong>}
      <span>{point.text}</span>{' '}
      <button type="button" className="link cite" aria-expanded={!!chunks} onClick={() => void toggle()}>
        （{point.where}）
      </button>
      {chunks && (
        <div className="cite-source">
          {chunks.length === 0 && <p className="meta">原文片段已经不在了。</p>}
          {chunks.map((c) => (
            <blockquote key={c.ord}>
              <span className="meta">{c.where}</span>
              <p>{c.text}</p>
            </blockquote>
          ))}
        </div>
      )}
    </li>
  );
}

/** 阅读的设置：本地文件发给模型前要不要问、网页正文保留多久 */
function ReadingSettingsSection() {
  const { data } = useQuery('reading.settings', {}, ['settings']);
  const { busy, run } = useAction();
  if (!data) return null;
  const save = (patch: Partial<ReadingSettings>): void => void run('reading.setSettings', { ...data, ...patch });
  return (
    <details className="reading-settings">
      <summary>阅读的设置</summary>
      <label className="field">
        <span>本地文件发给模型总结前</span>
        <select value={data.fileConsent} disabled={busy} onChange={(event) => save({ fileConsent: event.target.value as ReadingSettings['fileConsent'] })}>
          <option value="ask">每次先问我（第一次之后按我的选择）</option>
          <option value="always">不用问，直接总结</option>
          <option value="never">只保存，不发给模型</option>
        </select>
      </label>
      <label className="field">
        <span>网页正文保留（用于追问；卡片和链接一直保留）</span>
        <select
          value={data.webTextDays === null ? 'forever' : String(data.webTextDays)}
          disabled={busy}
          onChange={(event) => save({ webTextDays: event.target.value === 'forever' ? null : Number(event.target.value) })}
        >
          <option value="7">7 天</option>
          <option value="30">30 天</option>
          <option value="90">90 天</option>
          <option value="forever">一直保留</option>
          <option value="0">不保留</option>
        </select>
      </label>
      <p className="view-hint">本地文件读出的文字跟着这条记录保留（原文件本来就在你电脑上）。导出数据时默认不含正文。</p>
    </details>
  );
}
