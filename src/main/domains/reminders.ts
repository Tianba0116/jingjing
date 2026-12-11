// 提醒（一次性与重复）与信箱。
// scheduled_actions 是提醒的唯一真相；inbox_items 是到期后可回看的卡片；
// 弹出气泡（shown_at）与入箱分开记录。重复提醒每次到期单独入箱，再按规则推进到下一次。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import { FOLLOW_UP_PURPOSE_MAX } from '../../shared/contracts/memory';
import {
  countOccurrences,
  describeRule,
  nextOccurrence,
  validateRule,
  type RecurrenceRule,
} from '../../shared/contracts/recurrence';
import { formatTime } from '../../shared/format-time';
import {
  MISSED_POPUP_WINDOW_MS,
  REMINDER_CONTENT_MAX,
  SNOOZE_OPTIONS_MINUTES,
  type BubbleItem,
  type InboxItemDto,
  type ReminderDto,
  type ReminderStatus,
} from '../../shared/contracts/reminders';
import {
  CommandError,
  defineCommand,
  requireExplicit,
  requireRevision,
  sourceMessageId,
  sourceTypeOf,
  type ToolPrepareContext,
  type ToolPrepareResult,
} from '../application/commands';
import { detectRecurrence, formatInZone, resolveRecurrence, resolveTime, TimeSpec } from '../application/time-resolver';
import { defineQuery } from '../application/queries';
import type { JobHandler } from '../application/scheduler';
import type { Database } from '../storage/database';
import { findTask } from './tasks';
import { findTopic } from './topics';
import { briefLines, briefSummaryText } from './brief';
import { focusDtoById, focusNotice } from './focus';
import { pomodoroBreakText, pomodoroDtoById } from './pomodoro';
import { reviewDto, reviewTitle } from './review';
import { readingInboxText, readingItemDto } from './reading';
import { paperInbox } from './paper-digest';
import { companionInbox } from './proactive';
import { breakAfterRound } from '../../shared/contracts/focus';

