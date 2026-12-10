import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  actionCards,
  confirmDraft,
  DRAFT_TTL_MS,
  dismissDraft,
  openApprovals,
  recordReady,
  undoAction,
} from '../../src/main/conversation/actions';
import { chatHistory, interruptUnfinishedTurns, type TurnMetrics } from '../../src/main/conversation/conversation-store';
import type { ModelRequest } from '../../src/main/conversation/model-adapter';
import { chatProfile, getProfile, readingProfile, registerProfile } from '../../src/main/conversation/profiles';
import { ConversationRunner, type RunOptions } from '../../src/main/conversation/runner';
import { lookupCards, TurnLog, turnEvents, type ToolResultPayload } from '../../src/main/conversation/session-log';
import { createTestCore, type TestCore } from '../helpers/core';
import { calls, isExpress, mockModel, say, type MockModel } from '../helpers/model';

const TZ = 'Asia/Shanghai';
const sh = (month: number, day: number, hour: number, minute = 0): number => Date.UTC(2026, month - 1, day, hour - 8, minute);

/** 模型在第 N 步看到的投影里，第一个查询结果中的 id */
function idFromProjection(request: ModelRequest): string {
  const projected = request.messages.filter((m) => m.role === 'system' && m.content.startsWith('【系统】第 ')).map((m) => m.content).join('\n');
  const id = /"id":"([^"]+)"/.exec(projected)?.[1];
  if (!id) throw new Error('projection has no id');
  return id;
}

