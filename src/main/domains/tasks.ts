// 待办。完成状态只由用户的明确操作改变：本模块之外的流程
// （提醒到期、专注结束、关闭气泡）都不能调用 tasks.setStatus。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import {
  RECYCLE_RETENTION_MS,
  TASK_PROGRESS_MAX,
  TASK_TITLE_MAX,
  type TaskDto,
  type TaskStatus,
} from '../../shared/contracts/notebook';
import { CommandError, defineCommand, requireExplicit, requireRevision, type ToolPrepareResult } from '../application/commands';
import type { Database } from '../storage/database';
import { cancelRemindersForTask, closeFollowUpsForTarget } from './reminders';
import { findTopic } from './topics';
import { likeConditions, normalizeForSearch, searchTerms } from './text-search';

interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  due_at: number | null;
  progress_note: string;
  progress_updated_at: number | null;
  completed_at: number | null;
  topic_id: string | null;
  revision: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  'id, title, status, due_at, progress_note, progress_updated_at, completed_at, topic_id, revision, deleted_at, created_at, updated_at';

export function toTaskDto(row: TaskRow): TaskDto {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    dueAt: row.due_at,
    progressNote: row.progress_note,
    progressUpdatedAt: row.progress_updated_at,
    completedAt: row.completed_at,
    topicId: row.topic_id,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function findTask(db: Database, id: string): TaskRow | undefined {
  return db.get<TaskRow>(`SELECT ${COLUMNS} FROM tasks WHERE id = ?`, id);
}

function mustLoad(db: Database, id: string): TaskDto {
  const row = findTask(db, id);
  if (!row) throw new CommandError(CommandErrorCodes.notFound);
  return toTaskDto(row);
}

function searchText(title: string, progress: string): string {
  return normalizeForSearch(`${title}\n${progress}`);
}

const Id = z.string().min(1).max(100);
const Title = z.string().trim().min(1, '标题不能为空').max(TASK_TITLE_MAX);
const DueAt = z.number().int().nonnegative().nullable();
const Revision = z.number().int().positive();
const TopicId = Id.nullable();

/** 待办可以关联事项；被忘记的事项不能再关联 */
function requireTopic(db: Database, topicId: string | null): void {
  if (!topicId) return;
  const topic = findTopic(db, topicId);
  if (!topic || topic.forgotten_at !== null) throw new CommandError(CommandErrorCodes.notFound, '关联的事项不存在');
}

function taskCard(db: Database, id: string): { task: { id: string; title: string; status: TaskStatus; deleted: boolean } | null } {
  const row = findTask(db, id);
  return { task: row ? { id: row.id, title: row.title, status: row.status, deleted: row.deleted_at !== null } : null };
}

/** 对话里引用的待办：必须存在且不在回收站 */
function liveTask(db: Database, id: string, partial: unknown): TaskRow | ToolPrepareResult {
  const row = findTask(db, id);
  if (row && row.deleted_at === null) return row;
  return { kind: 'needs_input', missing: ['target'], question: '是哪个待办呢？我没找到。', partial };
}

const EXPLICIT_TASK = /待办|任务|清单|todo|要做的事|加上|加到|添加/i;
const EXPLICIT_DONE = /完成|做完|搞定|弄完|办完|勾掉|划掉|标记|没做完|还没做|重新打开|撤回完成/;

export const createTask = defineCommand({
  name: 'tasks.create',
  input: z.object({ title: Title, dueAt: DueAt.default(null), topicId: TopicId.default(null) }),
  invalidates: ['tasks', 'topics'],
  tool: {
    description: '添加一个待办。只有用户明确说“加个待办”“把……加到待办里”时调用；要在某个时间提醒请用 reminders_create。',
    parameters: z.object({
      title: z.string().trim().max(TASK_TITLE_MAX).describe('待办的内容，用用户的原话'),
      topicId: z.string().max(100).nullish().describe('关联的事项 id，来自系统提示或查询结果；一般留空'),
    }),
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as { title: string; topicId?: string | null };
      if (!args.title) return { kind: 'needs_input', missing: ['title'], question: '要加什么待办呢？', partial: args };
      const topic = args.topicId ? findTopic(ctx.db, args.topicId) : undefined;
      const input = { title: args.title, dueAt: null, topicId: topic && topic.forgotten_at === null ? topic.id : null };
      return requireExplicit(ctx, EXPLICIT_TASK, { input }, { question: `要加一个待办“${args.title}”吗？`, label: '加到待办', partial: args });
    },
    summarize(result) {
      return `已添加待办“${(result as TaskDto).title}”`;
    },
    card: (db, result) => taskCard(db, (result as TaskDto).id),
    undo(result) {
      return { command: 'tasks.delete', input: { id: (result as TaskDto).id } };
    },
  },
  execute({ db, now, newId }, input): TaskDto {
    requireTopic(db, input.topicId);
    const id = newId();
    db.run(
      `INSERT INTO tasks (id, title, status, due_at, topic_id, search_text, revision, created_at, updated_at)
       VALUES (?, ?, 'open', ?, ?, ?, 1, ?, ?)`,
      id,
      input.title,
      input.dueAt,
      input.topicId,
      searchText(input.title, ''),
      now,
      now,
    );
    return mustLoad(db, id);
  },
});