interface ActionRow {
  id: string;
  kind: 'reminder' | 'follow_up';
  content: string;
  due_at: number;
  time_zone: string;
  target_type: string | null;
  target_id: string | null;
  status: ReminderStatus;
  cancel_reason: string | null;
  stop_policy: 'on_target_closed' | 'none';
  /** 重复规则；一次性提醒为 null */
  recurrence_json: string | null;
  /** 这一次对应的规则时刻（“只改这一次”后 due_at 会与它不同） */
  anchor_at: number | null;
  occurrence_count: number;
  /** 健康提醒的类别，例如 health:water */
  category: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface InboxRow {
  id: string;
  category: InboxItemDto['category'];
  source_id: string;
  source_revision: number;
  status: InboxItemDto['status'];
  due_at: number | null;
  created_at: number;
  read_at: number | null;
  missed_count?: number | null;
}

const ACTION_COLUMNS =
  'id, kind, content, due_at, time_zone, target_type, target_id, status, cancel_reason, stop_policy, recurrence_json, anchor_at, occurrence_count, category, revision, created_at, updated_at';

export function parseRule(json: string | null): RecurrenceRule | null {
  if (!json) return null;
  try {
    const parsed = RecurrenceSchema.safeParse(JSON.parse(json));
    return parsed.success ? (parsed.data as RecurrenceRule) : null;
  } catch {
    return null;
  }
}

/** 重复规则的输入校验 */
export const RecurrenceSchema = z
  .object({
    kind: z.enum(['daily', 'weekdays', 'weekly', 'monthly', 'interval']),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
    monthDay: z.number().int().min(1).max(31).optional(),
    everyMinutes: z.number().int().optional(),
    windowStart: z.number().int().min(0).max(1439).optional(),
    windowEnd: z.number().int().min(0).max(1439).optional(),
    weekdaysOnly: z.boolean().optional(),
    until: z.number().int().positive().nullable().optional(),
    count: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .superRefine((rule, ctx) => {
    const problem = validateRule(rule as RecurrenceRule);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** 提醒和约定跟进都是计划：改期、推迟、取消共用 */
export function findReminder(db: Database, id: string): ActionRow | undefined {
  return db.get<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM scheduled_actions WHERE id = ?`, id);
}

export function toReminderDto(db: Database, row: ActionRow): ReminderDto {
  let task: ReminderDto['task'] = null;
  if (row.target_type === 'task' && row.target_id) {
    const t = findTask(db, row.target_id);
    task = t ? { id: t.id, title: t.title, deleted: t.deleted_at !== null } : null;
  }
  let topic: ReminderDto['topic'] = null;
  if (row.target_type === 'topic' && row.target_id) {
    const t = findTopic(db, row.target_id);
    topic = { id: row.target_id, title: t?.title ?? '（已删除的事项）', gone: !t || t.forgotten_at !== null };
  }
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    dueAt: row.due_at,
    timeZone: row.time_zone,
    status: row.status,
    cancelReason: row.cancel_reason,
    task,
    topic,
    stopPolicy: row.stop_policy,
    recurrence: (() => {
      const rule = parseRule(row.recurrence_json);
      return rule ? { rule, text: describeRule(rule) } : null;
    })(),
    occurrenceCount: row.occurrence_count,
    category: row.category,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mustLoad(db: Database, id: string): ReminderDto {
  const row = findReminder(db, id);
  if (!row) throw new CommandError(CommandErrorCodes.notFound);
  return toReminderDto(db, row);
}

/** 不静默创建立即到期的提醒 */
function requireFuture(dueAt: number, now: number): void {
  if (dueAt <= now) throw new CommandError(CommandErrorCodes.pastTime, '这个时间已经过去了，请选择以后的时间');
}

/** 旧版本的未读卡片失效：改期、推迟、取消后，旧卡片不再有可执行按钮 */
function invalidateInbox(db: Database, reminderId: string, now: number): void {
  db.run(
    `UPDATE inbox_items SET status = 'invalidated', invalidated_at = ?
     WHERE source_type = 'reminder' AND source_id = ? AND status = 'unread'`,
    now,
    reminderId,
  );
}

const Id = z.string().min(1).max(100);
const DueAt = z.number().int().positive();
const TimeZone = z.string().min(1).max(64);

/** 模型看到的参数：时间只填语义结构，由本地换算 */
const ReminderToolArgs = z.object({
  content: z.string().trim().max(REMINDER_CONTENT_MAX).describe('要提醒的事，用用户的原话，例如“改简历”；用户没说就留空'),
  when: TimeSpec.describe('用户说的时间，只填语义字段，不要自己算日期'),
  onceOnly: z.boolean().nullish().describe('用户明确只要提醒一次（例如超出支持范围、同意只设置下一次）时填 true'),
});

function prepareReminder(raw: unknown, ctx: ToolPrepareContext): ToolPrepareResult {
  const args = raw as z.output<typeof ReminderToolArgs>;
  const partial = { ...args };
  if (!args.content) {
    return { kind: 'needs_input', missing: ['content'], question: '要提醒你做什么呢？', partial };
  }
  return prepareTimed(
    args.when,
    args.onceOnly ?? false,
    ctx,
    partial,
    `几点提醒你“${args.content}”呢？`,
    (dueAt, recurrence) => ({
      content: args.content,
      dueAt,
      timeZone: ctx.timeZone,
      taskId: null,
      recurrence: recurrence ?? null,
    }),
    { allowRecurrence: true },
  );
}

/**
 * 带时间的工具共用：本地换算时间，处理缺时刻、时间已过、重复表达。
 * 模型漏填重复表达时，本地规则仍然拦住。
 */
export function prepareTimed(
  rawWhen: z.output<typeof TimeSpec>,
  onceOnly: boolean,
  ctx: ToolPrepareContext,
  partialArgs: Record<string, unknown>,
  askTime: string,
  input: (dueAt: number, recurrence?: RecurrenceRule) => unknown,
  options: { allowRecurrence?: boolean } = {},
): ToolPrepareResult {
  const recurrence = onceOnly ? null : (rawWhen.recurrence ?? detectRecurrence(ctx.userText));
  const when = { ...rawWhen, recurrence };
  const partial = { ...partialArgs, when };
  const flags = onceOnly ? { onceOnly: true } : {};

  // 重复提醒
  if (recurrence && options.allowRecurrence) {
    const r = resolveRecurrence(recurrence, when, ctx.baseTime, ctx.timeZone, ctx.userText);
    if (r.ok) return { kind: 'ready', input: input(r.firstDueAt, r.rule), flags: { recurring: true } };
    switch (r.reason) {
      case 'MISSING_TIME':
        return { kind: 'needs_input', missing: ['time'], question: askTime.replace(/^几点/, '每次几点'), partial };
      case 'MISSING_DAYS':
        return { kind: 'needs_input', missing: ['days'], question: '每周的哪几天呢？', partial };
      case 'MISSING_MONTH_DAY':
        return { kind: 'needs_input', missing: ['monthDay'], question: '每月几号呢？', partial };
      case 'MISSING_INTERVAL':
        return { kind: 'needs_input', missing: ['interval'], question: '每隔多久提醒一次呢？', partial };
      case 'UNSUPPORTED': {
        const ask = '这种重复方式我还不支持（可以设每天、工作日、每周几、每月几号、每隔几小时）。';
        if (r.next === null) {
          return { kind: 'needs_input', missing: ['confirm_once', 'time'], question: `${ask}要不要只设置一次？几点呢？`, partial };
        }
        const next = formatInZone(r.next, ctx.timeZone);
        return {
          kind: 'needs_input',
          missing: ['confirm_once'],
          question: `${ask}要不要只设置下一次（${next}）？`,
          partial,
          suggestion: { input: input(r.next), label: `只设置下一次（${next}）`, flags: { onceOnly: true } },
        };
      }
    }
  }

  const resolution = resolveTime(when, ctx.baseTime, ctx.timeZone);
  if (resolution.ok) return { kind: 'ready', input: input(resolution.dueAt), flags };
  switch (resolution.reason) {
    case 'MISSING_TIME':
      return { kind: 'needs_input', missing: ['time'], question: askTime, partial };
    case 'INVALID_DATE':
      return { kind: 'needs_input', missing: ['date'], question: '这个日期好像不存在，是哪一天呢？', partial };
    case 'PAST_TIME': {
      const past = formatInZone(resolution.dueAt, ctx.timeZone);
      if (resolution.suggestion === null) {
        return { kind: 'needs_input', missing: ['confirm_past'], question: `${past} 已经过去了，换个以后的时间吧？`, partial };
      }
      const next = formatInZone(resolution.suggestion, ctx.timeZone);
      return {
        kind: 'needs_input',
        missing: ['confirm_past'],
        question: `${past} 已经过去了，要改成 ${next} 吗？`,
        partial,
        suggestion: { input: input(resolution.suggestion), label: `改成 ${next}`, flags },
      };
    }
    case 'UNSUPPORTED_RECURRENCE': {
      const ask = '我现在还不会设置重复提醒。';
      if (resolution.next === null) {
        return { kind: 'needs_input', missing: ['confirm_once', 'time'], question: `${ask}要不要只设置下一次？几点呢？`, partial };
      }
      const next = formatInZone(resolution.next, ctx.timeZone);
      return {
        kind: 'needs_input',
        missing: ['confirm_once'],
        question: `${ask}要不要只设置下一次（${next}）？`,
        partial,
        suggestion: { input: input(resolution.next), label: `只设置下一次（${next}）`, flags: { onceOnly: true } },
      };
    }
  }
}

const createReminderInput = z.object({
  content: z.string().trim().min(1, '提醒内容不能为空').max(REMINDER_CONTENT_MAX),
  /** 第一次的时间；重复提醒时必须是规则上的一个时刻 */
  dueAt: DueAt,
  timeZone: TimeZone,
  taskId: Id.nullable().default(null),
  /** 重复规则；null 表示只提醒一次 */
  recurrence: RecurrenceSchema.nullable().default(null),
});

export const createReminder = defineCommand({
  name: 'reminders.create',
  input: createReminderInput,
  invalidates: ['reminders'],
  tool: {
    description:
      '为用户创建提醒，可以是一次性的，也可以重复（每天、工作日、每周几、每月几号、每隔几小时）。只有用户明确要求“提醒我……”时调用；闲聊里提到的计划不要调用。时间只填 when 的语义字段，重复时填 when.recurrence 及相关字段，系统会换算并在缺信息时向用户确认。',
    parameters: ReminderToolArgs,
    prepare: prepareReminder,
    risk: 'undoable',
    summarize(result, flags, timeZone) {
      const r = result as ReminderDto;
      if (r.recurrence) return `已创建重复提醒“${r.content}”：${r.recurrence.text}，下一次 ${formatInZone(r.dueAt, timeZone)}`;
      return `已创建提醒“${r.content}”：${formatInZone(r.dueAt, timeZone)}${flags.onceOnly ? '（仅一次）' : ''}`;
    },
    card(db, result) {
      const row = findReminder(db, (result as ReminderDto).id);
      return { reminder: row ? toReminderDto(db, row) : null };
    },
  },
  execute({ db, now, newId, meta }, input): ReminderDto {
    requireFuture(input.dueAt, now);
    if (input.taskId) {
      const task = findTask(db, input.taskId);
      if (!task || task.deleted_at !== null) throw new CommandError(CommandErrorCodes.notFound, '关联的待办不存在');
    }
    const id = newId();
    db.run(
      `INSERT INTO scheduled_actions (id, kind, content, due_at, time_zone, target_type, target_id, status,
         recurrence_json, anchor_at, revision, source_type, source_message_id, created_at, updated_at)
       VALUES (?, 'reminder', ?, ?, ?, ?, ?, 'scheduled', ?, ?, 1, ?, ?, ?, ?)`,
      id,
      input.content,
      input.dueAt,
      input.timeZone,
      input.taskId ? 'task' : null,
      input.taskId,
      input.recurrence ? JSON.stringify(input.recurrence) : null,
      input.recurrence ? input.dueAt : null,
      sourceTypeOf(meta),
      sourceMessageId(db, meta),
      now,
      now,
    );
    return mustLoad(db, id);
  },
});

function liveRecurring(db: Database, id: string, revision: number): { row: ActionRow; rule: RecurrenceRule } {
  const row = findReminder(db, id);
  requireRevision(row, revision);
  const rule = parseRule((row as ActionRow).recurrence_json);
  if (!rule) throw new CommandError(CommandErrorCodes.invalidState, '这不是重复提醒');
  if ((row as ActionRow).status !== 'scheduled') throw new CommandError(CommandErrorCodes.invalidState, '重复提醒已停止');
  return { row: row as ActionRow, rule };
}

/** 跳过下一次：从规则上的下一个时刻继续 */
export const skipNextOccurrence = defineCommand({
  name: 'reminders.skipNext',
  input: z.object({ id: Id, revision: z.number().int().positive() }),
  invalidates: ['reminders'],
  execute({ db, now }, input): ReminderDto {
    const { row, rule } = liveRecurring(db, input.id, input.revision);
    const from = Math.max(now, row.anchor_at ?? row.due_at, row.due_at);
    const next = nextOccurrence(rule, from, row.time_zone);
    if (next === null) throw new CommandError(CommandErrorCodes.invalidState, '后面没有更多次了，可以直接停止');
    db.run(
      `UPDATE scheduled_actions SET due_at = ?, anchor_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      next,
      next,
      now,
      input.id,
    );
    return mustLoad(db, input.id);
  },
});

/** 修改规则：从现在起按新规则计算下一次 */
export const updateRecurrence = defineCommand({
  name: 'reminders.updateRecurrence',
  input: z.object({ id: Id, revision: z.number().int().positive(), recurrence: RecurrenceSchema, content: z.string().trim().min(1).max(REMINDER_CONTENT_MAX).optional() }),
  invalidates: ['reminders'],
  execute({ db, now }, input): ReminderDto {
    const { row } = liveRecurring(db, input.id, input.revision);
    const rule = input.recurrence as RecurrenceRule;
    const next = nextOccurrence(rule, now, row.time_zone);
    if (next === null) throw new CommandError(CommandErrorCodes.invalidInput, '按这个规则以后不会再提醒了');
    db.run(
      `UPDATE scheduled_actions SET recurrence_json = ?, due_at = ?, anchor_at = ?, content = COALESCE(?, content),
         revision = revision + 1, updated_at = ? WHERE id = ?`,
      JSON.stringify(rule),
      next,
      next,
      input.content ?? null,
      now,
      input.id,
    );
    return mustLoad(db, input.id);
  },
});

// ---------- 约定跟进 ----------

const FollowUpToolArgs = z.object({
  purpose: z.string().trim().max(FOLLOW_UP_PURPOSE_MAX).describe('到时候要问什么，用用户的原话，例如“面试准备得怎么样”'),
  topicId: z.string().max(100).nullish().describe('要跟进的事项 id，必须来自系统提示里列出的事项；没有对应事项就留空'),
  taskId: z.string().max(100).nullish().describe('要跟进的待办 id；一般留空'),
  when: TimeSpec.describe('约好的时间，只填语义字段'),
  reviewAfterDone: z.boolean().nullish().describe('用户说“做完以后也来问问我/复盘”时填 true：对象完成后跟进不会自动取消'),
  onceOnly: z.boolean().nullish().describe('用户说了重复表达、并同意只设置下一次时填 true'),
});

/** 明确约定跟进的说法：模型不能仅凭一段笔记或分享自行安排 */
const EXPLICIT_FOLLOW_UP = /问问|问我|问一下|问一问|来问|跟进|关心一下|看看我|催催?我|检查一下我|找我聊/;

const createFollowUpInput = z.object({
  purpose: z.string().trim().min(1, '跟进的目的不能为空').max(FOLLOW_UP_PURPOSE_MAX),
  dueAt: DueAt,
  timeZone: TimeZone,
  topicId: Id.nullable().default(null),
  taskId: Id.nullable().default(null),
  stopPolicy: z.enum(['on_target_closed', 'none']).default('on_target_closed'),
});

export const createFollowUp = defineCommand({
  name: 'followUps.create',
  input: createFollowUpInput,
  invalidates: ['reminders', 'topics', 'tasks'],
  tool: {
    description:
      '和用户约定：到了某个时间来问问用户某件事的进展。只有用户明确说“…的时候问问我…”“周五来跟进一下”时调用。能对应到系统提示里列出的事项时填 topicId。',
    parameters: FollowUpToolArgs,
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as z.output<typeof FollowUpToolArgs>;
      const partial: Record<string, unknown> = { ...args };
      if (!args.purpose) return { kind: 'needs_input', missing: ['purpose'], question: '到时候想让我问你什么呢？', partial };
      const topicId = args.topicId || null;
      let taskId = topicId ? null : args.taskId || null;
      if (topicId) {
        const topic = findTopic(ctx.db, topicId);
        if (!topic || topic.forgotten_at !== null) {
          return {
            kind: 'needs_input',
            missing: ['target'],
            question: '是哪件事呢？我没找到对应的事项。',
            partial: { ...partial, topicId: null },
          };
        }
      }
      if (taskId) {
        const task = findTask(ctx.db, taskId);
        if (!task || task.deleted_at !== null) taskId = null;
      }
      const timed = prepareTimed(args.when, args.onceOnly ?? false, ctx, partial, '几点来问你呢？', (dueAt) => ({
        purpose: args.purpose,
        dueAt,
        timeZone: ctx.timeZone,
        topicId,
        taskId,
        stopPolicy: args.reviewAfterDone ? 'none' : 'on_target_closed',
      }));
      if (timed.kind !== 'ready') return timed;
      return requireExplicit(ctx, EXPLICIT_FOLLOW_UP, timed, {
        question: '要我到时候来问问你吗？',
        label: '好，到时候来问我',
        partial,
      });
    },
    summarize(result, flags, timeZone) {
      const r = result as ReminderDto;
      const target = r.topic ? `（事项“${r.topic.title}”）` : r.task ? `（待办“${r.task.title}”）` : '';
      return `已约好 ${formatInZone(r.dueAt, timeZone)} 来问“${r.content}”${target}${flags.onceOnly ? '（仅一次）' : ''}`;
    },
    card(db, result) {
      const row = findReminder(db, (result as ReminderDto).id);
      return { reminder: row ? toReminderDto(db, row) : null };
    },
  },
  execute({ db, now, newId, meta }, input): ReminderDto {
    requireFuture(input.dueAt, now);
    if (input.topicId) {
      const topic = findTopic(db, input.topicId);
      if (!topic || topic.forgotten_at !== null) throw new CommandError(CommandErrorCodes.notFound, '关联的事项不存在');
    }
    if (input.taskId) {
      const task = findTask(db, input.taskId);
      if (!task || task.deleted_at !== null) throw new CommandError(CommandErrorCodes.notFound, '关联的待办不存在');
    }
    const id = newId();
    db.run(
      `INSERT INTO scheduled_actions (id, kind, content, due_at, time_zone, target_type, target_id, status, stop_policy,
         revision, source_type, source_message_id, created_at, updated_at)
       VALUES (?, 'follow_up', ?, ?, ?, ?, ?, 'scheduled', ?, 1, ?, ?, ?, ?)`,
      id,
      input.purpose,
      input.dueAt,
      input.timeZone,
      input.topicId ? 'topic' : input.taskId ? 'task' : null,
      input.topicId ?? input.taskId,
      input.stopPolicy,
      sourceTypeOf(meta),
      sourceMessageId(db, meta),
      now,
      now,
    );
    return mustLoad(db, id);
  },
});

/**
 * 跟进到期时的问题：读取对象的最新状态，不用安排时的旧摘要。
 * 本地模板生成，不依赖模型（断网时也能准时发问）。
 */
export function followUpQuestion(db: Database, actionId: string): string {
  const row = findReminder(db, actionId);
  if (!row) return '';
  const purpose = row.content.replace(/[？?。！!～~]+$/, '');
  let context = '';
  if (row.target_type === 'topic' && row.target_id) {
    const topic = findTopic(db, row.target_id);
    if (topic && topic.forgotten_at === null) {
      const progress = topic.progress_note ? `，上次你说“${topic.progress_note.slice(0, 60)}”` : '';
      const done = topic.status === 'done' ? '（这件事已经完成了）' : '';
      context = `关于“${topic.title}”${done}${progress}。`;
    }
  } else if (row.target_type === 'task' && row.target_id) {
    const task = findTask(db, row.target_id);
    if (task && task.deleted_at === null) {
      const progress = task.progress_note ? `，上次的进展是“${task.progress_note.slice(0, 60)}”` : '';
      context = `关于待办“${task.title}”${task.status === 'done' ? '（已完成）' : ''}${progress}。`;
    }
  }
  return `约好来问问你啦～${context}${purpose}？`;
}

const CLOSE_REASON_TEXT: Record<string, string> = {
  done: '已经完成',
  archived: '已经归档',
  deleted: '已经删除',
  forgotten: '已经忘记',
};

/**
 * 关联的事项或待办完成、删除、归档、忘记时，在同一事务里取消尚未到期的跟进，
 * 并在信箱留下“已自动取消”的说明。“完成后复盘”的跟进只在删除和忘记时取消。
 */
export function closeFollowUpsForTarget(
  db: Database,
  targetType: 'topic' | 'task',
  targetId: string,
  reason: 'done' | 'archived' | 'deleted' | 'forgotten',
  now: number,
  newId: () => string,
): number {
  const rows = db.all<ActionRow>(
    `SELECT ${ACTION_COLUMNS} FROM scheduled_actions
     WHERE kind = 'follow_up' AND target_type = ? AND target_id = ? AND status = 'scheduled'
       AND (stop_policy = 'on_target_closed' OR ? IN ('deleted', 'forgotten'))`,
    targetType,
    targetId,
    reason,
  );
  for (const row of rows) {
    cancelAction(db, row.id, `target_${reason}`, now);
    db.run(
      `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at,
         popup_skipped_at)
       VALUES (?, 'follow_up', ?, ?, 'auto_cancelled', 'unread', ?, ?, ?)`,
      newId(),
      row.id,
      row.revision + 1,
      row.due_at,
      now,
      now,
    );
  }
  return rows.length;
}

export function autoCancelText(db: Database, actionId: string): string {
  const row = findReminder(db, actionId);
  if (!row) return '一条约定跟进已自动取消';
  const reason = CLOSE_REASON_TEXT[(row.cancel_reason ?? '').replace(/^target_/, '')] ?? '已经结束';
  const target =
    row.target_type === 'topic'
      ? `事项“${findTopic(db, row.target_id ?? '')?.title ?? '（已删除）'}”`
      : `待办“${findTask(db, row.target_id ?? '')?.title ?? '（已删除）'}”`;
  return `${target}${reason}，原定 ${formatTime(row.due_at)} 的跟进“${row.content}”已自动取消。`;
}

/** 对话里引用的提醒：必须存在且还没到期、没取消 */
function liveScheduled(db: Database, id: string, partial: unknown): ActionRow | ToolPrepareResult {
  const row = findReminder(db, id);
  if (row && row.status === 'scheduled') return row;
  return { kind: 'needs_input', missing: ['target'], question: '是哪一条提醒呢？我没找到还没到期的这条。', partial };
}

const reminderCard = (db: Database, result: unknown): { reminder: ReminderDto | null } => {
  const row = findReminder(db, (result as ReminderDto).id);
  return { reminder: row ? toReminderDto(db, row) : null };
};

const RescheduleToolArgs = z.object({
  id: z.string().max(100).describe('提醒或跟进的 id，来自 lookup_reminders 的结果'),
  when: TimeSpec.nullish().describe('改到的新时间，只填语义字段；用了 shiftMinutes 就留空'),
  shiftMinutes: z
    .number()
    .int()
    .min(-7 * 24 * 60)
    .max(7 * 24 * 60)
    .nullish()
    .describe('在原来的时间上推迟（正数）或提前（负数）多少分钟，例如“推迟一小时”填 60'),
});

/** 改期：revision + 1，回到 scheduled；旧时间不会再提示 */
export const rescheduleReminder = defineCommand({
  name: 'reminders.reschedule',
  input: z.object({ id: Id, revision: z.number().int().positive(), dueAt: DueAt }),
  invalidates: ['reminders', 'inbox'],
  tool: {
    description:
      '修改一条还没到期的提醒或约定跟进的时间（重复提醒只改下一次）。用户说“推迟一小时”“改到周五上午”时调用；不知道是哪条时先用 lookup_reminders 查。',
    parameters: RescheduleToolArgs,
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as z.output<typeof RescheduleToolArgs>;
      const row = liveScheduled(ctx.db, args.id, args);
      if (!('revision' in row)) return row;
      const flags = { previous: { dueAt: row.due_at } };
      if (args.shiftMinutes) {
        return { kind: 'ready', input: { id: row.id, revision: row.revision, dueAt: row.due_at + args.shiftMinutes * 60_000 }, flags };
      }
      if (!args.when) return { kind: 'needs_input', missing: ['time'], question: `“${row.content}”要改到什么时候呢？`, partial: args };
      const timed = prepareTimed(args.when, true, ctx, { ...args }, `“${row.content}”要改到几点呢？`, (dueAt) => ({
        id: row.id,
        revision: row.revision,
        dueAt,
      }));
      if (timed.kind === 'ready') return { kind: 'ready', input: timed.input, flags };
      return timed.suggestion ? { ...timed, suggestion: { ...timed.suggestion, flags } } : timed;
    },
    summarize(result, _flags, timeZone) {
      const r = result as ReminderDto;
      return `已把${r.kind === 'follow_up' ? '跟进' : '提醒'}“${r.content}”改到 ${formatInZone(r.dueAt, timeZone)}`;
    },
    card: reminderCard,
    undo(result, flags) {
      const r = result as ReminderDto;
      const dueAt = flags.previous?.['dueAt'];
      return typeof dueAt === 'number' ? { command: 'reminders.reschedule', input: { id: r.id, revision: r.revision, dueAt } } : null;
    },
  },
  execute({ db, now }, input): ReminderDto {
    const row = findReminder(db, input.id);
    requireRevision(row, input.revision);
    if ((row as ActionRow).status === 'cancelled') throw new CommandError(CommandErrorCodes.invalidState, '提醒已取消');
    requireFuture(input.dueAt, now);
    // 重复提醒：只改这一次，规则和之后的各次不变；之前各次的卡片不受影响
    if ((row as ActionRow).recurrence_json) {
      if ((row as ActionRow).status !== 'scheduled') throw new CommandError(CommandErrorCodes.invalidState, '重复提醒已停止');
      db.run(`UPDATE scheduled_actions SET due_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?`, input.dueAt, now, input.id);
      return mustLoad(db, input.id);
    }
    db.run(
      `UPDATE scheduled_actions SET due_at = ?, status = 'scheduled', revision = revision + 1, updated_at = ?
       WHERE id = ?`,
      input.dueAt,
      now,
      input.id,
    );
    invalidateInbox(db, input.id, now);
    return mustLoad(db, input.id);
  },
});

