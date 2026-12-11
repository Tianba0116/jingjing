import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProactiveRunner, type ProactiveModel } from '../../src/main/conversation/proactive-runner';
import { deriveRequest, replayScript, turnEvents } from '../../src/main/conversation/session-log';
import type { ProactiveCandidate } from '../../src/main/domains/proactive';
import { createTestCore, type TestCore } from '../helpers/core';
import { calls, mockModel, say, type MockModel } from '../helpers/model';

const TZ = 'Asia/Shanghai';

const candidates: ProactiveCandidate[] = [
  { key: 'c1', kind: 'topic_checkin', beat: 'checkin', target: { type: 'topic', id: 't1' }, title: '准备面试', reason: '你允许她问问这件事', detail: '', topicId: 't1' },
  {
    key: 'c2',
    kind: 'interest_share',
    beat: 'share',
    target: { type: 'favorite', id: 'f1' },
    title: '一段喜欢的话',
    reason: '你 11 月 20 日收藏了这条；和“准备面试”有关',
    detail: '',
    topicId: 't1',
  },
];

describe('主动陪伴的一次决定', () => {
  let core: TestCore;
  let runner: ProactiveRunner;
  let n = 0;
  beforeEach(() => {
    core = createTestCore();
    runner = new ProactiveRunner({ db: core.db, clock: core.clock, queries: core.queries, newId: () => `e-${++n}`, timeZone: TZ });
  });
  afterEach(() => core.dispose());

  const use = (model: MockModel): ProactiveModel => ({ adapter: model, model: 'mock', tools: model.capabilities.toolCalls });
  const usageRows = (): number => core.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM model_usage WHERE source = 'proactive'`)?.n ?? 0;

  it('选一个候选说一句话；依据在 <data> 里，日志能重建请求和回放', async () => {
    const model = mockModel([calls([{ name: 'companion_share', args: { candidate: 'c2', text: '那段话我又想起来啦，你现在还喜欢吗？' } }])]);
    const decision = await runner.decide('d1', candidates, use(model));
    expect(decision).toEqual({ kind: 'say', candidate: candidates[1], text: '那段话我又想起来啦，你现在还喜欢吗？', source: 'model' });
    const request = model.requests[0];
    expect(request?.messages[0]?.content).toContain('【主动陪伴】');
    expect(request?.messages[0]?.content).toContain('<data>[{"id":"c1"');
    expect(request?.messages.at(-1)?.role).toBe('user');
    expect(request?.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['lookup_topics', 'companion_share', 'companion_stay_quiet']));
    expect(deriveRequest(core.db, 'd1', 1).messages).toEqual(request?.messages);
    expect(replayScript(core.db, 'd1')).toHaveLength(1);
    expect(turnEvents(core.db, 'd1').at(-1)).toMatchObject({ type: 'turn/end', payload: { outcome: 'say' } });
    expect(usageRows()).toBe(1);
  });

  it('选择不说', async () => {
    const decision = await runner.decide('d1', candidates, use(mockModel([calls([{ name: 'companion_stay_quiet', args: {} }])])));
    expect(decision).toEqual({ kind: 'quiet' });
  });

  it('写那句话时能看到有关的记忆和她最近说过的话、你的回应；无关的、已忘记的记忆不在', async () => {
    core.ok('memories.create', { content: '面试在周四下午', eventDate: '2026-11-26' });
    core.ok('memories.create', { content: '早上要喝乌龙茶' });
    const gone = core.ok<{ id: string }>('memories.create', { content: '面试穿西装' });
    core.ok('memories.forget', { id: gone.id });
    core.db.run(
      `INSERT INTO proactive_deliveries (id, kind, target_type, target_id, beat, reason, text, text_source, state, local_date, feedback, created_at, shown_at, updated_at)
       VALUES ('old', 'topic_checkin', 'topic', 't1', 'checkin', 'r', '面试准备得怎么样啦？', 'model', 'shown', '2026-11-20', 'later', ?, ?, ?)`,
      core.clock.now() - 4 * 86_400_000,
      core.clock.now() - 4 * 86_400_000,
      core.clock.now() - 4 * 86_400_000,
    );
    const model = mockModel([calls([{ name: 'companion_stay_quiet', args: {} }])]);
    await runner.decide('d1', candidates, use(model));
    const system = model.requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('{"content":"面试在周四下午","date":"2026-11-26"}');
    expect(system).not.toContain('乌龙茶');
    expect(system).not.toContain('面试穿西装');
    expect(system).toContain('"text":"面试准备得怎么样啦？","response":"说稍后"');
    expect(system).toContain('用户允许你问的事：轻轻问一句进展');
  });

  it('说法不合要求时改用本地模板', async () => {
    const model = mockModel([calls([{ name: 'companion_share', args: { candidate: 'c1', text: '我刚看到网上说面试要这样准备 https://x.com' } }])]);
    const decision = await runner.decide('d1', candidates, use(model));
    expect(decision).toMatchObject({ kind: 'say', candidate: candidates[0], source: 'template' });
    expect(decision.kind === 'say' && decision.text).toBe('“准备面试”最近怎么样啦？有新进展可以跟我说说～');
  });

  it('选了不存在的候选：第二次请求只能做决定；还是没有就用模板', async () => {
    const model = mockModel([
      calls([{ name: 'companion_share', args: { candidate: 'c9', text: '你好呀' } }]),
      calls([{ name: 'companion_share', args: { candidate: 'c7', text: '你好呀' } }]),
    ]);
    const decision = await runner.decide('d1', candidates, use(model));
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.tools?.map((t) => t.name)).toEqual(['companion_share', 'companion_stay_quiet']);
    expect(decision).toMatchObject({ kind: 'say', candidate: candidates[0], source: 'template' });
  });

  it('先查本机记录再决定：查询记进日志，结果放在 <data> 里', async () => {
    core.ok('topics.create', { title: '准备面试' });
    const model = mockModel([
      calls([{ name: 'lookup_topics', args: { query: '面试' } }]),
      calls([{ name: 'companion_share', args: { candidate: 'c1', text: '面试准备得怎么样啦？' } }]),
    ]);
    const decision = await runner.decide('d1', candidates, use(model));
    expect(decision).toMatchObject({ kind: 'say', source: 'model', text: '面试准备得怎么样啦？' });
    const result = turnEvents(core.db, 'd1').find((e) => e.type === 'tool/result');
    expect(result?.payload).toMatchObject({ tool: 'lookup_topics', status: 'done', untrusted: true });
    const second = model.requests[1]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(second).toContain('<data>');
    expect(second).toContain('请现在做决定');
  });

  it('只回文字、不调用工具时用模板', async () => {
    const decision = await runner.decide('d1', candidates, use(mockModel([say('嗨～')])));
    expect(decision).toMatchObject({ kind: 'say', source: 'template' });
  });

  it('服务不支持工具时请它只写一句话', async () => {
    const model = mockModel([say('面试准备得怎么样啦？')], { toolCalls: false });
    const decision = await runner.decide('d1', candidates, use(model));
    expect(model.requests[0]?.tools).toBeUndefined();
    expect(decision).toEqual({ kind: 'say', candidate: candidates[0], text: '面试准备得怎么样啦？', source: 'model' });
  });

  it('没配模型时直接用模板，日志里仍有系统提示', async () => {
    const decision = await runner.decide('d1', candidates, null);
    expect(decision).toMatchObject({ kind: 'say', candidate: candidates[0], source: 'template' });
    expect(turnEvents(core.db, 'd1').map((e) => e.type)).toEqual(['turn/start', 'system/message', 'request/trigger', 'turn/end']);
  });

  it('请求失败时用模板', async () => {
    const model = mockModel([[{ type: 'error', code: 'SERVER', retryable: true }]]);
    expect(await runner.decide('d1', candidates, use(model))).toMatchObject({ kind: 'say', source: 'template' });
  });

  it('请求被中止（超时）时用模板', async () => {
    const model = mockModel([say('太晚了')]);
    const aborted: ProactiveModel = {
      adapter: { capabilities: model.capabilities, stream: (request) => model.stream(request, AbortSignal.abort()) },
      model: 'mock',
      tools: true,
    };
    expect(await runner.decide('d1', candidates, aborted)).toMatchObject({ kind: 'say', source: 'template' });
    expect(turnEvents(core.db, 'd1').at(-1)?.payload).toMatchObject({ outcome: 'template', reason: 'request_failed' });
  });
});
