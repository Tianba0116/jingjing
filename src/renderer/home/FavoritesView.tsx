// 收藏夹：展示所有收藏，支持搜索、加备注、删除。

import { useState } from 'react';
import type { FavoriteDto } from '../../shared/contracts/papers';
import { useQuery } from './api';
import { useAction } from './useAction';
import { useToast } from './toast';

export function FavoritesView() {
  const [query, setQuery] = useState('');
  const { data: favorites } = useQuery('favorites.list', { query }, ['papers', 'reading']);

  return (
    <div className="favorites-view">
      <div className="favorites-header">
        <h3>收藏</h3>
        <input
          className="favorites-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索收藏…"
        />
      </div>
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
      <span className="fav-kind-icon" title={fav.kind}>{KIND_ICON[fav.kind]}</span>
      <div className="fav-body">
        <div className="fav-label">
          {fav.url ? (
            <a href={fav.url} target="_blank" rel="noreferrer">{fav.refLabel}</a>
          ) : (
            <span>{fav.refLabel}</span>
          )}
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
