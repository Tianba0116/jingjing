// Agent 档案：一种用法开放哪些工具、每轮的上限、用什么系统提示。
// 执行器只依赖这个接口；新增一种用法（例如定时的主动陪伴）就是登记一个新档案。

import type { ActionRow } from './actions';
import {
  proactiveSystemPrompt,
  readingSystemPrompt,
  toolSystemPrompt,
  type PromptInfo,
  type ProactivePromptCandidate,
  type ProactivePromptContext,
  type ReadingContext,
} from './prompts';

export interface ProfileLimits {
  /** 每轮最多的模型请求（含最后的表达） */
  requests: number;
  /** 每轮最多的写操作 */
  writes: number;
  /** 每轮最多的查询 */
  reads: number;
}

export interface ProfilePromptContext {
  now: number;
  timeZone: string;
  info: PromptInfo;
  /** 等待补充信息的草稿 */
  drafts: ActionRow[];
  /** 等用户在卡片上确认的删除类操作 */
  approvals: ActionRow[];
  /** 这条消息之前已经完成的操作 */
  prior: Array<{ summary: string }>;
  /** 问问这篇：资料的上下文 */
  reading: ReadingContext | null;
  /** 主动陪伴：可以说的依据 */
  proactive?: { candidates: ProactivePromptCandidate[]; withTools: boolean; context: ProactivePromptContext };
}

export interface AgentProfile {
  readonly id: string;
  readonly limits: ProfileLimits;
  /** 是否开放这个工具：source 区分写命令和查询，name 是命令或查询的名字 */
  allows(tool: { source: 'command' | 'query'; name: string }): boolean;
  systemPrompt(ctx: ProfilePromptContext): string;
}

/** 对话窗口：所有开放给模型的查询和命令 */
export const chatProfile: AgentProfile = {
  id: 'chat',
  limits: { requests: 6, writes: 4, reads: 8 },
  allows: () => true,
  systemPrompt: (ctx) => toolSystemPrompt(ctx.now, ctx.timeZone, ctx.info, ctx.drafts, ctx.prior, ctx.approvals),
};

/** 问问这篇：只根据资料回答；唯一的操作是用户明确说“记住……”时记下一条 */
const READING_COMMANDS = new Set(['memories.create']);

export const readingProfile: AgentProfile = {
  id: 'reading',
  limits: { requests: 3, writes: 1, reads: 0 },
  allows: (tool) => tool.source === 'command' && READING_COMMANDS.has(tool.name),
  systemPrompt(ctx) {
    if (!ctx.reading) throw new Error('reading profile needs a document');
    return readingSystemPrompt(ctx.now, ctx.timeZone, ctx.info, ctx.reading, true);
  },
};

/**
 * 主动陪伴：没有用户消息的一次受限 agent。只开放查询（最多 4 次）和两个决定工具，没有写操作；
 * 最多 2 次请求：第二次只能做决定。
 */
export const proactiveProfile: AgentProfile = {
  id: 'proactive',
  limits: { requests: 2, writes: 0, reads: 4 },
  allows: (tool) => tool.source === 'query',
  systemPrompt(ctx) {
    if (!ctx.proactive) throw new Error('proactive profile needs candidates');
    return proactiveSystemPrompt(ctx.now, ctx.timeZone, ctx.info, ctx.proactive.candidates, ctx.proactive.withTools, ctx.proactive.context);
  },
};

const registry = new Map<string, AgentProfile>([
  [chatProfile.id, chatProfile],
  [readingProfile.id, readingProfile],
  [proactiveProfile.id, proactiveProfile],
]);

export function registerProfile(profile: AgentProfile): void {
  if (registry.has(profile.id)) throw new Error(`重复登记档案 ${profile.id}`);
  registry.set(profile.id, profile);
}

export function getProfile(id: string): AgentProfile {
  const profile = registry.get(id);
  if (!profile) throw new Error(`没有这个档案：${id}`);
  return profile;
}
