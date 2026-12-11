// 加关注、改关注：右侧面板里的表单。分类从列表里搜着选，关键词一个一个加（可以是短语）。
// 下面实时预览：按本机最近一次查到的公告，这个关注会命中几篇、最相关的是哪几篇；只在本机算，不联网。

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { UNDO_WINDOW_MS } from '../../shared/contracts/notebook';
import { ARXIV_CATEGORIES, categoryName, type WatchDto } from '../../shared/contracts/papers';
import { useQuery } from './api';
import { Icon } from './icons';
import { useAction } from './useAction';
import { useToast } from './toast';

function dayText(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${m} 月 ${d} 日`;
}

/** 等输入停下来一会儿再预览，打字时不每个字都查一次 */
function useSettled<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  const json = JSON.stringify(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(JSON.parse(json) as T), ms);
    return () => window.clearTimeout(timer);
  }, [json, ms]);
  return settled;
}

export function WatchPanel({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { data: watches } = useQuery('paper.watches', {}, ['papers', 'settings']);
  const watch = id ? watches?.find((w) => w.id === id) : null;
  if (id && !watches) return <p className="empty">正在读取…</p>;
  if (id && !watch) return <p className="empty">这个关注已经删掉了。</p>;
  return <WatchForm key={id ?? 'new'} watch={watch ?? null} first={(watches?.length ?? 0) === 0} onClose={onClose} />;
}

function WatchForm({ watch, first, onClose }: { watch: WatchDto | null; first: boolean; onClose: () => void }) {
  const { run, busy } = useAction();
  const toast = useToast();
  const [name, setName] = useState(watch?.name ?? '');
  const [categories, setCategories] = useState<string[]>(watch?.categories ?? []);
  const [includeWords, setInclude] = useState<string[]>(watch?.includeWords ?? []);
  const [excludeWords, setExclude] = useState<string[]>(watch?.excludeWords ?? []);
  const [authors, setAuthors] = useState<string[]>(watch?.authors ?? []);
  // 输入框里还没按回车的词，保存时一起算上
  const pending = useRef<Record<string, string>>({});

  const draft = useSettled({ name, categories, includeWords, excludeWords, authors, includeReplace: watch?.includeReplace ?? false });

  const withPending = (key: string, list: string[]): string[] => {
    const extra = (pending.current[key] ?? '').trim();
    return extra && !list.includes(extra) ? [...list, extra] : list;
  };

  async function save(): Promise<void> {
    const include = withPending('include', includeWords);
    const input = {
      name: name.trim() || include[0] || categoryName(categories[0] ?? ''),
      categories,
      includeWords: include,
      excludeWords: withPending('exclude', excludeWords),
      authors: withPending('authors', authors),
    };
    const r = watch ? await run('paper.watch.update', { id: watch.id, revision: watch.revision, ...input }) : await run('paper.watch.create', input);
    if (!r.ok) return;
    onClose();
    toast.show({ message: watch ? '改好了' : first ? '关注加好啦，可以打开每天自动查' : '关注加好啦' });
  }

  async function remove(): Promise<void> {
    if (!watch) return;
    const r = await run('paper.watch.delete', { id: watch.id, revision: watch.revision });
    if (!r.ok) return;
    onClose();
    toast.show({
      message: `删掉了“${watch.name}”`,
      durationMs: UNDO_WINDOW_MS,
      action: { label: '撤销', run: () => void run('paper.watch.restore', { id: watch.id }) },
    });
  }

  return (
    <form
      className="watch-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="field">
        <span>名称</span>
        <input value={name} maxLength={60} placeholder="例如“检索增强”；不填就用第一个关键词" onChange={(e) => setName(e.target.value)} />
      </label>

      <CategoryPicker value={categories} onChange={setCategories} />

      <TagField
        label="包含词"
        hint="每个都要在标题或摘要里出现；可以是短语，例如 retrieval augmented generation"
        value={includeWords}
        onChange={setInclude}
        onPending={(text) => (pending.current.include = text)}
      />
      <TagField
        label="排除词（可选）"
        hint="出现任一个就不要"
        value={excludeWords}
        onChange={setExclude}
        onPending={(text) => (pending.current.exclude = text)}
      />
      <TagField
        label="作者（可选）"
        hint="写了的话，作者里至少有一个"
        value={authors}
        onChange={setAuthors}
        onPending={(text) => (pending.current.authors = text)}
        max={80}
      />

      <Preview draft={draft} />

      <div className="watch-form-actions">
        {watch && (
          <>
            <button type="button" disabled={busy} onClick={() => void run('paper.watch.update', { id: watch.id, revision: watch.revision, enabled: !watch.enabled }).then((r) => r.ok && onClose())}>
              {watch.enabled ? '停用' : '启用'}
            </button>
            <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
              删除
            </button>
          </>
        )}
        <span className="paper-item-spacer" />
        <button type="button" onClick={onClose}>
          取消
        </button>
        <button type="submit" className="primary" disabled={busy || categories.length === 0} title={categories.length === 0 ? '先选一个分类' : undefined}>
          {watch ? '保存' : '加上'}
        </button>
      </div>
    </form>
  );
}

function CategoryPicker({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const options = ARXIV_CATEGORIES.filter((c) => !value.includes(c.id)).filter(
    (c) => !q || c.id.toLowerCase().includes(q) || c.name.includes(query.trim()) || c.group.includes(query.trim()),
  );
  const shown = q ? options.slice(0, 12) : options.slice(0, 8);
  const add = (id: string): void => {
    if (value.length >= 10) return;
    onChange([...value, id]);
    setQuery('');
  };

  return (
    <fieldset className="field cat-picker">
      <legend>分类（至少一个）</legend>
      {value.length > 0 && (
        <ul className="tag-list" role="list">
          {value.map((id) => (
            <li key={id} className="tag">
              {categoryName(id)} <span className="tag-id">{id}</span>
              <button type="button" aria-label={`去掉 ${categoryName(id)}`} onClick={() => onChange(value.filter((c) => c !== id))}>
                <Icon name="close" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        type="search"
        value={query}
        placeholder="搜中文名或编号，例如“检索”“cs.IR”“机器人”"
        aria-label="搜分类"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (q && shown[0]) add(shown[0].id);
          }
        }}
      />
      <div className="cat-options" aria-label={q ? '搜到的分类' : '常用分类'}>
        {shown.map((c) => (
          <button key={c.id} type="button" className="chip" onClick={() => add(c.id)}>
            {c.name} <span className="tag-id">{c.id}</span>
          </button>
        ))}
        {q && shown.length === 0 && <span className="meta">没有这个分类；只能选列表里的。</span>}
      </div>
    </fieldset>
  );
}

function TagField({
  label,
  hint,
  value,
  onChange,
  onPending,
  max = 60,
}: {
  label: string;
  hint: string;
  value: string[];
  onChange: (next: string[]) => void;
  onPending: (text: string) => void;
  max?: number;
}) {
  const [text, setText] = useState('');
  const commit = (): void => {
    const word = text.trim().replace(/[,，]$/, '').trim();
    if (word && !value.includes(word) && value.length < 10) onChange([...value, word]);
    setText('');
    onPending('');
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Backspace' && !text && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="field">
      <span>{label}</span>
      <div className="tag-input">
        {value.map((word) => (
          <span key={word} className="tag">
            {word}
            <button type="button" aria-label={`去掉 ${word}`} onClick={() => onChange(value.filter((w) => w !== word))}>
              <Icon name="close" />
            </button>
          </span>
        ))}
        <input
          value={text}
          maxLength={max}
          aria-label={label}
          placeholder={value.length === 0 ? '输入后按回车' : ''}
          onChange={(e) => {
            setText(e.target.value);
            onPending(e.target.value);
          }}
          onKeyDown={onKey}
          onBlur={commit}
        />
      </div>
      <span className="field-hint">{hint}</span>
    </div>
  );
}

function Preview({
  draft,
}: {
  draft: { name: string; categories: string[]; includeWords: string[]; excludeWords: string[]; authors: string[]; includeReplace: boolean };
}) {
  const { data } = useQuery('paper.watch.preview', draft, ['papers']);
  let body;
  if (draft.categories.length === 0) body = <p className="meta">选了分类就能看到会命中哪些。</p>;
  else if (!data) body = <p className="meta">正在算…</p>;
  else if (!data.announceDate) body = <p className="meta">本机还没查到过公告，下次查时才知道会命中哪些。</p>;
  else
    body = (
      <>
        <p className="watch-preview-line">
          按 {dayText(data.announceDate)}的公告，选中的分类共 {data.total} 篇，会命中 <b>{data.matched}</b> 篇
          {data.matched === 0 && draft.includeWords.length > 0 ? '。试试少一个词，或者换个说法' : ''}
          {data.matched > 60 ? '。有点多，可以再加一个词' : ''}
        </p>
        {data.top.length > 0 && (
          <ol className="watch-preview-list">
            {data.top.map((t) => (
              <li key={t.arxivId}>
                <span className="watch-preview-title">{t.title}</span>
                <span className="meta">{t.why}</span>
              </li>
            ))}
          </ol>
        )}
        {data.unchecked.length > 0 && <p className="meta">{data.unchecked.map(categoryName).join('、')}这一天还没查过，下次查时才有。</p>}
      </>
    );
  return (
    <section className="watch-preview" aria-label="预览" aria-live="polite">
      <h4>预览</h4>
      {body}
    </section>
  );
}