/** 推迟：从现在起若干分钟后再提醒 */
export const snoozeReminder = defineCommand({
  name: 'reminders.snooze',
  input: z.object({
    id: Id,
    minutes: z.number().int().refine((m) => (SNOOZE_OPTIONS_MINUTES as readonly number[]).includes(m)),
    /** 重复提醒：推迟的是哪一次到期（不传时取最近一次未读的） */
    inboxId: Id.optional(),
  }),
  invalidates: ['reminders', 'inbox'],
  execute({ db, now, newId }, input): ReminderDto {
    const row = findReminder(db, input.id);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    // 重复提醒：推迟只影响这一次——另建一条一次性提醒，这一次的卡片标为已读，规则不变
    if (row.recurrence_json) {
      const item = input.inboxId
        ? db.get<{ id: string }>(`SELECT id FROM inbox_items WHERE id = ? AND source_id = ?`, input.inboxId, row.id)
        : db.get<{ id: string }>(
            `SELECT id FROM inbox_items WHERE source_id = ? AND status = 'unread' ORDER BY created_at DESC LIMIT 1`,
            row.id,
          );
      if (item) db.run(`UPDATE inbox_items SET status = 'read', read_at = ? WHERE id = ? AND status = 'unread'`, now, item.id);
      const id = newId();
      db.run(
        `INSERT INTO scheduled_actions (id, kind, content, due_at, time_zone, target_type, target_id, status, category,
           revision, source_type, created_at, updated_at)
         VALUES (?, 'reminder', ?, ?, ?, ?, ?, 'scheduled', ?, 1, 'ui', ?, ?)`,
        id,
        row.content,
        now + input.minutes * 60_000,
        row.time_zone,
        row.target_type,
        row.target_id,
        row.category,
        now,
        now,
      );
      return mustLoad(db, id);
    }
    if (row.status === 'cancelled') throw new CommandError(CommandErrorCodes.invalidState, '提醒已取消');
    db.run(
      `UPDATE scheduled_actions SET due_at = ?, status = 'scheduled', revision = revision + 1, updated_at = ?
       WHERE id = ?`,
      now + input.minutes * 60_000,
      now,
      input.id,
    );
    invalidateInbox(db, input.id, now);
    return mustLoad(db, input.id);
  },
});

