// 渲染层查询的共享缓存：同一个查询只发一次、先给上一次的结果、变了才通知、只重查有人在用的。

import { describe, expect, it, vi } from 'vitest';
import type { DataTopic } from '../../src/shared/contracts/command';
import { createQueryCache } from '../../src/renderer/query-cache';

function setup() {
  const pending: Array<{ name: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  let changed: ((topics: DataTopic[]) => void) | null = null;
  const query = vi.fn((name: string) => new Promise((resolve, reject) => pending.push({ name, resolve, reject })));
  const cache = createQueryCache({
    query,
    onChanged: (listener) => {
      changed = listener;
      return () => undefined;
    },
  });
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const answer = async (value: unknown, index = pending.length - 1): Promise<void> => {
    pending[index]!.resolve(value);
    await flush();
  };
  return { cache, query, pending, answer, flush, change: (topics: DataTopic[]) => changed?.(topics) };
}

describe('渲染层查询缓存', () => {
  it('同一个查询同时有几个使用者：只发一次请求，结果都拿到', async () => {
    const { cache, query, answer } = setup();
    const a = vi.fn();
    const b = vi.fn();
    cache.attach('notebook.tasks', {}, ['tasks'], a);
    cache.attach('notebook.tasks', {}, ['tasks'], b);
    expect(query).toHaveBeenCalledTimes(1);
    await answer([1]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(cache.read('notebook.tasks', {})?.data).toEqual([1]);
  });

  it('再挂上时先有上一次的结果，同时照常再查；结果没变不通知', async () => {
    const { cache, query, answer } = setup();
    const detach = cache.attach('paper.card', {}, ['papers'], () => undefined);
    await answer({ n: 1 });
    detach();
    const again = vi.fn();
    cache.attach('paper.card', {}, ['papers'], again);
    expect(cache.read('paper.card', {})?.data).toEqual({ n: 1 });
    expect(query).toHaveBeenCalledTimes(2);
    await answer({ n: 1 });
    expect(again).not.toHaveBeenCalled();
    cache.reload('paper.card', {});
    await answer({ n: 2 });
    expect(again).toHaveBeenCalledTimes(1);
    expect(cache.read('paper.card', {})?.data).toEqual({ n: 2 });
  });

  it('数据变化：只重查有人在用、关心这个主题的', async () => {
    const { cache, query, answer, change } = setup();
    const off = cache.attach('reminders.list', {}, ['reminders'], () => undefined);
    await answer('r');
    cache.attach('notebook.tasks', {}, ['tasks'], () => undefined);
    await answer('t');
    off();
    query.mockClear();
    change(['reminders']);
    expect(query).not.toHaveBeenCalled();
    change(['tasks']);
    expect(query.mock.calls.map((c) => c[0])).toEqual(['notebook.tasks']);
  });

  it('请求期间数据又变了：旧结果作废，用新的', async () => {
    const { cache, answer, change, pending } = setup();
    cache.attach('inbox.list', {}, ['inbox'], () => undefined);
    change(['inbox']);
    expect(pending).toHaveLength(2);
    await answer('new', 1);
    await answer('old', 0);
    expect(cache.read('inbox.list', {})?.data).toBe('new');
  });

  it('输入不同是不同的查询；读失败时给出错误，下次成功清掉', async () => {
    const { cache, answer, pending, flush } = setup();
    cache.attach('reading.list', { query: 'a' }, ['reading'], () => undefined);
    cache.attach('reading.list', { query: 'b' }, ['reading'], () => undefined);
    expect(pending).toHaveLength(2);
    pending[0]!.reject(new Error('x'));
    await flush();
    expect(cache.read('reading.list', { query: 'a' })?.error).toBe('读取失败');
    cache.reload('reading.list', { query: 'a' });
    await answer(['ok']);
    expect(cache.read('reading.list', { query: 'a' })).toEqual({ data: ['ok'], error: null });
  });
});
