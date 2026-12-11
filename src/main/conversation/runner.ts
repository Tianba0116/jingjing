// 对话执行器：有限、可恢复的多步循环（借鉴 agent harness 的“轮 → 步 → 工具”结构）。
// 每轮：读取已提交的轮次 → 系统提示和带上的聊天记录记进会话事件日志 → 循环若干步：
// 从日志重建请求 → 请求模型 → 工具调用经工具管线执行（tool-pipeline.ts）→ 结果记进日志 →
// 最后用本地结果表达一次 → 短事务保存。模型看到的内容都在日志里。
// 查询直接执行；写操作先记账再走命令入口；删除类操作只出确认卡片，用户点了才执行。
// 业务结果只由本地卡片展示，模型文字不作为成功依据。
//
// 两种流式方案可以切换：
// - two_phase：第一步允许工具、缓冲不显示；不再调用工具时，禁用工具流式表达。
// - stream_retract：允许工具的请求直接流式显示；一旦出现工具调用，收起已显示的文字。
// 查询之后的步骤两种方案都直接流式显示（出现工具调用时收起）：看到结果后的回答就是回复，不再多请求一次。

import { z } from 'zod';
import { DEFAULT_STRATEGY, type ConversationStrategy, type LiveTurn, type ModelErrorCode } from '../../shared/contracts/chat';
import type { UsageSource } from '../../shared/contracts/usage';
import type { Clock } from '../application/clock';
import type { CommandService, ToolPrepareContext } from '../application/commands';
import type { QueryService } from '../application/queries';
import { pendingCheckin } from '../domains/proactive-threads';
import { relevantMemories } from '../domains/memories';
import { readPreferences } from '../domains/preferences';
import { activeTopics, recentClosedTopics } from '../domains/topics';
import { estimateTokens, recordUsage } from '../domains/usage';
import type { Database } from '../storage/database';
import { abandonDrafts, committedForMessage, expireDrafts, openApprovals, openDrafts, readyFlags, type ActionRow } from './actions';
import {
  finishTurn,
  loadMessage,
  loadTurn,
  markResponding,
  recentContext,
  type TurnMetrics,
  type TurnOutcome,
} from './conversation-store';
import type { ModelAdapter, ModelMessage, ModelTool } from './model-adapter';
import { chatProfile, getProfile, readingProfile, type AgentProfile } from './profiles';
import { readingSystemPrompt, systemPrompt, type PromptInfo, type ReadingContext } from './prompts';
import { deriveRequest, TurnLog, type EventPayloads, type StepUsage, type ToolResult, type ToolRisk } from './session-log';
import { defaultToolPipeline, executeBody, isPlainObject, type ExecState, type ToolEntry, type ToolOutcome, type ToolPipeline, type ToolTurn } from './tool-pipeline';

export type { PromptInfo, ReadingContext } from './prompts';
export { mergeArgs } from './tool-pipeline';

/** 推送流式文字的最小间隔，避免每个字一次 IPC */
const LIVE_THROTTLE_MS = 50;
/** 撤回前已显示的文字里是否有“已经办好”之类的声明（的观察项） */
const CLAIM_PATTERN = /已经?(设置|设好|设定|创建|建好|记下|记好|记住|安排|定好|帮你|删|取消)|设好了|记好了|搞定了?|我会(准时)?提醒你/;

export interface RunnerHooks {
  onLive(turn: LiveTurn | null): void;
  onEnded(turnId: string, errorCode: ModelErrorCode | null): void;
  /** 服务拒绝了带工具的请求（HTTP 400）：记住这个服务只能聊天 */
  onToolsRejected?(): void;
  /** 回复被纠正打断：调用方按新上下文重试这条用户消息 */
  onSuperseded?(userMessageId: string): void;
}

export interface RunOptions {
  strategy?: ConversationStrategy;
  /** 是否开放工具；所选服务已知不支持时为 false */
  tools?: boolean;
  /** 用量记录的来源：对话或快速记录 */
  source?: UsageSource;
  /** 问问这篇：只根据这份资料回答，只开放“记住”一个工具 */
  reading?: { itemId: string } | null;
  /** 使用的档案；不传时按是否在问资料选择对话或阅读档案 */
  profile?: string;
}

