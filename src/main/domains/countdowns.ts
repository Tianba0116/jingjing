// 倒数日：一个名字和一个本地日历日期。删除先软删除，可以撤销；7 天后清理。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import {
  COUNTDOWN_RETENTION_MS,
  COUNTDOWN_TITLE_MAX,
  isRealDate,
  type CountdownDto,
} from '../../shared/contracts/countdowns';
import { CommandError, defineCommand, requireExplicit, requireRevision, sourceMessageId } from '../application/commands';
import { defineQuery } from '../application/queries';
import { resolveDate, TimeSpec, toZoned } from '../application/time-resolver';
import type { Database } from '../storage/database';

interface CountdownRow {
  id: string;
  title: string;
  target_date: string;
  revision: number;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS = 'id, title, target_date, revision, deleted_at, created_at, updated_at';

function toDto(row: CountdownRow): CountdownDto {
  return {
    id: row.id,
    title: row.title,
    targetDate: row.target_date,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function find(db: Database, id: string): CountdownRow | undefined {
  return db.get<CountdownRow>(`SELECT ${COLUMNS} FROM countdowns WHERE id = ?`, id);
}

function mustLoad(db: Database, id: string): CountdownDto {
  const row = find(db, id);
  if (!row) throw new CommandError(CommandErrorCodes.notFound);
  return toDto(row);
}

const Id = z.string().min(1).max(100);
const Title = z.string().trim().min(1, '名字不能为空').max(COUNTDOWN_TITLE_MAX);
const TargetDate = z.string().refine(isRealDate, '日期不对');

/** 本轮时区下的“今天” */
function todayKey(now: number, timeZone: string): string {
  const z = toZoned(now, timeZone);
  return `${z.year}-${String(z.month).padStart(2, '0')}-${String(z.day).padStart(2, '0')}`;
}

const CountdownToolArgs = z.object({
  title: z.string().trim().max(COUNTDOWN_TITLE_MAX).describe('倒数的是什么，用用户的原话，例如“考试”“回家”'),
  when: TimeSpec.describe('倒数到哪一天，只填日期相关的语义字段（date、relativeDays、weekday、weekOffset），不要自己算天数'),
});

/** 明确要倒数的说法：模型不能把随口提到的日子自己变成倒数日 */
const EXPLICIT_COUNTDOWN = /倒数|倒计时|还有几天|还剩几天|数着日子|数日子/;

export const createCountdown = defineCommand({
  name: 'countdowns.create',
  input: z.object({ title: Title, targetDate: TargetDate }),
  invalidates: ['countdowns'],
  tool: {
    description: '添加一个倒数日（例如“帮我倒数到 1 月 15 日考试”“离回家还有几天，帮我倒计时”），会显示在小窝和桌面的倒数卡片上。',
    parameters: CountdownToolArgs,
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as z.output<typeof CountdownToolArgs>;
      if (!args.title) return { kind: 'needs_input', missing: ['content'], question: '要倒数的是什么事呢？', partial: args };
      const date = resolveDate(args.when, ctx.baseTime, ctx.timeZone);
      if (!date.ok) {
        const question = date.reason === 'INVALID_DATE' ? '这个日期好像不存在，是哪一天呢？' : `“${args.title}”是哪一天呢？`;
        return { kind: 'needs_input', missing: ['date'], question, partial: args };
      }
      if (date.date < todayKey(ctx.baseTime, ctx.timeZone)) {
        return { kind: 'needs_input', missing: ['date'], question: `${date.date} 已经过去了，要倒数到哪一天呢？`, partial: args };
      }
      return requireExplicit(
        ctx,
        EXPLICIT_COUNTDOWN,
        { input: { title: args.title, targetDate: date.date } },
        { question: `要把“${args.title}”（${date.date}）加成倒数日吗？`, label: '加成倒数日', partial: args },
      );
    },
    summarize(result) {
      const c = result as CountdownDto;
      return `已添加倒数日“${c.title}”：${c.targetDate}`;
    },
    card(db, result) {
      const row = find(db, (result as CountdownDto).id);
      return { countdown: row ? { id: row.id, title: row.title, targetDate: row.target_date, deleted: row.deleted_at !== null } : null };
    },
    undo(result) {
      return { command: 'countdowns.delete', input: { id: (result as CountdownDto).id } };
    },
  },
  execute({ db, now, newId, meta }, input): CountdownDto {
    const id = newId();
    db.run(
      `INSERT INTO countdowns (id, title, target_date, revision, source_message_id, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
      id,
      input.title,
      input.targetDate,
      sourceMessageId(db, meta),
      now,
      now,
    );
    return mustLoad(db, id);
  },
});

export const updateCountdown = defineCommand({
  name: 'countdowns.update',
  input: z.object({ id: Id, revision: z.number().int().positive(), title: Title, targetDate: TargetDate }),
  invalidates: ['countdowns'],
  execute({ db, now }, input): CountdownDto {
    requireRevision(find(db, input.id), input.revision);
    db.run(
      'UPDATE countdowns SET title = ?, target_date = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
      input.title,
      input.targetDate,
      now,
      input.id,
    );
    return mustLoad(db, input.id);
  },
});

export const deleteCountdown = defineCommand({
  name: 'countdowns.delete',
  input: z.object({ id: Id, revision: z.number().int().positive().optional() }),
  invalidates: ['countdowns'],
  execute({ db, now }, input): CountdownDto {
    const row = find(db, input.id);
    if (row?.deleted_at != null) return toDto(row);
    requireRevision(row, input.revision);
    db.run('UPDATE countdowns SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?', now, now, input.id);
    return mustLoad(db, input.id);
  },
});

export const restoreCountdown = defineCommand({
  name: 'countdowns.restore',
  input: z.object({ id: Id }),
  invalidates: ['countdowns'],
  execute({ db, now }, input): CountdownDto {
    const row = find(db, input.id);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    if (row.deleted_at === null) return toDto(row);
    if (now - row.deleted_at > COUNTDOWN_RETENTION_MS) throw new CommandError(CommandErrorCodes.expired);
    db.run('UPDATE countdowns SET deleted_at = NULL, revision = revision + 1, updated_at = ? WHERE id = ?', now, input.id);
    return mustLoad(db, input.id);
  },
});

export const countdownCommands = [createCountdown, updateCountdown, deleteCountdown, restoreCountdown];

// ---------- 查询 ----------

/** 没删除的倒数日，按日期从近到远；过了的也在里面，由界面决定怎么显示 */
export function listCountdowns(db: Database): CountdownDto[] {
  return db
    .all<CountdownRow>(`SELECT ${COLUMNS} FROM countdowns WHERE deleted_at IS NULL ORDER BY target_date, created_at LIMIT 200`)
    .map(toDto);
}

export const countdownQueries = [
  defineQuery({
    name: 'countdowns.list',
    input: z.object({}),
    run: ({ db }) => listCountdowns(db),
  }),
];

export function purgeDeletedCountdowns(db: Database, now: number): number {
  return db.run('DELETE FROM countdowns WHERE deleted_at IS NOT NULL AND deleted_at < ?', now - COUNTDOWN_RETENTION_MS).changes;
}