describe('对话里的多步操作', () => {
  let core: TestCore;
  let runner: ConversationRunner;

  beforeEach(() => {
    core = createTestCore();
    runner = new ConversationRunner(
      core.db,
      core.clock,
      { onLive: () => undefined, onEnded: () => undefined },
      () => crypto.randomUUID(),
      TZ,
      core.commands,
      null,
      core.queries,
    );
  });
  afterEach(() => core.dispose());

  const turn = async (text: string, model: MockModel, options: RunOptions = {}): Promise<{ turnId: string; userMessageId: string }> => {
    core.clock.advance(1000);
    const sent = core.ok<{ userMessageId: string; turnId: string }>('chat.send', { text, model: 'm' });
    await runner.run(sent.turnId, model, options);
    return sent;
  };
  const metrics = (turnId: string): TurnMetrics => JSON.parse(core.db.get<{ m: string }>('SELECT metrics_json AS m FROM turns WHERE id = ?', turnId)?.m ?? '{}');
  const lastReply = (): string | undefined => chatHistory(core.db).filter((m) => m.role === 'assistant').at(-1)?.content;
  const results = (turnId: string): ToolResultPayload[] =>
    turnEvents(core.db, turnId).filter((e) => e.type === 'tool/result').map((e) => e.payload as ToolResultPayload);
  const reminder = (content: string, dueAt: number): { id: string } =>
    core.ok('reminders.create', { content, dueAt, timeZone: TZ, recurrence: null });
  const dueAt = (id: string): number | undefined => core.db.get<{ due_at: number }>('SELECT due_at FROM scheduled_actions WHERE id = ?', id)?.due_at;
  const noteDeleted = (id: string): boolean => core.db.get<{ d: number | null }>('SELECT deleted_at AS d FROM notes WHERE id = ?', id)?.d != null;

  /** 先查后改：第一步查询，第二步用查到的 id 操作，最后表达 */
  const lookupThen = (lookup: { name: string; args: Record<string, unknown> }, act: (id: string) => { name: string; args: Record<string, unknown> }, reply = '好了') =>
    mockModel((request, i) => {
      if (isExpress(request)) return say(reply);
      if (i === 0) return calls([lookup]);
      return calls([act(idFromProjection(request))]);
    });

  // ---------- 查询 ----------

  it('先查再改：查到 id 后推迟一小时；事件按顺序记录，查询和修改各有一张卡片，修改可以撤销', async () => {
    const { id } = reminder('改简历', sh(11, 25, 15));
    const model = lookupThen({ name: 'lookup_reminders', args: { range: 'tomorrow' } }, (rid) => ({
      name: 'reminders_reschedule',
      args: { id: rid, shiftMinutes: 60 },
    }));
    const { turnId } = await turn('把明天改简历的提醒推迟一小时', model);

    expect(dueAt(id)).toBe(sh(11, 25, 16));
    expect(model.requests).toHaveLength(3);
    expect(model.requests[1]?.messages.at(-1)?.content).toContain('<data>');
    expect(model.requests[1]?.messages.at(-1)?.content).toContain(id);
    expect(turnEvents(core.db, turnId).map((e) => [e.step, e.type])).toEqual([
      [null, 'turn/start'],
      [null, 'request/context'],
      [1, 'system/message'],
      [1, 'step/start'],
      [1, 'assistant/message'],
      [1, 'tool/call'],
      [1, 'tool/result'],
      [1, 'step/end'],
      [2, 'step/start'],
      [2, 'assistant/message'],
      [2, 'tool/call'],
      [2, 'tool/result'],
      [2, 'step/end'],
      [3, 'step/start'],
      [3, 'system/note'],
      [3, 'assistant/message'],
      [3, 'step/end'],
      [null, 'turn/end'],
    ]);
    expect(metrics(turnId)).toMatchObject({ steps: 2, reads: 1, requests: 3, stoppedAtLimit: false });

    const lookups = lookupCards(core.db, [turnId]);
    expect(lookups).toEqual([expect.objectContaining({ kind: 'lookup_reminders', lookup: expect.objectContaining({ total: 1 }) })]);
    expect(lookups[0]?.lookup?.items[0]).toContain('改简历');

    const [card] = actionCards(core.db, core.commands, [turnId], core.clock.now());
    expect(card).toMatchObject({ kind: 'reminders.reschedule', state: 'done', canUndo: true });
    expect(undoAction(core.db, core.commands, card?.operationId as string, core.clock.now()).ok).toBe(true);
    expect(dueAt(id)).toBe(sh(11, 25, 15));
  });

  it('改到具体时间：按用户原话的语义字段换算', async () => {
    const { id } = reminder('交周报', sh(11, 25, 15));
    const model = mockModel((request, i) =>
      isExpress(request) ? say('改好了') : i === 0 ? calls([{ name: 'reminders_reschedule', args: { id, when: { relativeDays: 2, period: 'morning', hour: 10 } } }]) : say(''),
    );
    await turn('交周报的提醒改到后天上午十点', model);
    expect(dueAt(id)).toBe(sh(11, 26, 10));
  });

  it('只查询：看到结果后直接流式回答，不再单独表达', async () => {
    reminder('改简历', sh(11, 25, 15));
    const model = mockModel((_r, i) => (i === 0 ? calls([{ name: 'lookup_reminders', args: { range: 'tomorrow' } }]) : say('明天下午三点要改简历')));
    const { turnId } = await turn('明天有什么提醒', model);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.tools).toBeDefined();
    expect(lastReply()).toBe('明天下午三点要改简历');
    expect(actionCards(core.db, core.commands, [turnId], core.clock.now())).toEqual([]);
  });

  it('已经忘记的记忆查不到', () => {
    const kept = core.ok<{ id: string }>('memories.create', { content: '喜欢喝乌龙茶' });
    const gone = core.ok<{ id: string }>('memories.create', { content: '喜欢喝咖啡' });
    core.ok('memories.forget', { id: gone.id });
    const result = core.queries.runTool('lookup_memories', { keyword: '喜欢' }, TZ);
    expect(result.ok).toBe(true);
    const data = result.ok ? (result.output.data as Array<{ id: string }>) : [];
    expect(data.map((m) => m.id)).toEqual([kept.id]);
  });

  it('一轮的查询有上限：超出的不执行，记为跳过', async () => {
    const lookups = Array.from({ length: chatProfile.limits.reads + 1 }, (_v, i) => ({ name: 'lookup_tasks', args: { keyword: `第${i}个` } }));
    const model = mockModel((_r, i) => (i === 0 ? calls(lookups) : say('没有找到')));
    const { turnId } = await turn('帮我找找这些待办', model);
    const statuses = results(turnId).map((r) => r.status);
    expect(statuses.filter((s) => s === 'done')).toHaveLength(chatProfile.limits.reads);
    expect(statuses.at(-1)).toBe('skipped');
    expect(metrics(turnId).reads).toBe(chatProfile.limits.reads);
  });

  it('步数到上限时停下，留一次请求表达；表达失败时用本地文字说明先做到这里', async () => {
    const looping = (express: () => ReturnType<typeof say>) =>
      mockModel((request) => (isExpress(request) ? express() : calls([{ name: 'lookup_notes', args: { keyword: '计划' } }])));

    const ok = looping(() => say('先查到这里'));
    const first = await turn('一直查', ok);
    expect(ok.requests).toHaveLength(chatProfile.limits.requests);
    expect(isExpress(ok.requests.at(-1) as ModelRequest)).toBe(true);
    expect(metrics(first.turnId)).toMatchObject({ stoppedAtLimit: true, requests: chatProfile.limits.requests });
    expect(lastReply()).toBe('先查到这里');

    const failing = looping(() => [{ type: 'error', code: 'SERVER', retryable: false }]);
    await turn('再一直查', failing);
    expect(lastReply()).toContain('先做到这里');
  });

  // ---------- 删除类的确认点 ----------

  it('删除笔记：先出确认卡片，不执行；点确认才删到回收站，之后可以撤销', async () => {
    const note = core.ok<{ id: string }>('notes.create', { body: '旧的周末计划' });
    const model = lookupThen({ name: 'lookup_notes', args: { keyword: '周末计划' } }, (id) => ({ name: 'notes_delete', args: { id } }), '点卡片上的按钮确认就删');
    const { turnId } = await turn('把周末计划那条笔记删了', model);

    expect(noteDeleted(note.id)).toBe(false);
    expect(results(turnId).map((r) => r.status)).toEqual(['done', 'needs_approval']);
    expect(turnEvents(core.db, turnId).some((e) => e.type === 'approval/request')).toBe(true);
    const [approval] = openApprovals(core.db, core.clock.now());
    expect(approval?.question).toContain('旧的周末计划');
    const [card] = actionCards(core.db, core.commands, [turnId], core.clock.now());
    expect(card).toMatchObject({ kind: 'notes.delete', state: 'awaiting_input', approval: true, suggestionLabel: '删到回收站' });

    // 后续消息不让确认卡片失效
    await turn('谢谢', mockModel([say('不客气')]));
    expect(openApprovals(core.db, core.clock.now())).toHaveLength(1);

    expect(confirmDraft(core.db, core.commands, approval?.operation_id as string, core.clock.now()).ok).toBe(true);
    expect(noteDeleted(note.id)).toBe(true);
    const resolved = turnEvents(core.db, turnId).find((e) => e.type === 'approval/resolve');
    expect(resolved?.payload).toEqual({ resolution: 'approved', ok: true });
    expect(resolved?.actionId).toBe(approval?.operation_id);

    expect(undoAction(core.db, core.commands, approval?.operation_id as string, core.clock.now()).ok).toBe(true);
    expect(noteDeleted(note.id)).toBe(false);
  });

  it('同样的删除再说一次沿用同一张确认卡片；模型带 draftId 也不能替用户确认', async () => {
    const note = core.ok<{ id: string }>('notes.create', { body: '草稿' });
    const del = (extra: Record<string, unknown> = {}) =>
      mockModel((request, i) => (isExpress(request) ? say('请点确认') : i === 0 ? calls([{ name: 'notes_delete', args: { id: note.id, ...extra } }]) : say('')));
    await turn('删掉草稿那条笔记', del());
    const [approval] = openApprovals(core.db, core.clock.now());
    const second = await turn('删掉草稿那条笔记', del({ draftId: approval?.operation_id }));

    expect(openApprovals(core.db, core.clock.now()).map((a) => a.operation_id)).toEqual([approval?.operation_id]);
    expect(turnEvents(core.db, second.turnId).find((e) => e.type === 'tool/result')?.actionId).toBe(approval?.operation_id);
    expect(turnEvents(core.db, second.turnId).some((e) => e.type === 'approval/request')).toBe(false);
    expect(noteDeleted(note.id)).toBe(false);
  });

  it('确认卡片 30 分钟后失效；点“不用了”记录在日志里', async () => {
    const a = core.ok<{ id: string }>('notes.create', { body: '甲' });
    const b = core.ok<{ id: string }>('notes.create', { body: '乙' });
    const model = mockModel((request, i) =>
      isExpress(request) ? say('请确认') : i === 0 ? calls([{ name: 'notes_delete', args: { id: a.id } }, { name: 'notes_delete', args: { id: b.id } }]) : say(''),
    );
    const { turnId } = await turn('删掉甲和乙', model);
    const [first, second] = openApprovals(core.db, core.clock.now());

    expect(dismissDraft(core.db, second?.operation_id as string, core.clock.now())).toBe(true);
    expect(turnEvents(core.db, turnId).find((e) => e.type === 'approval/resolve')?.payload).toEqual({ resolution: 'dismissed', ok: true });

    core.clock.advance(DRAFT_TTL_MS + 1);
    expect(confirmDraft(core.db, core.commands, first?.operation_id as string, core.clock.now())).toMatchObject({ ok: false, errorCode: 'EXPIRED' });
    expect(noteDeleted(a.id)).toBe(false);
    expect(noteDeleted(b.id)).toBe(false);
  });

  it('重启后确认卡片仍然可用；重复点击取回同一个结果', async () => {
    const note = core.ok<{ id: string }>('notes.create', { body: '要删的' });
    const model = mockModel((request, i) => (isExpress(request) ? say('请确认') : i === 0 ? calls([{ name: 'notes_delete', args: { id: note.id } }]) : say('')));
    const { turnId } = await turn('删掉这条笔记', model);
    core = core.reopen();
    interruptUnfinishedTurns(core.db, core.clock.now());

    const [approval] = openApprovals(core.db, core.clock.now());
    expect(approval).toBeDefined();
    expect(confirmDraft(core.db, core.commands, approval?.operation_id as string, core.clock.now())).toMatchObject({ ok: true, replayed: false });
    expect(confirmDraft(core.db, core.commands, approval?.operation_id as string, core.clock.now())).toMatchObject({ ok: true, replayed: true });
    expect(noteDeleted(note.id)).toBe(true);
    expect(turnEvents(core.db, turnId).filter((e) => e.type === 'approval/resolve')).toHaveLength(1);
  });

  it('待办：用户明确说完成才标记，可以撤销', async () => {
    const task = core.ok<{ id: string }>('tasks.create', { title: '交报告' });
    const model = lookupThen({ name: 'lookup_tasks', args: { keyword: '报告' } }, (id) => ({ name: 'tasks_setStatus', args: { id, status: 'done' } }));
    const { turnId } = await turn('交报告那个待办标记完成', model);
    const status = (): string | undefined => core.db.get<{ status: string }>('SELECT status FROM tasks WHERE id = ?', task.id)?.status;
    expect(status()).toBe('done');
    const card = actionCards(core.db, core.commands, [turnId], core.clock.now()).find((c) => c.kind === 'tasks.setStatus');
    expect(undoAction(core.db, core.commands, card?.operationId as string, core.clock.now()).ok).toBe(true);
    expect(status()).toBe('open');
  });

  // ---------- 停止、重启、删除记录 ----------

  it('多步中途停止：已经执行的操作保留，轮次记为停止', async () => {
    const model = mockModel((_r, i) => {
      if (i === 0)
        return calls([
          { name: 'reminders_create', args: { content: '喝水', when: { relativeDays: 1, period: 'afternoon', hour: 3 } } },
          { name: 'lookup_tasks', args: {} },
        ]);
      runner.stop();
      return say('还在想');
    });
    const { turnId } = await turn('明天下午三点提醒我喝水，顺便看看待办', model);
    expect(core.db.all('SELECT 1 FROM scheduled_actions')).toHaveLength(1);
    expect(turnEvents(core.db, turnId).at(-1)?.payload).toEqual({ outcome: 'cancelled' });
    expect(actionCards(core.db, core.commands, [turnId], core.clock.now())).toEqual([expect.objectContaining({ kind: 'reminders.create', state: 'done' })]);
  });

  it('重启时按账本补齐日志：只记了调用的操作补上结果，未结束的轮次补一条结束', () => {
    core.clock.advance(1000);
    const { turnId, userMessageId } = core.ok<{ userMessageId: string; turnId: string }>('chat.send', { text: '记一下买牛奶', model: 'm' });
    const conversationId = core.db.get<{ c: string }>('SELECT conversation_id AS c FROM turns WHERE id = ?', turnId)?.c as string;
    const log = new TurnLog(core.db, conversationId, turnId, () => crypto.randomUUID(), () => core.clock.now());
    const input = { title: '', body: '买牛奶' };
    const base = { turnId, userMessageId, kind: 'notes.create', now: core.clock.now(), input, hash: 'h', flags: {} };
    recordReady(core.db, { ...base, operationId: 'op-committed-0001', ordinal: 1 });
    log.append('tool/call', { callId: 'c1', tool: 'notes_create', risk: 'undoable', args: input }, { step: 1, actionId: 'op-committed-0001' });
    // 命令已经提交（有收据），但应用在记录结果之前关闭
    expect(core.commands.run('notes.create', input, { operationId: 'op-committed-0001', origin: 'conversation', turnId })).toMatchObject({ ok: true });
    recordReady(core.db, { ...base, operationId: 'op-unfinished-0002', ordinal: 2, hash: 'h2' });
    log.append('tool/call', { callId: 'c2', tool: 'notes_create', risk: 'undoable', args: input }, { step: 1, actionId: 'op-unfinished-0002' });

    interruptUnfinishedTurns(core.db, core.clock.now());
    expect(results(turnId).map((r) => [r.callId, r.status])).toEqual([
      ['c1', 'done'],
      ['c2', 'failed'],
    ]);
    expect(turnEvents(core.db, turnId).at(-1)?.payload).toEqual({ outcome: 'interrupted' });
    // 再次启动不会重复补
    interruptUnfinishedTurns(core.db, core.clock.now());
    expect(results(turnId)).toHaveLength(2);
  });

  it('删除聊天记录时一起删掉那一轮的日志', async () => {
    const model = mockModel((_r, i) => (i === 0 ? calls([{ name: 'lookup_tasks', args: {} }]) : say('没有待办')));
    const { turnId, userMessageId } = await turn('我有什么待办', model);
    expect(turnEvents(core.db, turnId).length).toBeGreaterThan(0);
    core.ok('chat.deleteMessage', { messageId: userMessageId });
    expect(turnEvents(core.db, turnId)).toEqual([]);
    expect(lookupCards(core.db, [turnId])).toEqual([]);
  });

  it('只聊天的轮次也记日志：系统提示、带上的聊天记录、模型回复', async () => {
    const { turnId } = await turn('你好', mockModel([say('你好呀')], { toolCalls: false }));
    expect(turnEvents(core.db, turnId).map((e) => e.type)).toEqual([
      'turn/start',
      'request/context',
      'system/message',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ]);
  });

  // ---------- 档案 ----------

  it('档案决定开放的工具：问问这篇只能记下一条记忆，不能查询', () => {
    expect(readingProfile.allows({ source: 'command', name: 'memories.create' })).toBe(true);
    expect(readingProfile.allows({ source: 'command', name: 'notes.delete' })).toBe(false);
    expect(readingProfile.allows({ source: 'query', name: 'lookup.memories' })).toBe(false);
    expect(chatProfile.allows({ source: 'query', name: 'lookup.notes' })).toBe(true);
    expect(getProfile('chat')).toBe(chatProfile);
    expect(() => getProfile('nope')).toThrow();
    expect(() => registerProfile(chatProfile)).toThrow();
  });
});
