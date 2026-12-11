// 收藏夹：展示所有收藏，支持搜索、加备注、删除。

import { useState } from 'react';
import type { FavoriteDto } from '../../shared/contracts/papers';
import { useQuery } from './api';
import { Icon } from './icons';
import { useAction } from './useAction';
import { useToast } from './toast';

export function FavoritesView() {
  const [query, setQuery] = useState('');
  const { data: favorites } = useQuery('favorites.list', { query }, ['papers', 'reading']);

  return (
    <div className="favorites-view">
      <label className="papers-search favorites-search">
        <Icon name="search" />
        <input type="search" value={query} aria-label="搜收藏" onChange={(e) => setQuery(e.target.value)} placeholder="搜标题、备注、标签" />
      </label>
      {(favorites ?? []).length === 0 && (
        <p className="favorites-empty">
          {query
            ? '没有匹配的收藏。'
            : '还没有收藏。在论文页或阅读页点"收藏"，或者对宠物说"把这个收藏起来"。'}
        </p>
      )}
      {(favorites ?? []).map((fav) => (
        <FavoriteRow key={fav.id} fav={fav} />
      ))}
    </div>
  );
}

function FavoriteRow({ fav }: { fav: FavoriteDto }) {
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(fav.note);
  const { show: toastShow, error: toastError } = useToast();
  const { run } = useAction();
  const KIND_TEXT: Record<FavoriteDto['kind'], string> = {
    paper: '论文',
    reading_item: '阅读',
    reading_point: '要点',
    text: '文字',
    link: '链接',
  };

  function open() {
    void window.nest.reading({ action: 'openFavorite', id: fav.id }).then((r) => {
      if (!r.ok) toastError(r.message);
    });
  }

  const KIND_ICON: Record<FavoriteDto['kind'], string> = {
    paper: '📄',
    reading_item: '📚',
    reading_point: '💡',
    text: '📝',
    link: '🔗',
  };

  function handleDelete() {
    void run('favorite.delete', { id: fav.id }).then((r) => {
      if (r.ok) toastShow({ message: '已删除' });
      else toastError('删除失败');
    });
  }

  function handleSaveNote() {
    void run('favorite.update', { id: fav.id, note }).then((r) => {
      if (r.ok) setEditing(false);
      else toastError('保存失败');
    });
  }

  return (
    <div className="fav-row">
      <span className="fav-kind-icon" aria-hidden="true">{KIND_ICON[fav.kind]}</span>
      <div className="fav-body">
        <div className="fav-label">
          {fav.url || fav.kind === 'paper' ? (
            <button type="button" className="fav-open" title="在浏览器里打开" onClick={open}>
              {fav.refLabel}
            </button>
          ) : (
            <span>{fav.refLabel}</span>
          )}
          <span className="fav-kind">{KIND_TEXT[fav.kind]}</span>
        </div>
        {fav.tags.length > 0 && (
          <div className="fav-tags">
            {fav.tags.map((t) => (
              <span key={t} className="fav-tag">{t}</span>
            ))}
          </div>
        )}
        {editing ? (
          <div className="fav-note-editor">
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
            <div className="fav-note-actions">
              <button className="btn-primary" onClick={handleSaveNote}>保存</button>
              <button onClick={() => { setNote(fav.note); setEditing(false); }}>取消</button>
            </div>
          </div>
        ) : (
          fav.note && <p className="fav-note">{fav.note}</p>
        )}
      </div>
      <div className="fav-actions">
        <button onClick={() => setEditing(!editing)}>{editing ? '取消' : '备注'}</button>
        <button className="btn-danger" onClick={handleDelete}>删除</button>
      </div>
    </div>
  );
}
