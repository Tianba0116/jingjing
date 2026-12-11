// 主动陪伴的一次决定：没有用户消息，由本地挑好的依据开始。
// 和对话一样，模型看到的内容（系统提示、每一步的调用和结果）都先记进会话事件日志，
// 每次请求由 deriveRequest 从日志重建，所以可以核对和回放。
// 模型只能查询本机记录、从候选里选一个写一句话，或者决定不说；不能写任何记录。
// 没有模型、用量到上限、请求失败或超时、说法不合规时，都改用本地模板。

import type { UsageSource } from '../../shared/contracts/usage';
import type { Clock } from '../application/clock';
import type { QueryService } from '../application/queries';
import { localDate } from '../domains/brief';
import { relevantMemories } from '../domains/memories';
import { acceptableText, templateText, type ProactiveCandidate } from '../domains/proactive';
import type { ProactiveFeedback } from '../../shared/contracts/proactive';
import { readPreferences } from '../domains/preferences';
import { estimateTokens, recordUsage } from '../domains/usage';
import type { Database } from '../storage/database';
import type { ModelAdapter, ModelMessage, ModelTool } from './model-adapter';
import { proactiveProfile } from './profiles';
import type { ProactivePromptContext } from './prompts';
import { deriveRequest, TurnLog, type ToolResult } from './session-log';
import { z } from 'zod';

export const PROACTIVE_CONVERSATION = 'proactive';
/** 整次决定（含查询）最多等这么久 */
export const PROACTIVE_TIMEOUT_MS = 20_000;
const SOURCE: UsageSource = 'proactive';

export const SHARE_TOOL = 'companion_share';
export const QUIET_TOOL = 'companion_stay_quiet';

const DECISION_TOOLS: ModelTool[] = [
  {
    name: SHARE_TOOL,
    description: '决定说一句话：从依据里选一个，写下要说的那句话。',
    parameters: {
      type: 'object',
      properties: {
        candidate: { type: 'string', description: '依据的编号，例如 c1' },
        text: { type: 'string', description: '要说的一句话，不超过 40 个字' },
      },
      required: ['candidate', 'text'],
    },
  },
  {
    name: QUIET_TOOL,
    description: '决定现在不说话。',
    parameters: { type: 'object', properties: { reason: { type: 'string', description: '为什么不说（只记在日志里）' } } },
  },
];

const ShareArgs = z.object({ candidate: z.string().max(20), text: z.string().max(400) });

export type ProactiveDecision =
  | { kind: 'say'; candidate: ProactiveCandidate; text: string; source: 'model' | 'template' }
  | { kind: 'quiet' };

export interface ProactiveModel {
  adapter: ModelAdapter;
  model: string | null;
  /** 这个服务能用工具：不能时只请它写一句话 */
  tools: boolean;
}

export interface ProactiveRunnerDeps {
  db: Database;
  clock: Clock;
  queries: QueryService | null;
  newId: () => string;
  timeZone: string;
}

interface Call {
  callId: string;
  name: string;
  args: string;
}

interface Collected {
  text: string;
  calls: Call[];
  ok: boolean;
}

const RESPONSE_TEXT: Record<ProactiveFeedback, string> = {
  open: '点开看了',
  later: '说稍后',
  less: '说这类少一点',
  dismiss: '收起了',
};

/** 写那句话时给模型的参考：和候选有关的记忆（最多 3 条）、她最近 5 次说的话和你的回应 */
export function proactiveContext(
  db: Database,
  candidates: Array<Pick<ProactiveCandidate, 'title' | 'detail'>>,
  now: number,
  timeZone: string,
): ProactivePromptContext {
  const memories = relevantMemories(db, candidates.map((c) => c.title).join(' '), now, 3).map((m) => ({ content: m.content, date: m.eventDate }));
  const recent = db
    .all<{ text: string; created_at: number; feedback: ProactiveFeedback | null; message_id: string | null }>(
      `SELECT text, created_at, feedback, message_id FROM proactive_deliveries
       WHERE state IN ('shown', 'unknown') AND text IS NOT NULL ORDER BY created_at DESC LIMIT 5`,
    )
    .map((r) => {
      const replied = r.message_id !== null && db.get(`SELECT 1 FROM messages m WHERE m.role = 'user' AND m.created_at >= (SELECT created_at FROM messages WHERE id = ?) LIMIT 1`, r.message_id);
      return {
        date: localDate(r.created_at, timeZone),
        text: r.text,
        response: replied ? '接着聊了' : r.feedback ? RESPONSE_TEXT[r.feedback] : '没有回应',
      };
    });
  return { memories, recent };
}

