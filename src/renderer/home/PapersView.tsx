// 论文页：按公告日展示匹配的 arXiv 论文，管理关注，手动触发检查。

import { useState, type FormEvent } from 'react';
import type { PaperDayDto, PaperEntryDto, PaperSettings, WatchDto } from '../../shared/contracts/papers';
import { ARXIV_CATEGORIES } from '../../shared/contracts/papers';
import { formatTime, useQuery } from './api';
import { useAction } from './useAction';
import { useToast } from './toast';

export function PapersView() {
  const [view, setView] = useState<'days' | 'watches' | 'settings'>('days');
  const { data: days } = useQuery('paper.days', { limit: 14 }, ['papers', 'inbox']);
  const { data: watches } = useQuery('paper.watches', {}, ['papers', 'settings']);
  const { data: settings } = useQuery('paper.settings', {}, ['settings']);

  return (
    <div className="papers-view">
      <div className="papers-tabs">
        <button className={view === 'days' ? 'active' : ''} onClick={() => setView('days')}>论文</button>
        <button className={view === 'watches' ? 'active' : ''} onClick={() => setView('watches')}>关注</button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>设置</button>
      </div>
      {view === 'days' && <DaysView days={days ?? []} />}
      {view === 'watches' && <WatchesView watches={watches ?? []} />}
      {view === 'settings' && <PaperSettingsView settings={settings ?? null} />}
    </div>
  );
}

// ---------- 论文日历视图 ----------

