// 番茄钟。focus_cycles 只管阶段和休息；每一轮专注是一条普通的 focus_sessions 记录，
// 计时、暂停、离线到期、时间跳变、只结算一次都沿用单次专注的规则（focus.ts）。
// 一轮按时结束：自动进入休息（focus.ts 的 advanceCycleAfterRound）；离开期间到期：停在“等你回来”。
// 休息结束：只提醒，由你点“开始”才计时下一轮。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import {
  DEFAULT_POMODORO,
  FOCUS_MAX_MINUTES,
  POMODORO_BREAK_MAX_MINUTES,
  POMODORO_LONG_EVERY_RANGE,
  type PomodoroDto,
  type PomodoroPhase,
  type PomodoroSettings,
} from '../../shared/contracts/focus';
import { CommandError, defineCommand } from '../application/commands';
import { defineQuery } from '../application/queries';
import type { JobHandler } from '../application/scheduler';
import type { Database } from '../storage/database';
import { activeCycleId, activeSession, endRow, findSession, insertSession, stopCycle } from './focus';
import { findTask } from './tasks';

interface CycleRow {
  id: string;
  task_id: string | null;
  status: 'active' | 'stopped';
  phase: PomodoroPhase | null;
  round: number;
  focus_ms: number;
  short_ms: number;
  long_ms: number;
  long_every: number;
  break_due_at: number | null;
  waiting_reason: 'break_over' | 'late' | null;
  started_at: number;
  ended_at: number | null;
  revision: number;
}

const COLUMNS =
  'id, task_id, status, phase, round, focus_ms, short_ms, long_ms, long_every, break_due_at, waiting_reason, started_at, ended_at, revision';
const SETTINGS_KEY = 'pomodoro.settings';

function findCycle(db: Database, id: string): CycleRow | undefined {
  return db.get<CycleRow>(`SELECT ${COLUMNS} FROM focus_cycles WHERE id = ?`, id);
}

function settingsOf(row: CycleRow): PomodoroSettings {
  return {
    focusMinutes: row.focus_ms / 60_000,
    shortMinutes: row.short_ms / 60_000,
    longMinutes: row.long_ms / 60_000,
    longEvery: row.long_every,
  };
}

export function toPomodoroDto(db: Database, row: CycleRow): PomodoroDto {
  const task = row.task_id ? findTask(db, row.task_id) : undefined;
  return {
    id: row.id,
    status: row.status,
    phase: row.phase,
    round: row.round,
    settings: settingsOf(row),
    breakDueAt: row.phase === 'short_break' || row.phase === 'long_break' ? row.break_due_at : null,
    waitingReason: row.phase === 'waiting' ? row.waiting_reason : null,
    task: row.task_id
      ? { id: row.task_id, title: task?.title ?? '（已删除的待办）', status: task?.status ?? 'open', deleted: !task || task.deleted_at !== null }
      : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    revision: row.revision,
  };
}

export function pomodoroDtoById(db: Database, id: string): PomodoroDto | null {
  const row = findCycle(db, id);
  return row ? toPomodoroDto(db, row) : null;
}

/** 上次用的设置（开始前可以改，记住上次的） */
export function readPomodoroSettings(db: Database): PomodoroSettings {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', SETTINGS_KEY);
  if (!row) return { ...DEFAULT_POMODORO };
  const parsed = SettingsSchema.safeParse(JSON.parse(row.value_json));
  return parsed.success ? parsed.data : { ...DEFAULT_POMODORO };
}

