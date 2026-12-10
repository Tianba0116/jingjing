// 健康提醒：喝水、起来活动、远眺护眼。默认全部关闭；基于重复提醒的“时段内每隔 N 分钟”规则。
// 离开期间不累积、专注和安静时跳过，在 reminders.materializeDue 里处理（HEALTH_GRACE_MS、healthAllowed）。

import { z } from 'zod';
import { HEALTH_KINDS, HEALTH_LABELS, type HealthDto, type HealthKind } from '../../shared/contracts/health';
import { describeRule, nextOccurrence, type RecurrenceRule } from '../../shared/contracts/recurrence';
import { CommandError, defineCommand } from '../application/commands';
import { CommandErrorCodes } from '../../shared/contracts/command';
import { defineQuery } from '../application/queries';
import type { Database } from '../storage/database';

interface HealthRow {
  id: string;
  status: string;
  due_at: number;
  recurrence_json: string | null;
  time_zone: string;
}

const categoryOf = (kind: HealthKind): string => `health:${kind}`;

function find(db: Database, kind: HealthKind): HealthRow | undefined {
  return db.get<HealthRow>(
    `SELECT id, status, due_at, recurrence_json, time_zone FROM scheduled_actions
     WHERE category = ? AND recurrence_json IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    categoryOf(kind),
  );
}

const DEFAULTS: Record<HealthKind, { everyMinutes: number }> = {
  water: { everyMinutes: 90 },
  move: { everyMinutes: 60 },
  eyes: { everyMinutes: 45 },
};

function toDto(db: Database, kind: HealthKind): HealthDto {
  const row = find(db, kind);
  const rule = row?.recurrence_json ? (JSON.parse(row.recurrence_json) as RecurrenceRule) : null;
  const enabled = !!row && row.status === 'scheduled';
  return {
    kind,
    label: HEALTH_LABELS[kind],
    enabled,
    everyMinutes: rule?.everyMinutes ?? DEFAULTS[kind].everyMinutes,
    windowStart: rule?.windowStart ?? 9 * 60,
    windowEnd: rule?.windowEnd ?? 18 * 60,
    weekdaysOnly: rule?.weekdaysOnly ?? true,
    nextAt: enabled ? (row?.due_at ?? null) : null,
    ruleText: rule ? describeRule(rule) : null,
  };
}

const HealthInput = z.object({
  kind: z.enum(HEALTH_KINDS),
  enabled: z.boolean(),
  everyMinutes: z.number().int().min(30).max(240),
  windowStart: z.number().int().min(0).max(23 * 60),
  windowEnd: z.number().int().min(60).max(23 * 60 + 59),
  weekdaysOnly: z.boolean(),
  timeZone: z.string().min(1).max(64),
});

/** 开启、关闭或修改一种健康提醒：关闭时停止重复；开启或修改时从现在起按新规则计算下一次 */
export const setHealth = defineCommand({
  name: 'health.set',
  input: HealthInput.refine((v) => v.windowStart < v.windowEnd, { message: '开始时间要早于结束时间' }),
  invalidates: ['reminders'],
  execute({ db, now, newId }, input): HealthDto {
    const existing = find(db, input.kind);
    if (existing?.status === 'scheduled') {
      db.run(
        `UPDATE scheduled_actions SET status = 'cancelled', cancel_reason = 'user', revision = revision + 1, updated_at = ? WHERE id = ?`,
        now,
        existing.id,
      );
    }
    if (input.enabled) {
      const rule: RecurrenceRule = {
        kind: 'interval',
        hour: 0,
        minute: 0,
        everyMinutes: input.everyMinutes,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        weekdaysOnly: input.weekdaysOnly,
      };
      const next = nextOccurrence(rule, now, input.timeZone);
      if (next === null) throw new CommandError(CommandErrorCodes.invalidInput, '按这个设置不会提醒');
      db.run(
        `INSERT INTO scheduled_actions (id, kind, content, due_at, time_zone, status, recurrence_json, anchor_at, category,
           revision, source_type, created_at, updated_at)
         VALUES (?, 'reminder', ?, ?, ?, 'scheduled', ?, ?, ?, 1, 'ui', ?, ?)`,
        newId(),
        HEALTH_LABELS[input.kind],
        next,
        input.timeZone,
        JSON.stringify(rule),
        next,
        categoryOf(input.kind),
        now,
        now,
      );
    }
    return toDto(db, input.kind);
  },
});

/**
 * “起来活动”：电脑空闲超过间隔的一半后，用户回来时重新计时，
 * 下一次改为从现在起一个间隔之后（仍在生效时段内）。返回是否调整了。
 */
export function resetMoveAfterIdle(db: Database, now: number, idleMs: number): boolean {
  const row = find(db, 'move');
  if (!row || row.status !== 'scheduled' || !row.recurrence_json) return false;
  const rule = JSON.parse(row.recurrence_json) as RecurrenceRule;
  const every = (rule.everyMinutes ?? 60) * 60_000;
  if (idleMs < every / 2) return false;
  // 以“现在 + 间隔”为准，取规则上不早于它的时刻
  const next = nextOccurrence(rule, now + every - 60_000, row.time_zone);
  if (next === null || next === row.due_at) return false;
  db.run(`UPDATE scheduled_actions SET due_at = ?, anchor_at = ?, updated_at = ? WHERE id = ?`, next, next, now, row.id);
  return true;
}

export const healthCommands = [setHealth];

export const healthQueries = [
  defineQuery({
    name: 'health.list',
    input: z.object({}).strict(),
    run: ({ db }): HealthDto[] => HEALTH_KINDS.map((kind) => toDto(db, kind)),
  }),
];