export const updateTask = defineCommand({
  name: 'tasks.update',
  input: z.object({ id: Id, revision: Revision, title: Title, dueAt: DueAt, topicId: TopicId.optional() }),
  invalidates: ['tasks', 'topics'],
  execute({ db, now }, input): TaskDto {
    const row = findTask(db, input.id);
    requireRevision(row, input.revision);
    const topicId = input.topicId === undefined ? (row as TaskRow).topic_id : input.topicId;
    if (topicId !== (row as TaskRow).topic_id) requireTopic(db, topicId);
    db.run(
      `UPDATE tasks SET title = ?, due_at = ?, topic_id = ?, search_text = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      input.title,
      input.dueAt,
      topicId,
      searchText(input.title, (row as TaskRow).progress_note),
      now,
      input.id,
    );
    return mustLoad(db, input.id);
  },
});

export const setTaskStatus = defineCommand({
  name: 'tasks.setStatus',
  input: z.object({ id: Id, revision: Revision.optional(), status: z.enum(['open', 'done']) }),
  invalidates: ['tasks', 'reminders', 'inbox', 'topics'],
  tool: {
    description: '把一个待办标为完成（done）或改回未完成（open）。只有用户明确说做完了、要勾掉时调用；id 来自查询结果。',
    parameters: z.object({
      id: z.string().max(100).describe('待办 id，来自 lookup_tasks 的结果'),
      status: z.enum(['open', 'done']).describe('完成 done，改回未完成 open'),
    }),
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as { id: string; status: 'open' | 'done' };
      const row = liveTask(ctx.db, args.id, args);
      if (!('revision' in row)) return row;
      const input = { id: row.id, revision: row.revision, status: args.status };
      const label = args.status === 'done' ? '标为完成' : '改回未完成';
      return requireExplicit(ctx, EXPLICIT_DONE, { input }, { question: `要把待办“${row.title}”${label}吗？`, label, partial: args });
    },
    summarize(result) {
      const t = result as TaskDto;
      return `已把待办“${t.title}”标为${t.status === 'done' ? '完成' : '未完成'}`;
    },
    card: (db, result) => taskCard(db, (result as TaskDto).id),
    undo(result) {
      const t = result as TaskDto;
      return { command: 'tasks.setStatus', input: { id: t.id, status: t.status === 'done' ? 'open' : 'done' } };
    },
  },
  execute({ db, now, newId }, input): TaskDto {
    const row = findTask(db, input.id);
    requireRevision(row, input.revision);
    if ((row as TaskRow).status === input.status) return toTaskDto(row as TaskRow);
    db.run(
      `UPDATE tasks SET status = ?, completed_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      input.status,
      input.status === 'done' ? now : null,
      now,
      input.id,
    );
    // 完成后，尚未到期的跟进自动取消；提醒不受影响
    if (input.status === 'done') closeFollowUpsForTarget(db, 'task', input.id, 'done', now, newId);
    return mustLoad(db, input.id);
  },
});

/** 记录进展：保存最新进展，不改变完成状态 */
export const recordTaskProgress = defineCommand({
  name: 'tasks.recordProgress',
  input: z.object({ id: Id, revision: Revision.optional(), note: z.string().trim().max(TASK_PROGRESS_MAX) }),
  invalidates: ['tasks'],
  execute({ db, now }, input): TaskDto {
    const row = findTask(db, input.id);
    requireRevision(row, input.revision);
    db.run(
      `UPDATE tasks SET progress_note = ?, progress_updated_at = ?, search_text = ?, revision = revision + 1,
         updated_at = ? WHERE id = ?`,
      input.note,
      input.note ? now : null,
      searchText((row as TaskRow).title, input.note),
      now,
      input.id,
    );
    return mustLoad(db, input.id);
  },
});