function DaysView({ days }: { days: PaperDayDto[] }) {
  const [openDate, setOpenDate] = useState<string | null>(days[0]?.date ?? null);

  if (days.length === 0) {
    return (
      <div className="papers-empty">
        <p>还没有论文记录。</p>
        <p>在"设置"里开启论文提醒，然后在"关注"里添加分类和关键词，宠物就会每天查 arXiv 更新。</p>
      </div>
    );
  }

  return (
    <div className="papers-days">
      {days.map((day) => (
        <div key={day.date} className="paper-day">
          <button
            className={`paper-day-header ${openDate === day.date ? 'open' : ''}`}
            onClick={() => setOpenDate(openDate === day.date ? null : day.date)}
          >
            <span className="paper-day-date">{day.date}</span>
            <span className="paper-day-counts">
              {day.matched > 0 ? (
                <span className="paper-matched">{day.matched} 篇匹配</span>
              ) : (
                <span className="paper-none">0 篇匹配</span>
              )}
              <span className="paper-total">/ 共 {day.total} 篇</span>
            </span>
          </button>
          {openDate === day.date && (
            <div className="paper-day-entries">
              {day.papers.filter((p) => p.matchedWatches.length > 0).length === 0 && (
                <p className="paper-no-match">当天没有匹配的论文。</p>
              )}
              {day.papers
                .filter((p) => p.matchedWatches.length > 0)
                .map((paper) => (
                  <PaperCard key={`${paper.arxivId}-${paper.announceDate}`} paper={paper} />
                ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function PaperCard({ paper }: { paper: PaperEntryDto }) {
  const [expanded, setExpanded] = useState(false);
  const { show: toastShow, error: toastError } = useToast();
  const { run } = useAction();

  function markSeen() {
    void run('paper.entry.markSeen', { arxivId: paper.arxivId, announceDate: paper.announceDate });
  }

  function addFav() {
    void run('favorite.add', {
      kind: 'paper',
      refKey: paper.arxivId,
      refLabel: paper.title,
      url: paper.url,
    }).then((r) => {
      if (r.ok) toastShow({ message: '已收藏' });
      else toastError('收藏失败');
    });
  }

  return (
    <div className={`paper-card ${paper.seenAt ? 'seen' : ''}`}>
      <div className="paper-card-header">
        <span className="paper-title">{paper.title}</span>
        {paper.matchedWords.length > 0 && (
          <span className="paper-match-hint">命中：{paper.matchedWords.join('、')}</span>
        )}
      </div>
      <div className="paper-card-meta">
        <span>{paper.authors.slice(0, 3).join(', ')}{paper.authors.length > 3 ? ' 等' : ''}</span>
        <span className="paper-category">{paper.primaryCategory ?? paper.category}</span>
        {paper.publishedAt ? <span>{formatTime(paper.publishedAt)}</span> : null}
      </div>
      {paper.abstract && (
        <>
          <button className="paper-abstract-toggle" onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起摘要' : '展开摘要'}
          </button>
          {expanded && <p className="paper-abstract">{paper.abstract}</p>}
        </>
      )}
      <div className="paper-card-actions">
        <a href={paper.url} target="_blank" rel="noreferrer" className="paper-link" onClick={markSeen}>
          arXiv 摘要页
        </a>
        <a href={paper.url.replace('/abs/', '/pdf/')} target="_blank" rel="noreferrer" className="paper-link">
          PDF
        </a>
        <button onClick={markSeen}>标记已看</button>
        <button onClick={addFav}>收藏</button>
      </div>
    </div>
  );
}

// ---------- 关注管理 ----------

function WatchesView({ watches }: { watches: WatchDto[] }) {
  const [editing, setEditing] = useState<WatchDto | null | 'new'>(null);
  return (
    <div className="watches-view">
      <div className="watches-header">
        <h3>我的关注</h3>
        <button className="btn-primary" onClick={() => setEditing('new')}>添加关注</button>
      </div>
      {watches.length === 0 && (
        <p className="watches-empty">还没有关注。添加一个分类和关键词，宠物就会帮你盯着 arXiv 更新。</p>
      )}
      {watches.map((w) => (
        <WatchRow key={w.id} watch={w} onEdit={() => setEditing(w)} />
      ))}
      {editing !== null && (
        <WatchEditor initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

function WatchRow({ watch, onEdit }: { watch: WatchDto; onEdit: () => void }) {
  const { show: toastShow, error: toastError } = useToast();
  const { run } = useAction();
  return (
    <div className={`watch-row ${watch.enabled ? '' : 'disabled'}`}>
      <div className="watch-info">
        <span className="watch-name">{watch.name}</span>
        <span className="watch-cats">{watch.categories.join(', ')}</span>
        {watch.includeWords.length > 0 && (
          <span className="watch-words">包含：{watch.includeWords.join(' ')}</span>
        )}
      </div>
      <div className="watch-actions">
        <button onClick={() => void run('paper.watch.update', { id: watch.id, enabled: !watch.enabled, revision: watch.revision })}>
          {watch.enabled ? '停用' : '启用'}
        </button>
        <button onClick={onEdit}>编辑</button>
        <button
          className="btn-danger"
          onClick={() =>
            void run('paper.watch.delete', { id: watch.id, revision: watch.revision }).then((r) => {
              if (r.ok) toastShow({ message: '已删除' });
              else toastError('删除失败');
            })
          }
        >
          删除
        </button>
      </div>
    </div>
  );
}

function WatchEditor({ initial, onClose }: { initial: WatchDto | null; onClose: () => void }) {
  const { error: toastError } = useToast();
  const { run } = useAction();
  const [name, setName] = useState(initial?.name ?? '');
  const [cats, setCats] = useState<string[]>(initial?.categories ?? []);
  const [includes, setIncludes] = useState(initial?.includeWords.join(' ') ?? '');
  const [excludes, setExcludes] = useState(initial?.excludeWords.join(' ') ?? '');
  const [authors, setAuthors] = useState(initial?.authors.join(' ') ?? '');

  function toggleCat(id: string) {
    setCats((prev) => (prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || cats.length === 0) return;
    const input = initial
      ? {
          id: initial.id,
          revision: initial.revision,
          name,
          categories: cats,
          includeWords: includes.split(/\s+/).filter(Boolean),
          excludeWords: excludes.split(/\s+/).filter(Boolean),
          authors: authors.split(/\s+/).filter(Boolean),
        }
      : {
          name,
          categories: cats,
          includeWords: includes.split(/\s+/).filter(Boolean),
          excludeWords: excludes.split(/\s+/).filter(Boolean),
          authors: authors.split(/\s+/).filter(Boolean),
        };
    const r = await run(initial ? 'paper.watch.update' : 'paper.watch.create', input);
    if (r.ok) onClose();
    else toastError('保存失败');
  }

  return (
    <div className="watch-editor-overlay">
      <form className="watch-editor" onSubmit={(e) => void handleSubmit(e)}>
        <h3>{initial ? '编辑关注' : '添加关注'}</h3>
        <label>
          名称
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：RAG 相关" required />
        </label>
        <fieldset>
          <legend>分类（至少选一个）</legend>
          <div className="cat-grid">
            {ARXIV_CATEGORIES.map((c) => (
              <label key={c.id} className="cat-checkbox">
                <input type="checkbox" checked={cats.includes(c.id)} onChange={() => toggleCat(c.id)} />
                {c.label}
              </label>
            ))}
          </div>
        </fieldset>
        <label>
          包含词（空格分隔，全部命中才入选）
          <input value={includes} onChange={(e) => setIncludes(e.target.value)} placeholder="retrieval augmented generation" />
        </label>
        <label>
          排除词（空格分隔，任一命中则排除）
          <input value={excludes} onChange={(e) => setExcludes(e.target.value)} />
        </label>
        <label>
          作者关键词（空格分隔，可选）
          <input value={authors} onChange={(e) => setAuthors(e.target.value)} />
        </label>
        <div className="watch-editor-btns">
          <button type="submit" className="btn-primary" disabled={!name.trim() || cats.length === 0}>
            保存
          </button>
          <button type="button" onClick={onClose}>取消</button>
        </div>
      </form>
    </div>
  );
}

// ---------- 论文提醒设置 ----------

function PaperSettingsView({ settings }: { settings: PaperSettings | null }) {
  const { run, busy } = useAction();
  const { show: toastShow, error: toastError } = useToast();

  async function handleManualCheck() {
    const r = await run('paper.check.run', {});
    if (r.ok) toastShow({ message: '已触发检查，稍后完成' });
    else toastError('触发失败');
  }

  return (
    <div className="paper-settings">
      <h3>论文提醒设置</h3>
      <label className="toggle-row">
        <span>自动检查（每个 arXiv 公告日早上查一次）</span>
        <input
          type="checkbox"
          checked={settings?.enabled ?? false}
          onChange={() => void run('paper.settings.set', { enabled: !(settings?.enabled ?? false) })}
        />
      </label>
      <p className="settings-note">
        arXiv 每周一至周五（美东时间 20:00，约北京时间早上 8～9 点）发布公告。
        开启后宠物会在当天自动检查一次，有匹配的论文才说话。
        匹配全部在本地完成，不使用模型，不产生用量。
      </p>
      <button
        className="btn-primary"
        disabled={busy}
        onClick={() => void handleManualCheck()}
      >
        立即查一次
      </button>
    </div>
  );
}
