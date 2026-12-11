// 卡片的数据：查询（共用缓存）、数据变化后重新查、定时刷新时间、执行命令。

import { useCallback, useEffect, useState } from 'react';
import type { CARD_COMMANDS } from '../../shared/contracts/card-ipc';
import type { DataTopic } from '../../shared/contracts/command';
import { createQueryCache } from '../query-cache';

const queries = createQueryCache({
  query: (name, input) => window.card.query(name, input),
  onChanged: (listener) => window.card.onChanged(listener),
});

/** 卡片的查询：小签和展开的卡片共用一份结果，展开时内容马上就在 */
export function useCardQuery<T>(name: string, topics: readonly DataTopic[]): T | undefined {
  return queries.use<T>(name, {}, topics).data;
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** 执行卡片上的命令；进行中时按钮不可点，避免连点 */
export function useRun(): { busy: boolean; run: (name: (typeof CARD_COMMANDS)[number], input: unknown) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (name: (typeof CARD_COMMANDS)[number], input: unknown) => {
    setBusy(true);
    try {
      const result = await window.card.command(name, input, `card-${crypto.randomUUID()}`);
      if (!result.ok) console.warn(`[card] ${name} failed`, result.errorCode);
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, run };
}