export class ProactiveRunner {
  constructor(private readonly deps: ProactiveRunnerDeps) {}

  /**
   * 决定说什么。turnId 用这一次的 id，日志里能按它找到。
   * model 为 null（没配模型、用量到上限）时直接用模板。
   */
  async decide(turnId: string, candidates: ProactiveCandidate[], model: ProactiveModel | null): Promise<ProactiveDecision> {
    const { db, clock, newId, timeZone } = this.deps;
    const first = candidates[0];
    if (!first) return { kind: 'quiet' };
    const log = new TurnLog(db, PROACTIVE_CONVERSATION, turnId, newId, () => clock.now());
    const template = (reason: string): ProactiveDecision => {
      log.append('turn/end', { outcome: 'template', reason });
      return { kind: 'say', candidate: first, text: templateText(first), source: 'template' };
    };

    const withTools = !!model?.tools;
    const prefs = readPreferences(db);
    log.append('turn/start', { profile: proactiveProfile.id, strategy: 'proactive', baseTime: clock.now(), timeZone });
    log.append('system/message', {
      content: proactiveProfile.systemPrompt({
        now: clock.now(),
        timeZone,
        info: { nickname: prefs.nickname, style: prefs.style, topics: [], closedTopics: [], memories: [] },
        drafts: [],
        approvals: [],
        prior: [],
        reading: null,
        proactive: { candidates, withTools, context: proactiveContext(db, candidates, clock.now(), timeZone) },
      }),
    });
    // 有些服务要求至少有一条用户消息
    log.append('request/trigger', { content: '（现在没有人在和你聊天。请按系统提示决定要不要说、说什么。）' });
    if (!model) return template('no_model');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROACTIVE_TIMEOUT_MS);
    try {
      const queryTools = withTools ? this.queryTools() : [];
      let reads = 0;
      for (let step = 1; step <= proactiveProfile.limits.requests; step++) {
        const last = step === proactiveProfile.limits.requests;
        // 最后一次请求只能做决定，不能再查
        const tools = withTools ? [...(last ? [] : queryTools), ...DECISION_TOOLS] : [];
        if (step > 1) {
          log.append('system/note', { kind: 'results', content: '【系统】请现在做决定：调用 companion_share 或 companion_stay_quiet。' }, { step });
        }
        log.append('step/start', { tools: tools.map((t) => t.name) }, { step });
        const started = clock.now();
        const { messages } = deriveRequest(db, turnId, step);
        const collected = await this.request(model, messages, tools.length ? tools : undefined, controller.signal);
        log.append('assistant/message', { text: collected.text, calls: collected.calls }, { step });
        log.append('step/end', { outcome: collected.ok ? (collected.calls.length ? 'tool_calls' : 'reply') : 'failed', usage: null, ms: clock.now() - started }, { step });
        if (!collected.ok) return template(controller.signal.aborted ? 'timeout' : 'request_failed');

        if (!withTools) {
          const text = acceptableText(collected.text);
          if (!text) return template('text_rejected');
          log.append('turn/end', { outcome: 'say' });
          return { kind: 'say', candidate: first, text, source: 'model' };
        }
        if (collected.calls.length === 0) return template('no_decision');

        for (const call of collected.calls) {
          if (call.name === QUIET_TOOL) {
            this.logCall(log, step, call, { status: 'done', summary: '决定这次不说' });
            log.append('turn/end', { outcome: 'quiet' });
            return { kind: 'quiet' };
          }
          if (call.name === SHARE_TOOL) {
            const parsed = ShareArgs.safeParse(parseArgs(call.args));
            const candidate = parsed.success ? candidates.find((c) => c.key === parsed.data.candidate.trim()) : undefined;
            if (!parsed.success || !candidate) {
              this.logCall(log, step, call, { status: 'invalid', reason: '没有这个依据' });
              continue;
            }
            const text = acceptableText(parsed.data.text);
            if (!text) {
              this.logCall(log, step, call, { status: 'done', summary: '这句话不合要求，改用本地模板' });
              log.append('turn/end', { outcome: 'template', reason: 'text_rejected' });
              return { kind: 'say', candidate, text: templateText(candidate), source: 'template' };
            }
            this.logCall(log, step, call, { status: 'done', summary: `决定说：${text}` });
            log.append('turn/end', { outcome: 'say' });
            return { kind: 'say', candidate, text, source: 'model' };
          }
          if (!queryTools.some((t) => t.name === call.name)) {
            this.logCall(log, step, call, { status: 'invalid', reason: `没有这个工具：${call.name}` });
            continue;
          }
          if (reads >= proactiveProfile.limits.reads) {
            this.logCall(log, step, call, { status: 'skipped', reason: '查询次数到上限了' });
            continue;
          }
          reads++;
          this.logCall(log, step, call, this.runQuery(call));
        }
      }
      return template('no_decision');
    } finally {
      clearTimeout(timer);
    }
  }

  private queryTools(): ModelTool[] {
    return (this.deps.queries?.tools() ?? [])
      .filter((q) => proactiveProfile.allows({ source: 'query', name: q.queryName }))
      .map((q) => {
        const schema = z.toJSONSchema(q.parameters) as Record<string, unknown>;
        delete schema['$schema'];
        return { name: q.toolName, description: q.description, parameters: schema };
      });
  }

  private runQuery(call: Call): ToolResult {
    const result = this.deps.queries?.runTool(call.name, parseArgs(call.args), this.deps.timeZone);
    if (!result) return { status: 'failed', reason: '查询不可用' };
    if (!result.ok) return { status: 'invalid', reason: result.detail };
    // 查到的是用户本机的数据：给模型看时放进 <data>
    return { status: 'done', summary: result.output.summary, data: result.output.data, untrusted: true };
  }

  private logCall(log: TurnLog, step: number, call: Call, result: ToolResult): void {
    const risk = 'read' as const;
    log.append('tool/call', { callId: call.callId, tool: call.name, risk, args: parseArgs(call.args) }, { step });
    log.append('tool/result', { callId: call.callId, tool: call.name, risk, ...result }, { step });
  }

  private async request(model: ProactiveModel, messages: ModelMessage[], tools: ModelTool[] | undefined, signal: AbortSignal): Promise<Collected> {
    const calls = new Map<string, Call>();
    let text = '';
    let ended = false;
    let failed = false;
    let reported: { promptTokens: number; completionTokens: number } | null = null;
    try {
      for await (const event of model.adapter.stream({ messages, temperature: 0.8, maxTokens: 300, ...(tools ? { tools } : {}) }, signal)) {
        if (event.type === 'usage') reported = { promptTokens: event.promptTokens, completionTokens: event.completionTokens };
        else if (event.type === 'text_delta') text += event.text;
        else if (event.type === 'tool_delta') {
          const call = calls.get(event.callId) ?? { callId: event.callId, name: '', args: '' };
          calls.set(event.callId, call);
          if (event.name) call.name = event.name;
          call.args += event.argumentsDelta;
        } else if (event.type === 'end') {
          ended = true;
          break;
        } else if (event.type === 'error') {
          failed = true;
          break;
        }
      }
    } catch (error) {
      console.warn('[proactive] stream failed:', error instanceof Error ? error.name : 'unknown');
      failed = true;
    }
    const done = [...calls.values()].filter((c) => c.name);
    this.recordUsage(model, messages, tools, text + done.map((c) => c.name + c.args).join(''), reported, ended);
    return { text, calls: done, ok: ended && !failed };
  }

  private recordUsage(
    model: ProactiveModel,
    messages: ModelMessage[],
    tools: ModelTool[] | undefined,
    output: string,
    reported: { promptTokens: number; completionTokens: number } | null,
    ended: boolean,
  ): void {
    if (!reported && !ended && !output) return;
    const { db, clock, timeZone, newId } = this.deps;
    try {
      recordUsage(
        db,
        {
          source: SOURCE,
          model: model.model,
          promptTokens:
            reported?.promptTokens ?? estimateTokens(messages.map((m) => m.content).join('\n')) + (tools ? estimateTokens(JSON.stringify(tools)) : 0),
          completionTokens: reported?.completionTokens ?? estimateTokens(output),
          estimated: !reported,
        },
        clock.now(),
        timeZone,
        newId,
      );
    } catch (error) {
      console.warn('[proactive] usage record failed:', error instanceof Error ? error.name : 'unknown');
    }
  }
}

function parseArgs(raw: string): unknown {
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return raw.slice(0, 200);
  }
}