export const cancelReminder = defineCommand({
  name: 'reminders.cancel',
  input: z.object({ id: Id, revision: z.number().int().positive().optional() }),
  invalidates: ['reminders', 'inbox'],
  tool: {
    description:
      '取消一条还没到期的提醒或约定跟进（重复提醒会停止重复）。只有用户明确要求取消时调用；不知道是哪条时先用 lookup_reminders 查。执行前用户要在卡片上确认。',
    parameters: z.object({ id: z.string().max(100).describe('提醒或跟进的 id，来自 lookup_reminders 的结果') }),
    risk: 'destructive',
    prepare(raw, ctx) {
      const args = raw as { id: string };
      const row = liveScheduled(ctx.db, args.id, args);
      if (!('revision' in row)) return row;
      return { kind: 'ready', input: { id: row.id, revision: row.revision } };
    },
    approval: {
      question(db, input) {
        const row = findReminder(db, (input as { id: string }).id);
        if (!row) return '要取消这条提醒吗？';
        const what = row.kind === 'follow_up' ? '跟进' : row.recurrence_json ? '重复提醒' : '提醒';
        return `要取消${what}“${row.content}”（${formatInZone(row.due_at, row.time_zone)}）吗？`;
      },
      label: '确认取消',
    },
    summarize(result) {
      const r = result as ReminderDto;
      return `已取消${r.kind === 'follow_up' ? '跟进' : '提醒'}“${r.content}”`;
    },
    card: reminderCard,
  },
  execute({ db, now }, input): ReminderDto {
    const row = findReminder(db, input.id);
    requireRevision(row, input.revision);
    if ((row as ActionRow).status === 'cancelled') return toReminderDto(db, row as ActionRow);
    cancelAction(db, input.id, 'user', now);
    return mustLoad(db, input.id);
  },
});

