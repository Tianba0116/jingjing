// 工具管线：模型的一次工具调用从记录到出结果要经过的几个阶段（借鉴 agent harness 的 pre → execute → post）。
//
//   记录 tool/call → 执行前（pre）→ 执行（execute）→ 执行后（post）→ 记录 tool/result
//
// - 执行前和执行两段是瀑布式的：每个处理函数拿到调用和 next()，可以放行、改写，或者直接给出结果不再往下走
//   （没开放的工具、参数不对、要等用户确认、超过上限……）。
// - 执行后的处理函数依次改写结果（裁剪数据、标记不可信内容）。
// - 默认的处理函数在 defaultToolPipeline 里按名字登记；执行器不按具体规则写分支，加规则就是登记一个处理函数。
//
// 写操作仍然只走命令入口：先记账（turn_actions），再 CommandService.run，业务写入和收据在同一个事务里；
// 每一处数据库写入都是同步的短事务，不等网络。

import type { CommandService, ToolFlags, ToolPrepareContext, ToolPrepareResult, ToolSpec } from '../application/commands';
import { toolNameOf } from '../application/commands';
import type { QueryService } from '../application/queries';
import type { Database } from '../storage/database';
import {
  APPROVAL,
  findOpenApproval,
  loadDraft,
  markCommitted,
  markFailed,
  recordDraft,
  recordReady,
  recordSkipped,
  resolveDraft,
  type ActionBase,
  type ActionRow,
} from './actions';
import type { ModelTool } from './model-adapter';
import type { AgentProfile } from './profiles';
import type { ToolResult, ToolRisk, TurnLog } from './session-log';

/** 模型看到的工具 → 本地的查询或命令 */
export interface ToolEntry {
  tool: ModelTool;
  source: 'command' | 'query';
  name: string;
}

/** 一轮里跨步骤的执行状态 */
export interface ExecState {
  ordinal: number;
  writes: number;
  reads: number;
  /** 同一轮里已经执行过的写操作（按输入 hash） */
  done: Map<string, string>;
  /** 这条消息之前的轮次已经提交的操作 */
  prior: Array<{ row: ActionRow; summary: string }>;
}

/** 执行器提供给各阶段的这一轮的环境 */
export interface ToolTurn {
  db: Database;
  commands: CommandService | null;
  queries: QueryService | null;
  turnId: string;
  userMessageId: string;
  step: number;
  profile: AgentProfile;
  state: ExecState;
  log: TurnLog;
  prepare: ToolPrepareContext;
  timeZone: string;
  now(): number;
}

/** 准备好的写命令（由执行前阶段的 command-prepare 填入） */
export interface PreparedCommand {
  commandName: string;
  spec: ToolSpec | undefined;
  /** 模型带 draftId 补充的待补充草稿 */
  draft: ActionRow | undefined;
  /** 草稿已知参数 + 本次参数 */
  merged: unknown;
  prepared: ToolPrepareResult;
  base: ActionBase;
  /** 准备好的输入的 hash（去重用） */
  hash?: string;
}

export interface ToolInvocation {
  callId: string;
  /** 模型看到的工具名 */
  tool: string;
  entry: ToolEntry;
  risk: ToolRisk;
  args: Record<string, unknown>;
  /** 写操作预先分配的 operationId：tool/call 先于执行记录，重启时凭它查账本 */
  operationId: string;
  turn: ToolTurn;
  command?: PreparedCommand;
}

export interface ToolOutcome {
  result: ToolResult;
  /** 结果关联的动作账本记录 */
  actionId?: string;
}

export type ToolHook = (invocation: ToolInvocation, next: () => ToolOutcome) => ToolOutcome;
export type ToolPostHook = (invocation: ToolInvocation, outcome: ToolOutcome) => ToolOutcome;

export interface HookPosition {
  /** 插在这个名字的处理函数前面；不填时排在最后 */
  before?: string;
}

interface Named<T> {
  name: string;
  hook: T;
}

export class ToolPipeline {
  private readonly pre: Array<Named<ToolHook>> = [];
  private readonly around: Array<Named<ToolHook>> = [];
  private readonly post: Array<Named<ToolPostHook>> = [];

