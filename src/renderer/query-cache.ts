// 渲染层查询的共享缓存：同一个查询（名字 + 输入）在一个窗口里只有一份结果、同时只发一次请求。
// 组件挂上时先用上一次的结果画出来（展开卡片、切换页面不再先闪一下“正在加载”），同时照常再查一次；
// 结果和上一次一样时不通知组件，不重新渲染。数据变化通知到达时，只重新查有人在用的那几个。

import { useCallback, useEffect, useReducer } from 'react';
import type { DataTopic } from '../shared/contracts/command';

interface Entry {
  name: string;
  input: unknown;
  data: unknown;
  /** 上一次结果的 JSON：比较是否真的变了 */
  json: string | undefined;
  error: string | null;
  topics: Set<string>;
  listeners: Set<() => void>;
  /** 每次请求加一；只采用最新一次请求的结果（请求期间数据又变了，旧结果作废） */
  ticket: number;
  loading: boolean;
}

/** 没人在用的结果最多留这么多份（例如搜索框每次输入都是一个新查询） */
const KEEP_UNUSED = 60;

export interface QueryCache {
  use<T>(name: string, input: unknown, topics: readonly DataTopic[]): { data: T | undefined; error: string | null; reload: () => void };
  /** 不经过 React 的部分（便于测试）：拿到某个查询的当前结果、挂上 / 取下一个使用者、重新查 */
  read(name: string, input: unknown): { data: unknown; error: string | null } | undefined;
  attach(name: string, input: unknown, topics: readonly DataTopic[], listener: () => void): () => void;
  reload(name: string, input: unknown): void;
}

export function createQueryCache(transport: {
  query(name: string, input: unknown): Promise<unknown>;
  onChanged(listener: (topics: DataTopic[]) => void): () => void;
}): QueryCache {
  const cache = new Map<string, Entry>();
  let watching = false;

  const notify = (entry: Entry): void => {
    for (const listener of entry.listeners) listener();
  };

  const load = (entry: Entry): void => {
    const ticket = ++entry.ticket;
    entry.loading = true;
    transport.query(entry.name, entry.input).then(
      (result) => {
        if (ticket !== entry.ticket) return;
        entry.loading = false;
        const json = JSON.stringify(result);
        if (json === entry.json && entry.error === null) return;
        entry.data = result;
        entry.json = json;
        entry.error = null;
        notify(entry);
      },
      () => {
        if (ticket !== entry.ticket) return;
        entry.loading = false;
        entry.error = '读取失败';
        notify(entry);
      },
    );
  };

  const watch = (): void => {
    if (watching) return;
    watching = true;
    transport.onChanged((changed) => {
      for (const entry of cache.values()) {
        if (!changed.some((topic) => entry.topics.has(topic))) continue;
        if (entry.listeners.size > 0) load(entry);
        else {
          // 没人在用：下次用到时先给旧结果、再重新查（挂上时本来就会查）；作废正在进行的请求
          entry.ticket++;
          entry.loading = false;
        }
      }
    });
  };

  const entryFor = (name: string, inputKey: string): Entry => {
    const key = `${name}\u0000${inputKey}`;
    let entry = cache.get(key);
    if (entry) {
      // 最近用过的排到后面，清理时先清最久没用的
      cache.delete(key);
      cache.set(key, entry);
      return entry;
    }
    entry = { name, input: JSON.parse(inputKey) as unknown, data: undefined, json: undefined, error: null, topics: new Set(), listeners: new Set(), ticket: 0, loading: false };
    cache.set(key, entry);
    let unused = [...cache.values()].filter((e) => e.listeners.size === 0).length;
    for (const [k, e] of cache) {
      if (unused <= KEEP_UNUSED) break;
      if (e.listeners.size === 0 && e !== entry) {
        cache.delete(k);
        unused--;
      }
    }
    return entry;
  };

  const keyOf = (input: unknown): string => JSON.stringify(input ?? {});

  const attach = (name: string, input: unknown, topics: readonly DataTopic[], listener: () => void): (() => void) => {
    const entry = entryFor(name, keyOf(input));
    for (const topic of topics) entry.topics.add(topic);
    entry.listeners.add(listener);
    watch();
    // 已经有别的使用者刚发出同一个请求就不再发
    if (!entry.loading) load(entry);
    return () => {
      entry.listeners.delete(listener);
    };
  };

  return {
    read(name, input) {
      const entry = cache.get(`${name}\u0000${keyOf(input)}`);
      return entry ? { data: entry.data, error: entry.error } : undefined;
    },
    attach,
    reload(name, input) {
      load(entryFor(name, keyOf(input)));
    },
    use<T>(name: string, input: unknown, topics: readonly DataTopic[]) {
      const inputKey = keyOf(input);
      const topicKey = topics.join(',');
      const entry = entryFor(name, inputKey);
      const [, rerender] = useReducer((n: number) => n + 1, 0);

      useEffect(
        () => attach(name, JSON.parse(inputKey) as unknown, topicKey.split(',').filter(Boolean) as DataTopic[], rerender),
        [name, inputKey, topicKey],
      );

      const reload = useCallback(() => load(entryFor(name, inputKey)), [name, inputKey]);
      return { data: entry.data as T | undefined, error: entry.error, reload };
    },
  };
}
