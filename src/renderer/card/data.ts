// 卡片的数据：查询、数据变化后重新查、定时刷新时间、执行命令。

import { useCallback, useEffect, useState } from 'react';
import type { CARD_COMMANDS } from '../../shared/contracts/card-ipc';
import type { DataTopic } from '../../shared/contracts/command';

export function useCardQuery<T>(name: string, topics: readonly DataTopic[]): T | undefined {
  const [data, setData] = useState<T>();
  const key = topics.join(',');
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      window.card.query<T>(name, {}).then(
        (next) => {
          if (alive) setData(next);
        },
        (error: unknown) => console.warn(`[card] ${name} failed`, error),
      );
    };
    load();
    const off = window.card.onChanged((changed) => {
      if (changed.some((t) => key.split(',').includes(t))) load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [name, key]);
  return data;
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