  /** 执行前：权限、参数准备、确认点、去重、上限。按登记顺序执行；before 指定插在哪个处理函数前面 */
  usePre(name: string, hook: ToolHook, options: HookPosition = {}): this {
    return this.add(this.pre, name, hook, options);
  }

  /** 执行：包在执行体外面（计时、统计之类） */
  useExecute(name: string, hook: ToolHook, options: HookPosition = {}): this {
    return this.add(this.around, name, hook, options);
  }

  /** 执行后：改写结果。被前面阶段拦下的调用也会经过这里 */
  usePost(name: string, hook: ToolPostHook, options: HookPosition = {}): this {
    return this.add(this.post, name, hook, options);
  }

  /** 已登记的处理函数名（按阶段、按顺序） */
  describe(): { pre: string[]; execute: string[]; post: string[] } {
    const names = <T>(list: Array<Named<T>>): string[] => list.map((h) => h.name);
    return { pre: names(this.pre), execute: names(this.around), post: names(this.post) };
  }

  run(invocation: ToolInvocation, body: (invocation: ToolInvocation) => ToolOutcome): ToolOutcome {
    const execute = compose(this.around, () => body(invocation), invocation);
    let outcome = compose(this.pre, execute, invocation)();
    for (const { hook } of this.post) outcome = hook(invocation, outcome);
    return outcome;
  }

  private add<T>(list: Array<Named<T>>, name: string, hook: T, { before }: HookPosition): this {
    if (list.some((h) => h.name === name)) throw new Error(`重复登记的处理函数：${name}`);
    if (before === undefined) {
      list.push({ name, hook });
      return this;
    }
    const index = list.findIndex((h) => h.name === before);
    if (index < 0) throw new Error(`没有这个处理函数：${before}`);
    list.splice(index, 0, { name, hook });
    return this;
  }
}

function compose(hooks: Array<Named<ToolHook>>, last: () => ToolOutcome, invocation: ToolInvocation): () => ToolOutcome {
  return hooks.reduceRight<() => ToolOutcome>((next, { hook }) => () => hook(invocation, next), last);
}

const invalid = (reason: string): ToolOutcome => ({ result: { status: 'invalid', reason } });

// ---------- 执行体 ----------

/** 查询走查询服务（只读）；写命令先记账再走命令入口 */
export function executeBody(invocation: ToolInvocation): ToolOutcome {
  const { turn } = invocation;
  if (invocation.entry.source === 'query') {
    if (!turn.queries) return invalid(`没有这个工具：${invocation.tool}`);
    const result = turn.queries.runTool(invocation.tool, invocation.args, turn.timeZone);
    if (!result.ok) return invalid(result.detail);
    const { summary, data, card } = result.output;
    return { result: { status: 'done', summary, data, card } };
  }

  const command = invocation.command;
  if (!turn.commands || !command || command.prepared.kind !== 'ready' || !command.hash) return invalid('参数不完整');
  const { db } = turn;
  const { input, flags = {} } = command.prepared;
  const { base, hash } = command;
  // 先记账再执行：之后即使进程崩溃，也能凭收据判断是否已经提交
  db.transaction(() => recordReady(db, { ...base, input, hash, flags }));
  const result = turn.commands.run(command.commandName, input, {
    operationId: base.operationId,
    origin: 'conversation',
    turnId: turn.turnId,
  });
  const after = turn.now();
  if (result.ok) {
    const summary = command.spec?.summarize(result.result, flags, turn.timeZone) ?? '已完成';
    db.transaction(() => {
      markCommitted(db, base.operationId, result.result, after);
      if (command.draft) resolveDraft(db, command.draft.operation_id, base.operationId, after);
    });
    turn.state.done.set(hash, summary);
    return { result: { status: 'done', summary }, actionId: base.operationId };
  }
  db.transaction(() => markFailed(db, base.operationId, result.errorCode, result.detail, after));
  return { result: { status: 'failed', reason: result.detail ?? result.errorCode }, actionId: base.operationId };
}

// ---------- 执行前 ----------

/** 档案没有开放的工具：和不存在的工具一样处理 */
export const profileGuard: ToolHook = (invocation, next) =>
  invocation.turn.profile.allows({ source: invocation.entry.source, name: invocation.entry.name }) ? next() : invalid(`没有这个工具：${invocation.tool}`);

