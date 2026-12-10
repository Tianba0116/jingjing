// 只读查询注册表：不需要幂等键；输入经过 schema 校验并限制长度。
// 声明了 tool 的查询同时开放给对话里的模型，风险级别固定为“查询”。

import { z } from 'zod';
import type { Database } from '../storage/database';
import type { Clock } from './clock';

export interface QueryContext {
  db: Database;
  now: number;
  /** 本地时区：按“今天”“明天”查询时用；不传时用系统时区 */
  timeZone: string;
}

/** 给模型的查询结果：只带需要的字段和有限条数；卡片按同一份本地数据显示 */
export interface QueryToolOutput {
  summary: string;
  data: unknown;
  card: { title: string; items: string[]; total: number };
}

export interface QueryToolSpec<O = unknown> {
  description: string;
  present(output: O, ctx: QueryContext): QueryToolOutput;
}

export interface QueryDefinition<S extends z.ZodType = z.ZodType, O = unknown> {
  name: string;
  input: S;
  run(ctx: QueryContext, input: z.output<S>): O;
  /** 开放给模型的查询工具；参数就是 input */
  tool?: QueryToolSpec<O>;
}

export function defineQuery<S extends z.ZodType, O>(definition: QueryDefinition<S, O>): QueryDefinition<S, O> {
  return definition;
}

export class QueryError extends Error {
  constructor(readonly code: 'UNKNOWN_QUERY' | 'INVALID_INPUT', detail?: string) {
    super(detail ?? code);
  }
}

export class QueryService {
  private readonly registry = new Map<string, QueryDefinition>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  register(...definitions: QueryDefinition[]): void {
    for (const definition of definitions) {
      if (this.registry.has(definition.name)) throw new Error(`重复注册查询 ${definition.name}`);
      this.registry.set(definition.name, definition);
    }
  }

  run<T = unknown>(name: string, rawInput: unknown): T {
    const definition = this.registry.get(name);
    if (!definition) throw new QueryError('UNKNOWN_QUERY', name);
    const input = definition.input.safeParse(rawInput ?? {});
    if (!input.success) throw new QueryError('INVALID_INPUT', z.prettifyError(input.error));
    return definition.run(this.context(), input.data) as T;
  }

  /** 开放给模型的查询工具（函数名把点号换成下划线） */
  tools(): Array<{ toolName: string; queryName: string; description: string; parameters: z.ZodType }> {
    return [...this.registry.values()].flatMap((d) =>
      d.tool ? [{ toolName: d.name.replace(/\./g, '_'), queryName: d.name, description: d.tool.description, parameters: d.input }] : [],
    );
  }

  /** 执行查询工具；参数不合法时返回原因，不抛出 */
  runTool(
    toolName: string,
    rawArgs: unknown,
    timeZone?: string,
  ): { ok: true; queryName: string; args: unknown; output: QueryToolOutput } | { ok: false; detail: string } {
    const info = this.tools().find((t) => t.toolName === toolName);
    const definition = info ? this.registry.get(info.queryName) : undefined;
    if (!info || !definition?.tool) return { ok: false, detail: `没有这个工具：${toolName}` };
    const input = definition.input.safeParse(rawArgs ?? {});
    if (!input.success) return { ok: false, detail: z.prettifyError(input.error) };
    const ctx = this.context(timeZone);
    return { ok: true, queryName: info.queryName, args: input.data, output: definition.tool.present(definition.run(ctx, input.data), ctx) };
  }

  private context(timeZone?: string): QueryContext {
    return { db: this.db, now: this.clock.now(), timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
  }
}