export const deleteTask = defineCommand({
  name: 'tasks.delete',
  input: z.object({ id: Id, revision: Revision.optional() }),
  invalidates: ['tasks', 'reminders', 'inbox', 'topics'],
  tool: {
    description: '把一个待办删到回收站（关联的提醒会一起取消，30 天内可以恢复）。只有用户明确要求删除时调用；执行前用户要在卡片上确认。',
    parameters: z.object({ id: z.string().max(100).describe('待办 id，来自 lookup_tasks 的结果') }),
    risk: 'destructive',
    prepare(raw, ctx) {
      const args = raw as { id: string };
      const row = liveTask(ctx.db, args.id, args);
      if (!('revision' in row)) return row;
      return { kind: 'ready', input: { id: row.id, revision: row.revision } };
    },
    approval: {
      question: (db, input) => `要把待办“${findTask(db, (input as { id: string }).id)?.title ?? ''}”删到回收站吗？关联的提醒会一起取消。`,
      label: '删到回收站',
    },
    summarize(result) {
      return `已把待办“${(result as TaskDto).title}”删到回收站`;
    },
    card: (db, result) => taskCard(db, (result as TaskDto).id),
    undo(result) {
      return { command: 'tasks.restore', input: { id: (result as TaskDto).id } };
    },
  },
  execute({ db, now, newId }, input): TaskDto {
    requireRevision(findTask(db, input.id), input.revision);
    db.run('UPDATE tasks SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?', now, now, input.id);
    closeFollowUpsForTarget(db, 'task', input.id, 'deleted', now, newId);
    // 同一事务取消关联的提醒，不留下仍会触发的悬空提醒
    cancelRemindersForTask(db, input.id, now);
    return mustLoad(db, input.id);
  },
});

export const restoreTask = defineCommand({
  name: 'tasks.restore',
  input: z.object({ id: Id }),
  invalidates: ['tasks'],
  execute({ db, now }, input): TaskDto {
    const row = findTask(db, input.id);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    if (row.deleted_at === null) return toTaskDto(row);
    if (now - row.deleted_at > RECYCLE_RETENTION_MS) throw new CommandError(CommandErrorCodes.expired);
    db.run('UPDATE tasks SET deleted_at = NULL, revision = revision + 1, updated_at = ? WHERE id = ?', now, input.id);
    return mustLoad(db, input.id);
  },
});

export const purgeTask = defineCommand({
  name: 'tasks.purge',
  input: z.object({ id: Id }),
  invalidates: ['tasks'],
  execute({ db }, input): { id: string } {
    const row = findTask(db, input.id);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    if (row.deleted_at === null) throw new CommandError(CommandErrorCodes.invalidState, '只能彻底删除回收站中的待办');
    db.run('DELETE FROM tasks WHERE id = ?', input.id);
    return { id: input.id };
  },
});

export const taskCommands = [
  createTask,
  updateTask,
  setTaskStatus,
  recordTaskProgress,
  deleteTask,
  restoreTask,
  purgeTask,
];

// ---------- 查询 ----------

/** 未完成在前（按创建时间），已完成在后（按完成时间倒序） */
export function listTasks(db: Database, limit = 500): TaskDto[] {
  return db
    .all<TaskRow>(
      `SELECT ${COLUMNS} FROM tasks WHERE deleted_at IS NULL
       ORDER BY status = 'done', CASE WHEN status = 'done' THEN -completed_at ELSE created_at END LIMIT ?`,
      limit,
    )
    .map(toTaskDto);
}

export function searchTasks(db: Database, query: string, limit = 100): TaskDto[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const where = likeConditions('search_text', terms);
  return db
    .all<TaskRow>(
      `SELECT ${COLUMNS} FROM tasks WHERE deleted_at IS NULL AND ${where.sql} ORDER BY updated_at DESC LIMIT ?`,
      ...where.params,
      limit,
    )
    .map(toTaskDto);
}

export function listDeletedTasks(db: Database, now: number): TaskDto[] {
  return db
    .all<TaskRow>(
      `SELECT ${COLUMNS} FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at >= ? ORDER BY deleted_at DESC`,
      now - RECYCLE_RETENTION_MS,
    )
    .map(toTaskDto);
}

export function purgeExpiredTasks(db: Database, now: number): number {
  return db.run('DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ?', now - RECYCLE_RETENTION_MS)
    .changes;
}