export const markInboxRead = defineCommand({
  name: 'inbox.markRead',
  input: z.object({ ids: z.array(Id).min(1).max(100) }),
  invalidates: ['inbox'],
  execute({ db, now }, input): { updated: number } {
    let updated = 0;
    for (const id of input.ids) {
      updated += db.run(`UPDATE inbox_items SET status = 'read', read_at = ? WHERE id = ? AND status = 'unread'`, now, id)
        .changes;
    }
    return { updated };
  },
});

export const markAllInboxRead = defineCommand({
  name: 'inbox.markAllRead',
  input: z.object({}).strict(),
  invalidates: ['inbox'],
  execute({ db, now }): { updated: number } {
    return { updated: db.run(`UPDATE inbox_items SET status = 'read', read_at = ? WHERE status = 'unread'`, now).changes };
  },
});

export const reminderCommands = [
  createReminder,
  createFollowUp,
  skipNextOccurrence,
  updateRecurrence,
  rescheduleReminder,
  snoozeReminder,
  cancelReminder,
  markInboxRead,
  markAllInboxRead,
];

function cancelAction(db: Database, id: string, reason: string, now: number): void {
  db.run(
    `UPDATE scheduled_actions SET status = 'cancelled', cancel_reason = ?, revision = revision + 1, updated_at = ?
     WHERE id = ?`,
    reason,
    now,
    id,
  );
  invalidateInbox(db, id, now);
}