function writeSettings(db: Database, settings: PomodoroSettings, now: number): void {
  db.run(
    `INSERT INTO app_settings (key, value_json, schema_version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    SETTINGS_KEY,
    JSON.stringify(settings),
    now,
  );
}

const SettingsSchema = z.object({
  focusMinutes: z.number().int().min(1).max(FOCUS_MAX_MINUTES),
  shortMinutes: z.number().int().min(1).max(POMODORO_BREAK_MAX_MINUTES),
  longMinutes: z.number().int().min(1).max(POMODORO_BREAK_MAX_MINUTES),
  longEvery: z.number().int().min(POMODORO_LONG_EVERY_RANGE[0]).max(POMODORO_LONG_EVERY_RANGE[1]),
});

const Id = z.string().min(1).max(100);

function mustActive(db: Database, id: string): CycleRow {
  const row = findCycle(db, id);
  if (!row) throw new CommandError(CommandErrorCodes.notFound);
  if (row.status !== 'active') throw new CommandError(CommandErrorCodes.invalidState, '番茄钟已经结束了');
  return row;
}

/** 开始一轮专注，循环进入 focus 阶段 */
function beginRound(db: Database, row: CycleRow, round: number, now: number, newId: () => string): void {
  if (row.task_id) {
    const task = findTask(db, row.task_id);
    // 关联的待办被删除后，后面的各轮不再关联
    if (!task || task.deleted_at !== null) db.run('UPDATE focus_cycles SET task_id = NULL WHERE id = ?', row.id);
  }
  const taskId = db.get<{ task_id: string | null }>('SELECT task_id FROM focus_cycles WHERE id = ?', row.id)?.task_id ?? null;
  insertSession(db, { id: newId(), taskId, plannedMs: row.focus_ms, now, cycleId: row.id, roundNo: round });
  db.run(
    `UPDATE focus_cycles SET phase = 'focus', round = ?, break_due_at = NULL, waiting_reason = NULL, revision = revision + 1, updated_at = ?
     WHERE id = ?`,
    round,
    now,
    row.id,
  );
}

export const startPomodoro = defineCommand({
  name: 'pomodoro.start',
  input: SettingsSchema.extend({ taskId: Id.nullable().default(null) }),
  invalidates: ['focus'],
  execute({ db, now, newId }, input): PomodoroDto {
    if (activeCycleId(db)) throw new CommandError(CommandErrorCodes.invalidState, '已经有一个进行中的番茄钟');
    if (activeSession(db)) throw new CommandError(CommandErrorCodes.invalidState, '已经有一个进行中的专注，先结束它');
    if (input.taskId) {
      const task = findTask(db, input.taskId);
      if (!task || task.deleted_at !== null) throw new CommandError(CommandErrorCodes.notFound, '关联的待办不存在');
    }
    const { taskId, ...settings } = input;
    writeSettings(db, settings, now);
    const id = newId();
    db.run(
      `INSERT INTO focus_cycles (id, task_id, status, active_slot, phase, round, focus_ms, short_ms, long_ms, long_every,
         started_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 1, 'focus', 1, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      taskId,
      settings.focusMinutes * 60_000,
      settings.shortMinutes * 60_000,
      settings.longMinutes * 60_000,
      settings.longEvery,
      now,
      now,
      now,
    );
    insertSession(db, { id: newId(), taskId, plannedMs: settings.focusMinutes * 60_000, now, cycleId: id, roundNo: 1 });
    return toPomodoroDto(db, findCycle(db, id) as CycleRow);
  },
});

/**
 * 开始下一轮：休息中（提前结束休息）或等你回来时都可以；专注中不行。
 * revision 用来防止旧气泡上的按钮重复开始（休息结束提醒和沙漏页可能同时点）。
 */
export const nextPomodoroRound = defineCommand({
  name: 'pomodoro.next',
  input: z.object({ id: Id, revision: z.number().int().min(1).optional() }),
  invalidates: ['focus', 'inbox'],
  execute({ db, now, newId }, input): PomodoroDto {
    const row = mustActive(db, input.id);
    if (row.phase === 'focus') {
      // 同一个按钮再点一次：已经在专注了，直接返回当前状态
      if (input.revision !== undefined && input.revision < row.revision) return toPomodoroDto(db, row);
      throw new CommandError(CommandErrorCodes.invalidState, '这一轮还在专注中');
    }
    if (activeSession(db)) throw new CommandError(CommandErrorCodes.invalidState, '已经有一个进行中的专注');
    beginRound(db, row, row.round + 1, now, newId);
    // 休息结束的提醒处理完了
    db.run(
      `UPDATE inbox_items SET status = 'read', read_at = ? WHERE source_type = 'pomodoro' AND source_id = ? AND status = 'unread'`,
      now,
      row.id,
    );
    return toPomodoroDto(db, findCycle(db, row.id) as CycleRow);
  },
});