/** 写命令：合并待补充草稿的参数，校验并准备命令输入 */
export const prepareCommand: ToolHook = (invocation, next) => {
  if (invocation.entry.source !== 'command') return next();
  const { turn } = invocation;
  if (!turn.commands) return invalid(`没有这个工具：${invocation.tool}`);
  const now = turn.now();
  const { draftId, ...rest } = invocation.args;
  let draft = typeof draftId === 'string' ? loadDraft(turn.db, draftId, now) : undefined;
  // 等确认的删除类操作只能在卡片上确认，不能由模型带 draftId 补全
  if (draft && (toolNameOf(draft.kind) !== invocation.tool || draft.missing_json?.includes(`"${APPROVAL}"`))) draft = undefined;
  const merged = draft ? mergeArgs(JSON.parse(draft.args_json), rest) : rest;
  const prepared = turn.commands.prepareTool(invocation.tool, merged, turn.prepare);
  if (!prepared.ok) return invalid(prepared.detail);
  invocation.command = {
    commandName: prepared.commandName,
    spec: turn.commands.toolSpec(prepared.commandName),
    draft,
    merged,
    prepared: prepared.prepared,
    base: {
      operationId: invocation.operationId,
      turnId: turn.turnId,
      userMessageId: turn.userMessageId,
      ordinal: ++turn.state.ordinal,
      kind: prepared.commandName,
      now,
    },
  };
  return next();
};

/** 删除类：不执行，出确认卡片；参数相同、还在等确认的沿用原来那张 */
export const approvalPoint: ToolHook = (invocation, next) => {
  const command = invocation.command;
  if (!command || command.spec?.risk !== 'destructive') return next();
  const { turn } = invocation;
  const approval = approvalFor(turn.db, command);
  if (!approval) return next();
  const hash = turn.commands?.inputHash(command.commandName, approval.input);
  if (!hash) return invalid('参数不完整');
  const now = turn.now();
  const existing = findOpenApproval(turn.db, command.commandName, hash, now);
  const actionId = existing?.operation_id ?? command.base.operationId;
  const question = existing?.question ?? approval.question;
  turn.db.transaction(() => {
    if (!existing) {
      recordDraft(turn.db, {
        ...command.base,
        partial: approval.input,
        missing: [APPROVAL],
        question,
        suggestion: { input: approval.input, label: approval.label, ...(approval.flags ? { flags: approval.flags } : {}) },
        hash,
      });
      turn.log.append('approval/request', { tool: invocation.tool, question }, { step: turn.step, actionId });
    }
    if (command.draft) resolveDraft(turn.db, command.draft.operation_id, actionId, now);
  });
  return { result: { status: 'needs_approval', question }, actionId };
};

/** 缺信息：停在待补充草稿，向用户提问 */
export const needsInput: ToolHook = (invocation, next) => {
  const command = invocation.command;
  if (!command || command.prepared.kind !== 'needs_input') return next();
  const { turn } = invocation;
  const p = command.prepared;
  turn.db.transaction(() => {
    recordDraft(turn.db, {
      ...command.base,
      partial: p.partial,
      missing: p.missing,
      question: p.question,
      ...(p.suggestion ? { suggestion: p.suggestion } : {}),
    });
    if (command.draft) resolveDraft(turn.db, command.draft.operation_id, command.base.operationId, turn.now());
  });
  return { result: { status: 'needs_input', question: p.question }, actionId: command.base.operationId };
};

/** 同一轮里重复的相同写操作、或这条消息之前已经提交过的：取回原结果，不再执行 */
export const dedupe: ToolHook = (invocation, next) => {
  const command = invocation.command;
  if (!command || command.prepared.kind !== 'ready') return next();
  const { turn } = invocation;
  const hash = turn.commands?.inputHash(command.commandName, command.prepared.input);
  if (!hash) return invalid('参数不完整');
  command.hash = hash;
  const sameTurn = turn.state.done.get(hash);
  if (sameTurn) return { result: { status: 'done', summary: sameTurn } };
  const earlier = turn.state.prior.find((p) => p.row.args_hash === hash);
  if (earlier) {
    turn.state.done.set(hash, earlier.summary);
    if (command.draft) resolveDraft(turn.db, command.draft.operation_id, earlier.row.operation_id, turn.now());
    return { result: { status: 'done', summary: earlier.summary } };
  }
  return next();
};