/** 删除待办时在同一事务里取消关联的未到期提醒，不留悬空提醒 */
export function cancelRemindersForTask(db: Database, taskId: string, now: number): number {
  const rows = db.all<{ id: string }>(
    `SELECT id FROM scheduled_actions WHERE target_type = 'task' AND target_id = ? AND status = 'scheduled'`,
    taskId,
  );
  for (const row of rows) cancelAction(db, row.id, 'target_deleted', now);
  return rows.length;
}

// ---------- 调度（Scheduler 调用，不经过 UI） ----------

/** 时间范围内还会到期的提醒和跟进（按时间先后）：对话里查询用 */
export function scheduledBetween(db: Database, from: number, to: number, limit = 200): ReminderDto[] {
  return db
    .all<ActionRow>(
      `SELECT ${ACTION_COLUMNS} FROM scheduled_actions WHERE status = 'scheduled' AND due_at >= ? AND due_at < ?
       ORDER BY due_at LIMIT ?`,
      from,
      to,
      limit,
    )
    .map((row) => toReminderDto(db, row));
}

export function nextDueAt(db: Database): number | null {
  return (
    db.get<{ due_at: number }>(
      `SELECT due_at FROM scheduled_actions WHERE status = 'scheduled' ORDER BY due_at LIMIT 1`,
    )?.due_at ?? null
  );
}

export function countUpcoming(db: Database, now: number): number {
  return (
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM scheduled_actions WHERE status = 'scheduled' AND due_at > ?`, now)
      ?.n ?? 0
  );
}

/**
 * 把已到期的提醒放入信箱。每条在短事务内重新读取最新版本和状态；
 * 唯一键 (source, revision) 防止同一次到期重复入箱。返回新建的信箱项数量。
 */
export interface MaterializeOptions {
  /** 健康提醒现在能否送达：专注、安静模式、外部全屏时为 false，这一次直接跳过 */
  healthAllowed?: () => boolean;
}

/** 健康提醒到期后超过这个时间才处理，视为期间不在电脑前，不补发 */
export const HEALTH_GRACE_MS = 5 * 60_000;

/**
 * 重复提醒到期：这一次单独入箱（期间错过的只汇总进同一条），
 * 再按规则算出下一次；入箱和推进在同一事务里。
 */
function materializeRecurring(db: Database, row: ActionRow, rule: RecurrenceRule, now: number, newId: () => string, options: MaterializeOptions): number {
  const tz = row.time_zone;
  const from = Math.max(row.due_at, row.anchor_at ?? row.due_at);
  const missed = countOccurrences(rule, from, now, tz);
  let next = nextOccurrence(rule, Math.max(now, from), tz);
  const fired = row.occurrence_count + 1 + missed;
  if (next !== null && rule.count != null && fired >= rule.count) next = null;
  let created = 0;
  const health = row.category?.startsWith('health:') ?? false;
  const deliver = !health || (now - row.due_at <= HEALTH_GRACE_MS && missed === 0 && (options.healthAllowed?.() ?? true));
  if (deliver) {
    created = db.run(
      `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at, missed_count)
       VALUES (?, 'reminder', ?, ?, 'reminder', 'unread', ?, ?, ?)`,
      newId(),
      row.id,
      fired,
      row.due_at,
      now,
      missed,
    ).changes;
  }
  db.run(
    `UPDATE scheduled_actions SET occurrence_count = ?, due_at = COALESCE(?, due_at), anchor_at = COALESCE(?, anchor_at),
       status = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
    fired,
    next,
    next,
    next === null ? 'materialized' : 'scheduled',
    now,
    row.id,
  );
  return created;
}