/** 结束循环：正在进行的那一轮按“提前结束”结算 */
export const stopPomodoro = defineCommand({
  name: 'pomodoro.stop',
  input: z.object({ id: Id }),
  invalidates: ['focus', 'inbox'],
  execute({ db, now }, input): PomodoroDto {
    const row = findCycle(db, input.id);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    if (row.status === 'active') {
      const session = activeSession(db);
      if (session && session.cycle_id === row.id) endRow(db, findSession(db, session.id) ?? session, 'finished', now);
      stopCycle(db, row.id, now);
      db.run(
        `UPDATE inbox_items SET status = 'read', read_at = ? WHERE source_type = 'pomodoro' AND source_id = ? AND status = 'unread'`,
        now,
        row.id,
      );
    }
    return toPomodoroDto(db, findCycle(db, row.id) as CycleRow);
  },
});

export const pomodoroCommands = [startPomodoro, nextPomodoroRound, stopPomodoro];

// ---------- 调度 ----------

/**
 * 休息结束：循环停在“等你开始下一轮”，信箱留一条“休息好了”。每次休息只提醒一次。
 * 休息在应用未运行期间结束的，同样只提醒一次（入信箱，按 24 小时规则决定是否弹出）。
 */
export function settleBreaks(db: Database, now: number, newId: () => string): number {
  const due = db.all<{ id: string }>(
    `SELECT id FROM focus_cycles WHERE status = 'active' AND phase IN ('short_break', 'long_break') AND break_due_at <= ?`,
    now,
  );
  let created = 0;
  for (const { id } of due) {
    db.transaction(() => {
      const row = findCycle(db, id);
      if (!row || row.status !== 'active' || (row.phase !== 'short_break' && row.phase !== 'long_break')) return;
      if ((row.break_due_at ?? Infinity) > now) return;
      db.run(
        `UPDATE focus_cycles SET phase = 'waiting', waiting_reason = 'break_over', revision = revision + 1, updated_at = ? WHERE id = ?`,
        now,
        id,
      );
      // 这一轮“结束、开始休息”的提示被“休息好了”取代：标为已读，气泡里只留下带“开始”按钮的这一条。
      // 这一轮的结果（完成待办、记录进展）仍可以在沙漏的“最近的专注”里处理。
      db.run(
        `UPDATE inbox_items SET status = 'read', read_at = ?
         WHERE category = 'focus' AND status = 'unread' AND source_id IN (SELECT id FROM focus_sessions WHERE cycle_id = ?)`,
        now,
        id,
      );
      // 每一轮之后的休息只有一条提醒：source_revision 用轮次
      created += db.run(
        `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at)
         VALUES (?, 'pomodoro', ?, ?, 'pomodoro_break', 'unread', ?, ?)`,
        newId(),
        id,
        row.round,
        row.break_due_at,
        now,
      ).changes;
    });
  }
  return created;
}

export function pomodoroJob(newId: () => string): JobHandler {
  return {
    kind: 'pomodoro',
    nextDue: (db) =>
      db.get<{ t: number | null }>(
        `SELECT MIN(break_due_at) AS t FROM focus_cycles WHERE status = 'active' AND phase IN ('short_break', 'long_break')`,
      )?.t ?? null,
    run: (db, now) => settleBreaks(db, now, newId),
  };
}

/** 休息中：健康提醒照常（只在专注的那一轮跳过） */
export function activePomodoro(db: Database): PomodoroDto | null {
  const id = activeCycleId(db);
  return id ? pomodoroDtoById(db, id) : null;
}

export function pomodoroBreakText(db: Database, cycleId: string, round: number): string {
  const row = findCycle(db, cycleId);
  if (!row) return '休息结束';
  if (row.status !== 'active') return `第 ${round} 轮后的休息结束了（循环已结束）`;
  return `休息好了，开始第 ${round + 1} 轮？`;
}

export const pomodoroQueries = [
  defineQuery({
    name: 'pomodoro.state',
    input: z.object({}).strict(),
    run: ({ db }): { active: PomodoroDto | null; settings: PomodoroSettings } => ({
      active: activePomodoro(db),
      settings: readPomodoroSettings(db),
    }),
  }),
];
