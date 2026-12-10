// 模型用量与花费：每次模型请求记录用量（服务返回值优先，否则按字数估算）；
// 显示今天和本月的用量；填写单价后估算花费；每日上限超过后暂停发送，当天可以临时放开。
// 只记数量，不含聊天内容。

import { z } from 'zod';
import {
  DEFAULT_USAGE_SETTINGS,
  type UsageSettings,
  type UsageSource,
  type UsageSummary,
  type UsageTotals,
} from '../../shared/contracts/usage';
import { defineCommand } from '../application/commands';
import { defineQuery } from '../application/queries';
import type { Database } from '../storage/database';
import { localDate } from './brief';

const SETTINGS_KEY = 'usage.settings';
const LIFTED_KEY = 'usage.liftedDate';

/**
 * 估算 token 数：中日韩文字约 1.25 字一个 token，其他文字约 4 个字符一个 token。
 * 只是估算，界面会标注。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[　-鿿가-힯＀-￯]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk / 1.25 + other / 4);
}

function readJson<T>(db: Database, key: string): T | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', key);
  try {
    return row ? (JSON.parse(row.value_json) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(db: Database, key: string, value: unknown, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    key,
    JSON.stringify(value),
    now,
  );
}

export function readUsageSettings(db: Database): UsageSettings {
  return { ...DEFAULT_USAGE_SETTINGS, ...(readJson<UsageSettings>(db, SETTINGS_KEY) ?? {}) };
}

export interface UsageRecord {
  source: UsageSource;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
}

export function recordUsage(db: Database, record: UsageRecord, now: number, timeZone: string, newId: () => string): void {
  db.run(
    `INSERT INTO model_usage (id, local_date, source, model, prompt_tokens, completion_tokens, estimated, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    localDate(now, timeZone),
    record.source,
    record.model?.slice(0, 200) ?? null,
    Math.max(0, Math.round(record.promptTokens)),
    Math.max(0, Math.round(record.completionTokens)),
    record.estimated ? 1 : 0,
    now,
  );
}

function totals(db: Database, where: string, ...params: string[]): UsageTotals {
  const row = db.get<{ p: number | null; c: number | null; n: number; e: number | null }>(
    `SELECT SUM(prompt_tokens) AS p, SUM(completion_tokens) AS c, COUNT(*) AS n, MAX(estimated) AS e FROM model_usage WHERE ${where}`,
    ...params,
  );
  const promptTokens = row?.p ?? 0;
  const completionTokens = row?.c ?? 0;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, requests: row?.n ?? 0, estimated: (row?.e ?? 0) === 1 };
}

function cost(t: UsageTotals, s: UsageSettings): number | null {
  if (s.priceInputPerM === null && s.priceOutputPerM === null) return null;
  return (t.promptTokens * (s.priceInputPerM ?? 0) + t.completionTokens * (s.priceOutputPerM ?? 0)) / 1_000_000;
}

export function usageSummary(db: Database, now: number, timeZone: string): UsageSummary {
  const today = localDate(now, timeZone);
  const settings = readUsageSettings(db);
  const t = totals(db, 'local_date = ?', today);
  const m = totals(db, 'local_date LIKE ?', `${today.slice(0, 7)}-%`);
  const lifted = readJson<string>(db, LIFTED_KEY) === today;
  return {
    today: t,
    month: m,
    settings,
    costToday: cost(t, settings),
    costMonth: cost(m, settings),
    limitReached: settings.dailyLimitTokens !== null && t.totalTokens >= settings.dailyLimitTokens,
    liftedToday: lifted,
  };
}

/** 发送前检查：超过每日上限且今天没有临时放开时不发送 */
export function usageAllowed(db: Database, now: number, timeZone: string): boolean {
  const s = usageSummary(db, now, timeZone);
  return !s.limitReached || s.liftedToday;
}

const Price = z.number().min(0).max(10_000).nullable();

export const setUsageSettings = defineCommand({
  name: 'usage.setSettings',
  input: z.object({
    dailyLimitTokens: z.number().int().min(1000).max(100_000_000).nullable(),
    priceInputPerM: Price,
    priceOutputPerM: Price,
  }),
  invalidates: ['settings'],
  execute({ db, now }, input): UsageSettings {
    writeJson(db, SETTINGS_KEY, input, now);
    return readUsageSettings(db);
  },
});

/** 今天临时放开上限 */
export const liftUsageToday = defineCommand({
  name: 'usage.liftToday',
  input: z.object({ timeZone: z.string().min(1).max(64) }),
  invalidates: ['settings'],
  execute({ db, now }, input): { liftedDate: string } {
    const date = localDate(now, input.timeZone);
    writeJson(db, LIFTED_KEY, date, now);
    return { liftedDate: date };
  },
});

export const usageCommands = [setUsageSettings, liftUsageToday];

export const usageQueries = [
  defineQuery({
    name: 'usage.summary',
    input: z.object({ timeZone: z.string().min(1).max(64) }),
    run: ({ db, now }, input): UsageSummary => usageSummary(db, now, input.timeZone),
  }),
];