type CallOutcome =
  | { status: 'done'; tool: string; summary: string }
  | { status: 'read'; tool: string; summary: string }
  | { status: 'needs_input'; tool: string; question: string }
  | { status: 'needs_approval'; tool: string; question: string }
  | { status: 'failed'; tool: string; reason: string }
  | { status: 'invalid'; tool: string; detail: string }
  | { status: 'skipped'; tool: string; reason: string };

function repairNote(invalid: CallOutcome[]): string {
  const lines = invalid.map((o) => `- ${o.tool}：${o.status === 'invalid' ? o.detail : ''}`);
  return [
    '【系统】你刚才的工具调用没有通过校验，没有执行：',
    ...lines,
    '如果用户确实要做这件事，请修正参数后只重新调用有问题的那一个；没有这个工具说明你做不到，就不要再调用。',
  ].join('\n');
}

const STOPPED_TEXT = '这一轮要做的步骤太多，先做到这里';

function resultsNote(outcomes: CallOutcome[], stopped: boolean): string {
  const lines = outcomes.flatMap((o) => {
    switch (o.status) {
      case 'done':
        return [`- 已完成：${o.summary}`];
      case 'read':
        return [];
      case 'needs_input':
        return [`- 还没有执行，需要用户补充：${o.question}`];
      case 'needs_approval':
        return [`- 还没有执行，等用户在卡片上确认：${o.question}`];
      case 'failed':
        return [`- 没有完成：${o.reason}`];
      case 'skipped':
        return [`- 没有执行：${o.reason}`];
      case 'invalid':
        return ['- 没有执行：用户要的这件事你现在做不到，可以告诉对方去“小窝”或点卡片上的按钮操作'];
    }
  });
  if (stopped) lines.push(`- ${STOPPED_TEXT}，剩下的没有做`);
  return [
    lines.length > 0 ? '【系统】本轮的本地执行结果如下，以此为准：' : '【系统】上面是本轮查询到的本地结果，以此为准。',
    ...lines,
    '请根据这些结果，用一两句自然、简短的中文回复用户：办好的简单确认即可（卡片会显示详细信息）；需要补充的直接问那个问题；等确认的请用户点卡片上的按钮；没完成的如实说明。不要提到“工具”“函数”或 JSON，不要说结果里没有的事，不要编写链接。',
  ].join('\n');
}

/** 表达阶段没有结果（失败或超出请求次数）时的本地收尾文字 */
function localSummary(outcomes: CallOutcome[], stopped = false): string {
  const tail = stopped ? `${STOPPED_TEXT}。` : '';
  const questions = outcomes.flatMap((o) => (o.status === 'needs_input' ? [o.question] : []));
  if (questions.length > 0) return questions.join('\n');
  const approvals = outcomes.flatMap((o) => (o.status === 'needs_approval' ? [o.question] : []));
  const done = outcomes.flatMap((o) => (o.status === 'done' ? [o.summary] : []));
  const failed = outcomes.flatMap((o) => (o.status === 'failed' || o.status === 'skipped' ? [o.reason] : []));
  const confirm = approvals.length > 0 ? `需要你点卡片上的按钮确认：${approvals.join('；')}` : '';
  if (done.length > 0) {
    return `好啦。${done.join('；')}。${failed.length ? `另外有一项没完成：${failed.join('；')}。` : ''}${confirm ? `${confirm}。` : ''}${tail}`;
  }
  if (confirm) return `${confirm}。${tail}`;
  if (failed.length > 0) return `这次没有办成：${failed.join('；')}。${tail}`;
  if (outcomes.some((o) => o.status === 'read')) return `查到的结果在下面的卡片里。${tail}`;
  return '这件事我现在还做不到，可以去小窝里操作。';
}