export function materializeDue(db: Database, now: number, newId: () => string, batch = 50, options: MaterializeOptions = {}): number {
  const due = db.all<{ id: string }>(
    `SELECT id FROM scheduled_actions WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at LIMIT ?`,
    now,
    batch,
  );
  let created = 0;
  for (const { id } of due) {
    db.transaction(() => {
      const row = db.get<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM scheduled_actions WHERE id = ?`, id);
      if (!row || row.status !== 'scheduled' || row.due_at > now) return;
      const rule = parseRule(row.recurrence_json);
      if (rule) {
        created += materializeRecurring(db, row, rule, now, newId, options);
        return;
      }
      // 健康提醒推迟出来的一次性提醒同样遵守跳过规则
      if (row.category?.startsWith('health:') && (now - row.due_at > HEALTH_GRACE_MS || !(options.healthAllowed?.() ?? true))) {
        db.run(`UPDATE scheduled_actions SET status = 'materialized', updated_at = ? WHERE id = ?`, now, row.id);
        return;
      }
      // 兜底：对象已经结束但还没被取消的跟进，到期时再检查一次
      if (row.kind === 'follow_up') {
        const closed = targetClosedReason(db, row);
        if (closed && (row.stop_policy === 'on_target_closed' || closed === 'deleted' || closed === 'forgotten')) {
          closeFollowUpsForTarget(db, row.target_type as 'topic' | 'task', row.target_id as string, closed, now, newId);
          return;
        }
      }
      const category = row.kind === 'follow_up' ? 'follow_up' : 'reminder';
      const inserted = db.run(
        `INSERT OR IGNORE INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'unread', ?, ?)`,
        newId(),
        row.kind,
        row.id,
        row.revision,
        category,
        row.due_at,
        now,
      );
      created += inserted.changes;
      db.run(`UPDATE scheduled_actions SET status = 'materialized', updated_at = ? WHERE id = ? AND revision = ?`, now, row.id, row.revision);
    });
  }
  return created;
}

/**
 * 需要弹出的信箱项：未读、未弹出、未跳过。超过 24 小时的旧提醒只进信箱，
 * 在这里标记为跳过。返回的项按到期时间排序。
 */
export function takePopupCandidates(db: Database, now: number): BubbleItem[] {
  db.run(
    `UPDATE inbox_items SET popup_skipped_at = ?
     WHERE status = 'unread' AND shown_at IS NULL AND popup_skipped_at IS NULL AND due_at < ?`,
    now,
    now - MISSED_POPUP_WINDOW_MS,
  );
  const planned = db
    .all<BubbleRow>(
      `SELECT i.id, i.source_id, a.kind, a.content, i.due_at, i.missed_count FROM inbox_items i
       JOIN scheduled_actions a ON a.id = i.source_id AND (a.revision = i.source_revision OR a.recurrence_json IS NOT NULL)
       WHERE i.status = 'unread' AND i.shown_at IS NULL AND i.popup_skipped_at IS NULL
         AND i.category IN ('reminder', 'follow_up')
       ORDER BY i.due_at LIMIT 20`,
    )
    .map((r) => toBubbleItem(db, r));
  const focus = db
    .all<{ id: string; source_id: string; due_at: number }>(
      `SELECT id, source_id, due_at FROM inbox_items
       WHERE status = 'unread' AND shown_at IS NULL AND popup_skipped_at IS NULL AND category = 'focus'
       ORDER BY due_at LIMIT 5`,
    )
    .flatMap((r) => {
      const item = focusBubbleItem(db, r.id, r.source_id, r.due_at);
      return item ? [item] : [];
    });
  const briefs = db
    .all<{ id: string; source_id: string; due_at: number }>(
      `SELECT id, source_id, due_at FROM inbox_items
       WHERE status = 'unread' AND shown_at IS NULL AND popup_skipped_at IS NULL AND category = 'brief'
       ORDER BY due_at LIMIT 1`,
    )
    .map((r) => briefBubbleItem(db, r.id, r.source_id, r.due_at));
  const breaks = db
    .all<{ id: string; source_id: string; source_revision: number; due_at: number }>(
      `SELECT id, source_id, source_revision, due_at FROM inbox_items
       WHERE status = 'unread' AND shown_at IS NULL AND popup_skipped_at IS NULL AND category = 'pomodoro_break'
       ORDER BY due_at LIMIT 1`,
    )
    .flatMap((r) => {
      const item = breakBubbleItem(db, r.id, r.source_id, r.source_revision, r.due_at);
      return item ? [item] : [];
    });
  return [...briefs, ...planned, ...focus, ...breaks].sort((a, b) => a.dueAt - b.dueAt);
}

/** 番茄钟休息结束的气泡：“开始”才计时下一轮 */
function breakBubbleItem(db: Database, inboxId: string, cycleId: string, round: number, dueAt: number): BubbleItem | null {
  const cycle = pomodoroDtoById(db, cycleId);
  if (!cycle) return null;
  return {
    inboxId,
    kind: 'pomodoro',
    reminderId: cycleId,
    content: pomodoroBreakText(db, cycleId, round),
    dueAt,
    task: cycle.task && !cycle.task.deleted ? { id: cycle.task.id, title: cycle.task.title, status: cycle.task.status } : null,
    pomodoro: {
      cycleId,
      round,
      active: cycle.status === 'active',
      waiting: cycle.status === 'active' && cycle.phase === 'waiting' && cycle.round === round,
      breakMinutes: null,
      revision: cycle.revision,
    },
  };
}

/** 每日简报的气泡 */
function briefBubbleItem(db: Database, inboxId: string, date: string, dueAt: number): BubbleItem {
  return { inboxId, kind: 'brief', reminderId: date, content: briefSummaryText(db, date), lines: briefLines(db, date), dueAt };
}

/** 专注结束的气泡：由用户选择完成待办、再来一轮或去记录进展 */
function focusBubbleItem(db: Database, inboxId: string, sessionId: string, dueAt: number): BubbleItem | null {
  const session = db.get<{ id: string }>('SELECT id FROM focus_sessions WHERE id = ?', sessionId);
  if (!session) return null;
  const dto = focusDtoById(db, sessionId);
  const cycle = dto?.cycleId ? pomodoroDtoById(db, dto.cycleId) : null;
  return {
    inboxId,
    kind: 'focus',
    reminderId: sessionId,
    content: focusNotice(db, sessionId, 'focus'),
    dueAt,
    task: dto?.task && !dto.task.deleted ? { id: dto.task.id, title: dto.task.title, status: dto.task.status } : null,
    plannedMinutes: dto ? Math.round(dto.plannedMs / 60_000) : 25,
    ...(cycle && dto?.roundNo
      ? {
          pomodoro: {
            cycleId: cycle.id,
            round: dto.roundNo,
            active: cycle.status === 'active',
            waiting: cycle.status === 'active' && cycle.phase === 'waiting' && cycle.round === dto.roundNo,
            breakMinutes: dto.settledLate ? null : breakAfterRound(dto.roundNo, cycle.settings).minutes,
            revision: cycle.revision,
          },
        }
      : {}),
  };
}

/** 按信箱项取气泡内容（展示前再核验仍是未读） */
export function bubbleItemById(db: Database, inboxId: string): BubbleItem | null {
  const row = db.get<{ id: string; category: string; source_id: string; due_at: number | null }>(
    `SELECT id, category, source_id, due_at FROM inbox_items WHERE id = ? AND status = 'unread'`,
    inboxId,
  );
  if (!row) return null;
  if (row.category === 'focus') return focusBubbleItem(db, row.id, row.source_id, row.due_at ?? 0);
  if (row.category === 'brief') return briefBubbleItem(db, row.id, row.source_id, row.due_at ?? 0);
  if (row.category === 'pomodoro_break') {
    const rev = db.get<{ source_revision: number }>('SELECT source_revision FROM inbox_items WHERE id = ?', row.id)?.source_revision ?? 1;
    return breakBubbleItem(db, row.id, row.source_id, rev, row.due_at ?? 0);
  }
  // 她主动说的话不和提醒合并：提醒到了就替换掉它
  if (row.category === 'weekly_review' || row.category === 'companion' || row.category === 'paper') return null;
  const action = db.get<BubbleRow>(
    `SELECT i.id, i.source_id, a.kind, a.content, i.due_at, i.missed_count FROM inbox_items i
     JOIN scheduled_actions a ON a.id = i.source_id WHERE i.id = ?`,
    inboxId,
  );
  return action ? toBubbleItem(db, action) : null;
}

export interface BubbleRow {
  id: string;
  source_id: string;
  kind: 'reminder' | 'follow_up';
  content: string;
  due_at: number;
  missed_count?: number | null;
}

/** 气泡里的一项：跟进显示按最新状态生成的问题；重复提醒注明期间错过了几次 */
export function toBubbleItem(db: Database, r: BubbleRow): BubbleItem {
  let content = r.kind === 'follow_up' ? followUpQuestion(db, r.source_id) : r.content;
  if (r.missed_count) content += `（期间错过了 ${r.missed_count} 次）`;
  return { inboxId: r.id, kind: r.kind, reminderId: r.source_id, content, dueAt: r.due_at };
}

/** 跟进对象已经结束的原因；没结束或没有对象时为 null */
function targetClosedReason(db: Database, row: ActionRow): 'done' | 'archived' | 'deleted' | 'forgotten' | null {
  if (row.target_type === 'topic' && row.target_id) {
    const topic = findTopic(db, row.target_id);
    if (!topic) return 'deleted';
    if (topic.forgotten_at !== null) return 'forgotten';
    if (topic.status === 'done') return 'done';
    if (topic.status === 'archived') return 'archived';
  }
  if (row.target_type === 'task' && row.target_id) {
    const task = findTask(db, row.target_id);
    if (!task || task.deleted_at !== null) return 'deleted';
    if (task.status === 'done') return 'done';
  }
  return null;
}

/** 安静模式等不能弹出时：只进信箱，以后也不再补弹 */
export function skipPopups(db: Database, inboxIds: string[], now: number): void {
  for (const id of inboxIds) {
    db.run(`UPDATE inbox_items SET popup_skipped_at = ? WHERE id = ? AND shown_at IS NULL`, now, id);
  }
}

/** 界面确认已显示后记录（IPC 发送成功不等于用户看见） */
export function markShown(db: Database, inboxIds: string[], now: number): void {
  for (const id of inboxIds) {
    db.run(`UPDATE inbox_items SET shown_at = ? WHERE id = ? AND shown_at IS NULL`, now, id);
  }
}

export function unreadCount(db: Database): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'unread'`)?.n ?? 0;
}

/** 气泡里的项是否仍然有效（展示前再核验） */
export function stillUnread(db: Database, inboxIds: string[]): string[] {
  return inboxIds.filter(
    (id) => !!db.get(`SELECT 1 FROM inbox_items WHERE id = ? AND status = 'unread'`, id),
  );
}

// ---------- 查询 ----------

export const reminderQueries = [
  defineQuery({
    name: 'reminders.list',
    input: z.object({}).strict(),
    run: ({ db, now }): { upcoming: ReminderDto[]; history: ReminderDto[] } => {
      const upcoming = db
        .all<ActionRow>(
          `SELECT ${ACTION_COLUMNS} FROM scheduled_actions WHERE status = 'scheduled'
           ORDER BY due_at LIMIT 200`,
        )
        .map((row) => toReminderDto(db, row));
      const history = db
        .all<ActionRow>(
          `SELECT ${ACTION_COLUMNS} FROM scheduled_actions WHERE status != 'scheduled'
             AND updated_at >= ? ORDER BY updated_at DESC LIMIT 100`,
          now - 30 * 24 * 60 * 60 * 1000,
        )
        .map((row) => toReminderDto(db, row));
      return { upcoming, history };
    },
  }),
  defineQuery({
    name: 'inbox.list',
    input: z.object({}).strict(),
    run: ({ db }): InboxItemDto[] =>
      db
        .all<InboxRow>(
          `SELECT id, category, source_id, source_revision, status, due_at, created_at, read_at, missed_count FROM inbox_items
           ORDER BY created_at DESC LIMIT 200`,
        )
        .map((row) => {
          const isFocus = row.category === 'focus' || row.category === 'focus_paused';
          const isBrief = row.category === 'brief';
          const isBreak = row.category === 'pomodoro_break';
          const isReview = row.category === 'weekly_review';
          const isReading = row.category === 'reading';
          const companion = row.category === 'companion' ? companionInbox(db, row.source_id) : null;
          const paper = row.category === 'paper' ? paperInbox(db, row.source_id) : null;
          const local = isFocus || isBrief || isBreak || isReview || isReading || row.category === 'companion' || paper !== null;
          const action = local ? undefined : findReminder(db, row.source_id);
          const rule = action ? parseRule(action.recurrence_json) : null;
          const text =
            row.category === 'follow_up'
              ? followUpQuestion(db, row.source_id)
              : row.category === 'auto_cancelled'
                ? autoCancelText(db, row.source_id)
                : isFocus
                  ? focusNotice(db, row.source_id, row.category)
                  : isBrief
                    ? briefSummaryText(db, row.source_id)
                    : isBreak
                      ? pomodoroBreakText(db, row.source_id, row.source_revision)
                      : isReview
                        ? reviewTitle(db, row.source_id)
                        : isReading
                          ? readingInboxText(db, row.source_id)
                          : companion
                            ? companion.text
                          : paper
                            ? paper.text
                          : row.missed_count
                      ? `期间错过了 ${row.missed_count} 次，只汇总为这一条`
                      : undefined;
          return {
            id: row.id,
            category: row.category,
            ...(text ? { text } : {}),
            status: row.status,
            dueAt: row.due_at,
            createdAt: row.created_at,
            readAt: row.read_at,
            reminder: action ? toReminderDto(db, action) : null,
            ...(isFocus ? { focus: focusDtoById(db, row.source_id) } : {}),
            ...(isBrief ? { brief: briefLines(db, row.source_id) } : {}),
            ...(isBreak ? { pomodoro: pomodoroDtoById(db, row.source_id) } : {}),
            ...(isReview ? { review: reviewDto(db, row.source_id) } : {}),
            ...(isReading ? { reading: readingItemDto(db, row.source_id) } : {}),
            ...(row.category === 'companion' ? { companion: companion?.companion ?? null } : {}),
            ...(paper ? { paper: paper.paper } : {}),
            // 重复提醒的每一次独立：之后的各次推进不会让这一次的卡片失效；停止后才失效
            stale:
              row.category === 'auto_cancelled' || local
                ? false
                : rule
                  ? action?.status === 'cancelled'
                  : !action || action.revision !== row.source_revision,
          };
        }),
  }),
  defineQuery({ name: 'inbox.unreadCount', input: z.object({}).strict(), run: ({ db }) => unreadCount(db) }),
];

/** 定时任务扩展点：提醒到期入箱 */
export function reminderJob(newId: () => string, options: MaterializeOptions = {}): JobHandler {
  return {
    kind: 'reminder',
    nextDue: (db) => nextDueAt(db),
    run: (db, now) => materializeDue(db, now, newId, 50, options),
  };
}
