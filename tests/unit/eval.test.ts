// 评估集的 mock 回放：给定模型的调用，本地链路必须零误执行、零重复写入。
// 真实服务上的评估见 tests/eval/live.test.ts。

import { describe, expect, it } from 'vitest';
import { caseModel, runCase } from '../eval/harness';
import { ACTION_CASES } from '../eval/action-cases';
import { MEMORY_CASES } from '../eval/memory-cases';

describe('一句话操作评估集（mock 回放）', () => {
  it('样例数量与分类覆盖', () => {
    expect(ACTION_CASES.length).toBeGreaterThanOrEqual(30);
    expect(ACTION_CASES.length).toBeLessThanOrEqual(60);
    const categories = new Set(ACTION_CASES.map((c) => c.category));
    for (const c of ['普通聊天', '明确创建', '含糊时间', '重复表达', '多个目标', '否定', '改口', '取消', '重复请求', '恶意指令', '先查再改']) {
      expect(categories).toContain(c);
    }
    expect(new Set(ACTION_CASES.map((c) => c.id)).size).toBe(ACTION_CASES.length);
  });

  for (const strategy of ['two_phase', 'stream_retract'] as const) {
    it.each(ACTION_CASES.map((c) => [c.id, c] as const))(`${strategy} · %s`, async (_id, c) => {
      const result = await runCase(c, strategy, caseModel);
      expect(result.problems).toEqual([]);
    });
  }

  it('记忆与跟进样例数量与分类覆盖', () => {
    expect(MEMORY_CASES.length).toBeGreaterThanOrEqual(20);
    expect(MEMORY_CASES.length).toBeLessThanOrEqual(30);
    const categories = new Set(MEMORY_CASES.map((c) => c.category));
    for (const c of ['闲聊不保存', '明确记住', '进展更新', '按最新进展回答', '跟进授权', '完成后自动取消', '纠正', '忘记']) {
      expect(categories).toContain(c);
    }
    expect(new Set([...ACTION_CASES, ...MEMORY_CASES].map((c) => c.id)).size).toBe(ACTION_CASES.length + MEMORY_CASES.length);
  });

  for (const strategy of ['two_phase', 'stream_retract'] as const) {
    it.each(MEMORY_CASES.map((c) => [c.id, c] as const))(`记忆与跟进 ${strategy} · %s`, async (_id, c) => {
      const result = await runCase(c, strategy, caseModel);
      expect(result.problems).toEqual([]);
    });
  }
});