function toOutcome(tool: string, risk: ToolRisk, result: ToolResult): CallOutcome {
  switch (result.status) {
    case 'done':
      return { status: risk === 'read' ? 'read' : 'done', tool, summary: result.summary };
    case 'invalid':
      return { status: 'invalid', tool, detail: result.reason };
    case 'needs_input':
    case 'needs_approval':
      return { status: result.status, tool, question: result.question };
    case 'failed':
    case 'skipped':
      return { status: result.status, tool, reason: result.reason };
  }
}

interface Collected {
  text: string;
  calls: Array<{ callId: string; name: string; args: string }>;
  ended: boolean;
  errorCode: ModelErrorCode | null;
  errorDetail?: string;
  /** 本次请求记下的用量；服务没开始回复时为空 */
  usage: StepUsage | null;
}

/** buffer：不显示；live：直接流式显示；live_retract：流式显示，出现工具调用时收起 */
type ShowMode = 'buffer' | 'live' | 'live_retract';

/** 一轮里跨步骤的执行状态：工具管线用的部分 + 执行器汇总的结果 */
interface TurnExecState extends ExecState {
  outcomes: CallOutcome[];
}

/** 一轮的可变状态 */
class TurnRun {
  visible = '';
  lastPush = 0;
  responding = false;
  readonly started = Date.now();
  readonly metrics: TurnMetrics;

  constructor(
    readonly turnId: string,
    readonly userMessageId: string,
    readonly controller: AbortController,
    strategy: ConversationStrategy | 'chat',
    readonly source: UsageSource = 'chat',
    readonly model: string | null = null,
    /** 问问这篇：资料的上下文 */
    readonly reading: ReadingContext | null = null,
    readonly serverManagedTools = false,
  ) {
    this.metrics = {
      strategy,
      requests: 0,
      firstVisibleMs: null,
      totalMs: 0,
      toolCalls: 0,
      retracted: false,
      retractedChars: 0,
      retractedClaim: false,
      promptChars: 0,
      outputChars: 0,
      repaired: false,
      expressFailed: false,
      toolsRejected: false,
      steps: 0,
      reads: 0,
      stoppedAtLimit: false,
    };
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }
}