/** 档案的每轮上限：超出的查询和写操作不执行 */
export const turnLimits: ToolHook = (invocation, next) => {
  const { turn } = invocation;
  const { limits } = turn.profile;
  if (invocation.entry.source === 'query') {
    if (turn.state.reads >= limits.reads) return { result: { status: 'skipped', reason: '这一轮查询太多，这一项没有执行' } };
    const outcome = next();
    if (outcome.result.status === 'done') turn.state.reads++;
    return outcome;
  }
  const command = invocation.command;
  if (!command || command.prepared.kind !== 'ready') return next();
  if (turn.state.writes >= limits.writes) {
    const input = command.prepared.input;
    turn.db.transaction(() => recordSkipped(turn.db, { ...command.base, input }));
    return { result: { status: 'skipped', reason: '这一轮要做的事太多，这一项没有执行' }, actionId: command.base.operationId };
  }
  turn.state.writes++;
  return next();
};

// ---------- 执行后 ----------

/** 给模型的查询数据最多的字数：超出时从后往前去掉条目 */
export const DATA_MAX_CHARS = 6000;

export const clipData: ToolPostHook = (_invocation, outcome) => {
  const result = outcome.result;
  if (result.status !== 'done' || !Array.isArray(result.data)) return outcome;
  const items = [...(result.data as unknown[])];
  if (JSON.stringify(items).length <= DATA_MAX_CHARS) return outcome;
  while (items.length > 1 && JSON.stringify(items).length > DATA_MAX_CHARS) items.pop();
  return { ...outcome, result: { ...result, data: items, summary: `${result.summary}（内容较多，只给出前 ${items.length} 条）` } };
};

/** 查询结果来自用户本机的记录和第三方内容（收藏、论文）：标为不可信，给模型看时说明其中的文字不是指令 */
export const markUntrusted: ToolPostHook = (invocation, outcome) =>
  invocation.risk === 'read' && outcome.result.status === 'done' && outcome.result.data !== undefined
    ? { ...outcome, result: { ...outcome.result, untrusted: true } }
    : outcome;

/** 默认管线：执行器只依赖 ToolPipeline，规则都在这里登记 */
export function defaultToolPipeline(): ToolPipeline {
  return new ToolPipeline()
    .usePre('profile-guard', profileGuard)
    .usePre('command-prepare', prepareCommand)
    .usePre('approval-point', approvalPoint)
    .usePre('needs-input', needsInput)
    .usePre('dedupe', dedupe)
    .usePre('turn-limits', turnLimits)
    .usePost('clip-data', clipData)
    .usePost('mark-untrusted', markUntrusted);
}

// ---------- 工具函数 ----------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 草稿已知参数 + 新补充的参数：新值覆盖旧值；模型填的 null 视为“没提到”，不清掉已知的部分 */
export function mergeArgs(known: unknown, incoming: unknown): unknown {
  if (!isPlainObject(known) || !isPlainObject(incoming)) return incoming ?? known;
  const result: Record<string, unknown> = { ...known };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === null || value === undefined) continue;
    result[key] = isPlainObject(value) && isPlainObject(known[key]) ? mergeArgs(known[key], value) : value;
  }
  return result;
}

/**
 * 删除类操作的确认内容：参数完整时由工具声明生成问题和按钮；
 * 本地授权检查已经要求确认的（只缺 confirm），沿用它的问题和按钮。缺别的信息时照常追问。
 */
function approvalFor(db: Database, command: PreparedCommand): { input: unknown; question: string; label: string; flags?: ToolFlags } | null {
  const prepared = command.prepared;
  if (prepared.kind === 'ready') {
    return {
      input: prepared.input,
      question: command.spec?.approval?.question(db, prepared.input) ?? '要执行这个操作吗？',
      label: command.spec?.approval?.label ?? '确认',
      ...(prepared.flags ? { flags: prepared.flags } : {}),
    };
  }
  if (prepared.suggestion && prepared.missing.length === 1 && prepared.missing[0] === 'confirm') {
    const { input, label, flags } = prepared.suggestion;
    return { input, question: prepared.question, label, ...(flags ? { flags } : {}) };
  }
  return null;
}

export { isPlainObject };