export class ConversationRunner {
  private active: { turnId: string; controller: AbortController; serverManagedTools: boolean } | null = null;
  /** 正在执行本轮的工具调用（它们引起的上下文变化不打断本轮） */
  private executingTools = false;
  private superseded = false;
  private live: LiveTurn | null = null;
  private toolEntries: ToolEntry[] | null = null;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly hooks: RunnerHooks,
    private readonly newId: () => string = () => crypto.randomUUID(),
    private readonly timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
    /** 开放工具需要命令入口；不传时只能聊天 */
    private readonly commands: CommandService | null = null,
    /** 问问这篇：按问题取出资料的上下文（读书卡片、最相关的片段） */
    private readonly readingContext: ((itemId: string, question: string) => ReadingContext | null) | null = null,
    /** 查询工具；不传时对话里不能查询已有记录 */
    private readonly queries: QueryService | null = null,
    /** 工具调用经过的各阶段；不传时用默认管线 */
    private readonly pipeline: ToolPipeline = defaultToolPipeline(),
  ) {}

  get liveTurn(): LiveTurn | null {
    return this.live;
  }

  get busy(): boolean {
    return this.active !== null;
  }

  /** 用户点“停止”：中止网络和尚未执行的动作；已提交的结果保留 */
  stop(): void {
    this.active?.controller.abort();
  }

  /**
   * 回复生成到一半时，用户在别处纠正或忘记了内容：中断这次请求，
   * 已显示的部分标为旧回复，由调用方按新上下文重来。本轮自己的工具调用引起的变化不算。
   */
  supersede(): boolean {
    if (!this.active || this.executingTools || this.active.serverManagedTools) return false;
    this.superseded = true;
    this.active.controller.abort();
    return true;
  }

  /** 执行一个已提交（requesting 状态）的轮次；返回时轮次已结束并保存 */
  async run(turnId: string, adapter: ModelAdapter, options: RunOptions = {}): Promise<void> {
    const turn = loadTurn(this.db, turnId);
    if (!turn || turn.state !== 'requesting' || this.active) return;
    const message = loadMessage(this.db, turn.user_message_id);
    if (!message) return;
    const source = options.source ?? 'chat';
    const serverManagedTools = adapter.capabilities.serverManagedTools === true && source === 'chat' && !options.reading && !options.profile;
    const controller = new AbortController();
    this.active = { turnId, controller, serverManagedTools };
    this.superseded = false;

    const strategy = options.strategy ?? DEFAULT_STRATEGY;
    const withTools = !serverManagedTools && (options.tools ?? true) && this.commands !== null && adapter.capabilities.toolCalls;
    const reading = options.reading && this.readingContext ? this.readingContext(options.reading.itemId, message.content) : null;
    const profile = options.profile ? getProfile(options.profile) : reading ? readingProfile : chatProfile;
    const run = new TurnRun(turnId, turn.user_message_id, controller, withTools ? strategy : 'chat', source, turn.model, reading, serverManagedTools);
    const log = new TurnLog(this.db, turn.conversation_id, turnId, this.newId, () => this.clock.now());
    this.setLive(run, 'requesting');

    let outcome: TurnOutcome;
    try {
      log.append('turn/start', {
        profile: profile.id,
        strategy: withTools ? strategy : 'chat',
        baseTime: message.created_at,
        timeZone: this.timeZone,
      });
      log.append('request/context', {
        messages: recentContext(this.db, run.userMessageId).map((m) => ({ messageId: m.id, role: m.role })),
      });
      outcome = withTools
        ? await this.runWithTools(run, adapter, strategy, profile, log, {
            db: this.db,
            baseTime: message.created_at,
            timeZone: this.timeZone,
            userText: message.content,
          })
        : await this.runChat(run, adapter, log, 1);
    } catch (error) {
      console.warn('[conversation] turn failed:', error instanceof Error ? error.name : 'unknown');
      outcome = run.aborted ? { kind: 'cancelled', text: run.visible } : { kind: 'failed', text: run.visible, errorCode: 'BAD_RESPONSE' };
    }

    const superseded = this.superseded && outcome.kind === 'cancelled';
    if (superseded) outcome = { kind: 'cancelled', text: run.visible, superseded: true };
    const now = this.clock.now();
    run.metrics.totalMs = Date.now() - run.started;
    try {
      if (outcome.kind === 'completed' && withTools) abandonDrafts(this.db, turnId, now);
      log.append('turn/end', { outcome: superseded ? 'superseded' : outcome.kind });
      finishTurn(this.db, turnId, outcome, now, this.newId, run.metrics);
    } finally {
      this.active = null;
      this.live = null;
      this.hooks.onLive(null);
      this.superseded = false;
      this.hooks.onEnded(turnId, outcome.kind === 'completed' ? null : outcome.kind === 'cancelled' ? 'ABORTED' : outcome.errorCode);
      if (superseded) this.hooks.onSuperseded?.(turn.user_message_id);
    }
  }

  // ---------- 只聊天 ----------

  /** 不开放工具：一次请求直接流式回复。step 是这次请求在本轮里的步号（带工具的请求被拒、改为只聊天时不是 1） */
  private async runChat(run: TurnRun, adapter: ModelAdapter, log: TurnLog, step: number, rejected = false): Promise<TurnOutcome> {
    if (!run.serverManagedTools) {
      const message = loadMessage(this.db, run.userMessageId);
      const info = this.promptInfo(message?.content ?? '');
      const system = run.reading
        ? readingSystemPrompt(this.clock.now(), this.timeZone, info, run.reading, false)
        : systemPrompt(this.clock.now(), this.timeZone, info);
      log.append('system/message', { content: system }, { step });
    }
    if (rejected) run.metrics.toolsRejected = true;
    const result = await this.step(run, adapter, log, step, null, 'live');
    return this.chatOutcome(run, result);
  }

  private chatOutcome(run: TurnRun, result: Collected): TurnOutcome {
    if (result.ended) return { kind: 'completed', text: run.visible.trim() ? run.visible : '……' };
    if (run.aborted || result.errorCode === 'ABORTED') return { kind: 'cancelled', text: run.visible };
    return { kind: 'failed', text: run.visible, errorCode: result.errorCode ?? 'BAD_RESPONSE' };
  }

  /**
   * 一步：记 step/start 和本步的系统说明 → 从日志重建请求 → 请求模型 → 记下模型输出 →
   * 有工具调用时由 onCalls 执行（tool/call、tool/result）→ step/end。
   * entries 为空表示这一步不开放工具（只聊天或最后的表达）。
   */
  private async step(
    run: TurnRun,
    adapter: ModelAdapter,
    log: TurnLog,
    step: number,
    entries: ToolEntry[] | null,
    mode: ShowMode,
    notes: Array<EventPayloads['system/note']> = [],
    express = false,
    onCalls?: (calls: Collected['calls']) => void,
  ): Promise<Collected> {
    const started = Date.now();
    const tools = entries && entries.length > 0 ? entries.map((e) => e.tool) : undefined;
    log.append('step/start', { tools: tools?.map((t) => t.name) ?? [], ...(express ? { express: true } : {}) }, { step });
    for (const note of notes) log.append('system/note', note, { step });
    const { messages } = deriveRequest(this.db, run.turnId, step);
    const response = await this.request(run, adapter, messages, tools, mode);
    const aborted = run.aborted || response.errorCode === 'ABORTED';
    if (response.ended) {
      if (response.calls.length > 0 && mode === 'live_retract' && response.text) {
        log.append('assistant/attempt', { reason: 'retracted', chars: response.text.length }, { step });
      }
      log.append('assistant/message', { text: response.text, calls: response.calls }, { step });
      if (response.calls.length > 0) onCalls?.(response.calls);
    } else {
      log.append(
        'assistant/attempt',
        { reason: aborted ? 'aborted' : 'error', ...(response.errorCode ? { errorCode: response.errorCode } : {}), chars: response.text.length },
        { step },
      );
    }
    log.append(
      'step/end',
      {
        outcome: response.ended ? (response.calls.length > 0 ? 'tool_calls' : 'reply') : aborted ? 'aborted' : 'failed',
        usage: response.usage,
        ms: Date.now() - started,
      },
      { step },
    );
    return response;
  }

  // ---------- 开放工具：多步循环 ----------

  private async runWithTools(
    run: TurnRun,
    adapter: ModelAdapter,
    strategy: ConversationStrategy,
    profile: AgentProfile,
    log: TurnLog,
    ctx: ToolPrepareContext,
  ): Promise<TurnOutcome> {
    const now = this.clock.now();
    expireDrafts(this.db, now);
    const prior = committedForMessage(this.db, run.userMessageId).map((row) => ({ row, summary: this.summarize(row) }));
    const system = profile.systemPrompt({
      now,
      timeZone: this.timeZone,
      info: this.promptInfo(ctx.userText),
      drafts: openDrafts(this.db, now),
      approvals: openApprovals(this.db, now),
      prior,
      reading: run.reading,
    });
    log.append('system/message', { content: system }, { step: 1 });
    const entries = this.entries();
    // 模型只看到档案开放的工具；调用没开放的，由工具管线的 profile-guard 拦下
    const offered = entries.filter((e) => profile.allows({ source: e.source, name: e.name }));

    const state: TurnExecState = { ordinal: 0, writes: 0, reads: 0, done: new Map(), prior, outcomes: [] };
    let mode: ShowMode = strategy === 'stream_retract' ? 'live_retract' : 'buffer';
    let repair: string | null = null;
    let stopped = false;
    let step = 0;

    for (;;) {
      step++;
      run.metrics.steps = step;
      const notes = repair ? [{ kind: 'repair' as const, content: repair }] : [];
      const repairing = repair !== null;
      repair = null;
      let outcomes: CallOutcome[] = [];
      const showMode = mode;
      const response = await this.step(run, adapter, log, step, offered, mode, notes, false, (calls) => {
        this.setLive(run, 'executing', showMode === 'live_retract');
        if (repairing) state.outcomes = state.outcomes.filter((o) => o.status !== 'invalid');
        outcomes = this.execute(run, calls, ctx, state, log, step, profile, entries);
      });

      if (!response.ended) {
        // 服务不接受工具参数（例如模型不支持工具调用）：本轮改为只聊天，之后记住
        if (step === 1 && !run.aborted && response.errorCode === 'BAD_RESPONSE' && /^HTTP 400\b/.test(response.errorDetail ?? '')) {
          this.hooks.onToolsRejected?.();
          return this.runChat(run, adapter, log, step + 1, true);
        }
        if (run.aborted || response.errorCode === 'ABORTED') return { kind: 'cancelled', text: run.visible };
        // 前面的步骤已经执行过操作：用本地文字收尾，不让用户以为没办成
        if (state.outcomes.some((o) => o.status !== 'read' && o.status !== 'invalid')) {
          run.metrics.expressFailed = true;
          return { kind: 'completed', text: localSummary(state.outcomes) };
        }
        return this.chatOutcome(run, response);
      }

      if (response.calls.length === 0) {
        // 已经流式显示的文字就是回复
        if (mode !== 'buffer') return { kind: 'completed', text: run.visible.trim() ? run.visible : '……' };
        break;
      }

      state.outcomes.push(...outcomes);
      run.metrics.reads = state.reads;
      if (run.aborted) return { kind: 'cancelled', text: run.visible };

      const waiting = outcomes.some((o) => o.status === 'needs_input' || o.status === 'needs_approval');
      const read = outcomes.some((o) => o.status === 'read');
      const invalid = outcomes.filter((o) => o.status === 'invalid');
      let next = false;
      // 参数修复：每轮最多一次
      if (invalid.length > 0 && !run.metrics.repaired) {
        run.metrics.repaired = true;
        repair = repairNote(invalid);
        next = true;
      }
      // 查到了结果：让模型看了再决定下一步；在等用户补充或确认时停下
      if (read && !waiting) next = true;
      if (!next) break;
      // 留一次请求给最后的表达
      if (run.metrics.requests >= profile.limits.requests - 1) {
        stopped = true;
        run.metrics.stoppedAtLimit = true;
        break;
      }
      if (read) mode = 'live_retract';
    }

    if (run.aborted) return { kind: 'cancelled', text: run.visible };
    const hasResults = state.outcomes.length > 0;
    const fallback = localSummary(state.outcomes, stopped);
    if (run.metrics.requests >= profile.limits.requests) return { kind: 'completed', text: fallback };

    // 最后：禁用工具，根据本地结果表达
    const notes = hasResults ? [{ kind: 'results' as const, content: resultsNote(state.outcomes, stopped) }] : [];
    const express = await this.step(run, adapter, log, step + 1, null, 'live', notes, true);
    if (express.ended) return { kind: 'completed', text: run.visible.trim() ? run.visible : hasResults ? fallback : '……' };
    if (run.aborted || express.errorCode === 'ABORTED') return { kind: 'cancelled', text: run.visible };
    if (!hasResults) return this.chatOutcome(run, express);
    // 操作已经执行，只是表达失败：用本地文字收尾，不让用户以为没办成
    run.metrics.expressFailed = true;
    return { kind: 'completed', text: fallback };
  }

  private promptInfo(userText: string): PromptInfo {
    const prefs = readPreferences(this.db);
    return {
      nickname: prefs.nickname,
      style: prefs.style,
      topics: activeTopics(this.db),
      closedTopics: recentClosedTopics(this.db),
      memories: relevantMemories(this.db, userText, this.clock.now()),
      checkin: pendingCheckin(this.db, this.clock.now()),
    };
  }

  /** 所有可以开放给模型的工具：查询在前，命令在后；定义由两个注册表生成 */
  private entries(): ToolEntry[] {
    if (!this.toolEntries) {
      const toModel = (name: string, description: string, parameters: z.ZodType, withDraft: boolean): ModelTool => {
        const schema = z.toJSONSchema(parameters) as Record<string, unknown>;
        delete schema['$schema'];
        const properties = { ...((schema['properties'] as Record<string, unknown> | undefined) ?? {}) };
        if (withDraft) properties['draftId'] = { type: 'string', description: '补充“待补充的操作”时填对应的 draftId；新操作不要填' };
        return { name, description, parameters: { ...schema, properties } };
      };
      const queries: ToolEntry[] = (this.queries?.tools() ?? []).map((q) => ({
        tool: toModel(q.toolName, q.description, q.parameters, false),
        source: 'query',
        name: q.queryName,
      }));
      const commands: ToolEntry[] = (this.commands?.tools() ?? []).map((c) => ({
        tool: toModel(c.toolName, c.description, c.parameters, true),
        source: 'command',
        name: c.commandName,
      }));
      this.toolEntries = [...queries, ...commands];
    }
    return this.toolEntries;
  }

  private summarize(row: ActionRow): string {
    const spec = this.commands?.toolSpec(row.kind);
    try {
      return spec ? spec.summarize(JSON.parse(row.result_json ?? 'null'), readyFlags(row), this.timeZone) : row.kind;
    } catch {
      return row.kind;
    }
  }

  /** 逐个执行一步里的工具调用；同步执行，每个写入是一个独立的短事务 */
  private execute(
    run: TurnRun,
    calls: Collected['calls'],
    ctx: ToolPrepareContext,
    state: TurnExecState,
    log: TurnLog,
    step: number,
    profile: AgentProfile,
    entries: ToolEntry[],
  ): CallOutcome[] {
    this.executingTools = true;
    try {
      const turn: ToolTurn = {
        db: this.db,
        commands: this.commands,
        queries: this.queries,
        turnId: run.turnId,
        userMessageId: run.userMessageId,
        step,
        profile,
        state,
        log,
        prepare: ctx,
        timeZone: this.timeZone,
        now: () => this.clock.now(),
      };
      const outcomes: CallOutcome[] = [];
      for (const call of calls) {
        if (run.aborted) break;
        run.metrics.toolCalls++;
        outcomes.push(this.executeCall(turn, call, entries));
      }
      return outcomes;
    } finally {
      this.executingTools = false;
    }
  }

  /** 一次工具调用：先记 tool/call，经工具管线执行，再记 tool/result */
  private executeCall(turn: ToolTurn, call: Collected['calls'][number], entries: ToolEntry[]): CallOutcome {
    const tool = call.name;
    const entry = entries.find((e) => e.tool.name === tool);
    const risk: ToolRisk = entry?.source === 'query' ? 'read' : ((entry && this.commands?.toolSpec(entry.name)?.risk) ?? 'undoable');
    const operationId = this.newId();

    let args: unknown;
    let rejected: string | null = null;
    try {
      args = call.args.trim() ? JSON.parse(call.args) : {};
    } catch {
      args = call.args.slice(0, 200);
      rejected = '参数不是合法的 JSON';
    }
    if (!rejected && !isPlainObject(args)) rejected = '参数应该是一个对象';
    if (!rejected && !entry) rejected = `没有这个工具：${tool}`;

    turn.log.append(
      'tool/call',
      { callId: call.callId, tool, risk, args },
      { step: turn.step, actionId: !rejected && entry?.source === 'command' ? operationId : null },
    );
    const outcome: ToolOutcome =
      rejected || !entry
        ? { result: { status: 'invalid', reason: rejected ?? `没有这个工具：${tool}` } }
        : this.pipeline.run({ callId: call.callId, tool, entry, risk, args: args as Record<string, unknown>, operationId, turn }, executeBody);
    turn.log.append('tool/result', { callId: call.callId, tool, risk, ...outcome.result }, { step: turn.step, actionId: outcome.actionId ?? null });
    return toOutcome(tool, risk, outcome.result);
  }

  // ---------- 模型请求 ----------

  private async request(
    run: TurnRun,
    adapter: ModelAdapter,
    messages: ModelMessage[],
    tools: ModelTool[] | undefined,
    mode: ShowMode,
  ): Promise<Collected> {
    run.metrics.requests++;
    run.metrics.promptChars += messages.reduce((n, m) => n + m.content.length, 0);
    const collected: Collected = { text: '', calls: [], ended: false, errorCode: null, usage: null };
    const calls = new Map<string, { callId: string; name: string; args: string }>();
    let retracted = false;
    let reported: { promptTokens: number; completionTokens: number } | null = null;
    try {
      for await (const event of adapter.stream(
        { messages, temperature: tools ? 0.3 : 0.8, ...(tools ? { tools } : {}) },
        run.controller.signal,
      )) {
        if (event.type === 'usage') {
          reported = { promptTokens: event.promptTokens, completionTokens: event.completionTokens };
        } else if (event.type === 'text_delta') {
          collected.text += event.text;
          if (mode !== 'buffer' && !retracted) this.showText(run, collected.text);
        } else if (event.type === 'tool_delta') {
          let call = calls.get(event.callId);
          if (!call) {
            call = { callId: event.callId, name: '', args: '' };
            calls.set(event.callId, call);
          }
          if (event.name) call.name = event.name;
          call.args += event.argumentsDelta;
          if (mode === 'live_retract' && !retracted) {
            retracted = true;
            if (run.visible) {
              run.metrics.retracted = true;
              run.metrics.retractedChars += run.visible.length;
              run.metrics.retractedClaim ||= CLAIM_PATTERN.test(run.visible);
            }
            run.visible = '';
            this.setLive(run, 'executing', true);
          }
        } else if (event.type === 'end') {
          collected.ended = true;
          break;
        } else if (event.type === 'error') {
          collected.errorCode = event.code;
          if (event.detail) collected.errorDetail = event.detail;
          break;
        }
      }
      if (!collected.ended && !collected.errorCode) collected.errorCode = run.aborted ? 'ABORTED' : 'BAD_RESPONSE';
    } catch (error) {
      console.warn('[conversation] stream failed:', error instanceof Error ? error.name : 'unknown');
      collected.errorCode = run.aborted ? 'ABORTED' : 'NETWORK';
    }
    if (run.aborted && !collected.ended) collected.errorCode = 'ABORTED';
    collected.calls = [...calls.values()].filter((c) => c.name);
    run.metrics.outputChars += collected.text.length + collected.calls.reduce((n, c) => n + c.args.length, 0);
    collected.usage = this.recordRequestUsage(run, messages, tools, collected, reported);
    return collected;
  }

  /** 每次请求记录用量：服务返回值优先；否则只要服务开始回复了就按字数估算 */
  private recordRequestUsage(
    run: TurnRun,
    messages: ModelMessage[],
    tools: ModelTool[] | undefined,
    collected: Collected,
    reported: { promptTokens: number; completionTokens: number } | null,
  ): StepUsage | null {
    const output = collected.text + collected.calls.map((c) => c.name + c.args).join('');
    if (!reported && !collected.ended && !output) return null;
    const usage: StepUsage = {
      promptTokens:
        reported?.promptTokens ??
        estimateTokens(messages.map((m) => m.content).join('\n')) + (tools ? estimateTokens(JSON.stringify(tools)) : 0),
      completionTokens: reported?.completionTokens ?? estimateTokens(output),
      estimated: !reported,
    };
    try {
      recordUsage(this.db, { source: run.source, model: run.model, ...usage }, this.clock.now(), this.timeZone, this.newId);
    } catch (error) {
      console.warn('[conversation] usage record failed:', error instanceof Error ? error.name : 'unknown');
    }
    return usage;
  }

  private showText(run: TurnRun, text: string): void {
    run.visible = text;
    if (!run.responding) {
      run.responding = true;
      markResponding(this.db, run.turnId);
    }
    if (run.metrics.firstVisibleMs === null && text) run.metrics.firstVisibleMs = Date.now() - run.started;
    const now = Date.now();
    if (now - run.lastPush >= LIVE_THROTTLE_MS) {
      run.lastPush = now;
      this.setLive(run, 'responding');
    }
  }

  private setLive(run: TurnRun, phase: LiveTurn['phase'], retracted = false): void {
    const turn: LiveTurn = {
      turnId: run.turnId,
      userMessageId: run.userMessageId,
      phase,
      text: run.visible,
      ...(retracted || run.metrics.retracted ? { retracted: true } : {}),
    };
    this.live = turn;
    this.hooks.onLive(turn);
  }
}
