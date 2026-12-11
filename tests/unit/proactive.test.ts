import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acceptableText,
  addQuietHours,
  deliveryTarget,
  pendingCheckin,
  companionBubbleItem,
  finalizeDelivery,
  gateReason,
  markDeliveriesShown,
  proactiveCandidates,
  quotaReason,
  readProactiveSettings,
  reserveDelivery,
  setLevel,
  settleStaleReservations,
  skipDelivery,
  templateText,
  type ProactiveCandidate,
  type ProactiveSignals,
} from '../../src/main/domains/proactive';
import { chatHistory } from '../../src/main/conversation/conversation-store';
import { linkGrams } from '../../src/main/domains/proactive-threads';
import { recordTopicProgress, setTopicCheckin } from '../../src/main/domains/topics';
import type { TopicDto } from '../../src/shared/contracts/memory';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  inQuietRange,
  quietRangeText,
  type ProactiveSettings,
  type ProactiveStatusDto,
  type ProactiveThreadDto,
} from '../../src/shared/contracts/proactive';
import type { InboxItemDto } from '../../src/shared/contracts/reminders';
import { createTestCore, T0, type TestCore } from '../helpers/core';

const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** T0 是周二 09:00；这里取同一天 15:00，不在夜里 */
const AFTERNOON = T0 + 6 * HOUR;

let n = 0;
const nextId = (): string => `p-${++n}`;

function addFavorite(core: TestCore, label: string, createdAt: number, note = ''): string {
  const id = nextId();
  core.db.run(
    `INSERT INTO favorites (id, kind, ref_key, ref_label, note, created_at, updated_at) VALUES (?, 'text', ?, ?, ?, ?, ?)`,
    id,
    id,
    label,
    note,
    createdAt,
    createdAt,
  );
  return id;
}

function addReading(core: TestCore, title: string, readAt: number): string {
  const id = nextId();
  core.db.run(
    `INSERT INTO content_items (id, origin, kind, dedupe_key, title, read_at, created_at, updated_at) VALUES (?, 'text', 'article', ?, ?, ?, ?, ?)`,
    id,
    id,
    title,
    readAt,
    readAt - DAY,
    readAt,
  );
  return id;
}

function addTopic(core: TestCore, title: string, checkin: boolean): TopicDto {
  const topic = core.ok<TopicDto>('topics.create', { title });
  if (checkin) core.ok('topics.setCheckin', { id: topic.id, allowed: true });
  return topic;
}

const settings = (patch: Partial<ProactiveSettings> = {}): ProactiveSettings => ({ ...structuredClone(DEFAULT_PROACTIVE_SETTINGS), ...patch });

const calm: ProactiveSignals = {
  locked: false,
  asleep: false,
  focusing: false,
  quietMode: false,
  petVisible: true,
  fullscreen: false,
  typing: false,
  idleMs: 10_000,
  startedAt: T0 - DAY,
  bubbleVisible: false,
};

describe('安静时段', () => {
  it('普通时段和跨午夜的时段', () => {
    const morning = { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' };
    expect(inQuietRange(morning, 2, 9 * 60)).toBe(true);
    expect(inQuietRange(morning, 2, 12 * 60)).toBe(false);
    expect(inQuietRange(morning, 6, 10 * 60)).toBe(false);
    // 周五 22:00 到周六 07:00：周六早上算在里面，周一早上不算（周日不在 days 里）
    const night = { days: [5], start: '22:00', end: '07:00' };
    expect(inQuietRange(night, 5, 23 * 60)).toBe(true);
    expect(inQuietRange(night, 6, 6 * 60)).toBe(true);
    expect(inQuietRange(night, 1, 6 * 60)).toBe(false);
    expect(inQuietRange({ days: [7], start: '22:00', end: '07:00' }, 1, 6 * 60)).toBe(true);
  });

  it('说法', () => {
    expect(quietRangeText({ days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' })).toBe('工作日 09:00–12:00');
    expect(quietRangeText({ days: [6, 7], start: '22:00', end: '08:00' })).toBe('周末 22:00–08:00（到第二天）');
    expect(quietRangeText({ days: [3, 1], start: '12:00', end: '13:30' })).toBe('周一、周三 12:00–13:30');
  });
});

describe('门禁', () => {
  it('没有阻拦时可以开口', () => {
    expect(gateReason(settings(), calm, AFTERNOON, TZ)).toBeNull();
  });

  it('每个信号都会拦下，并给出原因', () => {
    const s = settings();
    expect(gateReason(settings({ level: 'off' }), calm, AFTERNOON, TZ)).toBe('OFF');
    expect(gateReason(s, { ...calm, locked: true }, AFTERNOON, TZ)).toBe('LOCKED');
    expect(gateReason(s, { ...calm, asleep: true }, AFTERNOON, TZ)).toBe('ASLEEP');
    expect(gateReason(s, { ...calm, focusing: true }, AFTERNOON, TZ)).toBe('FOCUS');
    expect(gateReason(s, { ...calm, quietMode: true }, AFTERNOON, TZ)).toBe('QUIET_MODE');
    expect(gateReason(s, { ...calm, petVisible: false }, AFTERNOON, TZ)).toBe('PET_HIDDEN');
    expect(gateReason(s, { ...calm, fullscreen: true }, AFTERNOON, TZ)).toBe('FULLSCREEN');
    expect(gateReason(s, { ...calm, typing: true }, AFTERNOON, TZ)).toBe('TYPING');
    expect(gateReason(s, { ...calm, bubbleVisible: true }, AFTERNOON, TZ)).toBe('BUBBLE');
  });

  it('看不出是不是全屏时按全屏算', () => {
    expect(gateReason(settings(), { ...calm, fullscreen: 'unknown' }, AFTERNOON, TZ)).toBe('FULLSCREEN');
  });

  it('离开电脑 5 分钟、刚启动 20 分钟内不开口', () => {
    expect(gateReason(settings(), { ...calm, idleMs: 5 * MIN }, AFTERNOON, TZ)).toBe('AWAY');
    expect(gateReason(settings(), { ...calm, idleMs: 4 * MIN }, AFTERNOON, TZ)).toBeNull();
    expect(gateReason(settings(), { ...calm, startedAt: AFTERNOON - 10 * MIN }, AFTERNOON, TZ)).toBe('WARMUP');
  });

  it('夜里 23:00–7:00 不开口', () => {
    expect(gateReason(settings(), calm, T0 + 14 * HOUR, TZ)).toBe('NIGHT'); // 23:00
    expect(gateReason(settings(), calm, T0 - 2 * HOUR - MIN, TZ)).toBe('NIGHT'); // 06:59
    expect(gateReason(settings(), calm, T0 - 2 * HOUR, TZ)).toBeNull(); // 07:00
  });

  it('安静时段（包括跨午夜）里不开口', () => {
    const quiet = settings({ quietHours: [{ id: 'q', days: [2], start: '14:00', end: '16:00' }] });
    expect(gateReason(quiet, calm, AFTERNOON, TZ)).toBe('QUIET_HOURS');
    // 周一 20:00 到周二 10:00：周二 09:00 在里面（夜里规则 7 点就结束了）
    const overnight = settings({ quietHours: [{ id: 'q', days: [1], start: '20:00', end: '10:00' }] });
    expect(gateReason(overnight, calm, T0, TZ)).toBe('QUIET_HOURS');
    expect(gateReason(overnight, calm, T0 + HOUR, TZ)).toBeNull();
  });
});

describe('她惦记的事', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(AFTERNOON); // 11 月 24 日 周二 15:00
  });
  afterEach(() => core.dispose());

  const candidates = (s = readProactiveSettings(core.db)): ProactiveCandidate[] => proactiveCandidates(core.db, s, core.clock.now(), TZ);
  const threads = (): ProactiveThreadDto[] => core.queries.run<ProactiveThreadDto[]>('proactive.threads', {});
  const addCountdown = (title: string, targetDate: string): string => core.ok<{ id: string }>('countdowns.create', { title, targetDate }).id;
  const use = (c: ProactiveCandidate | undefined): { id: string } => reserveDelivery(core.db, c as ProactiveCandidate, core.clock.now(), TZ, nextId) as { id: string };

  it('倒数日：前一天、当天、之后各说一句，每一拍只说一次；过了就不再惦记', () => {
    addCountdown('面试', '2026-11-26');
    expect(candidates()).toEqual([]);
    expect(threads()).toMatchObject([{ title: '面试', source: '倒数日 · 11 月 26 日', next: '11 月 25 日：前一天提一句', last: null, muted: false }]);

    core.clock.advance(DAY);
    const [before] = candidates();
    expect(before).toMatchObject({ kind: 'event', beat: 'before', reason: '你的倒数日“面试”是 11 月 26 日，明天就到了', detail: '日子：11 月 26 日（明天）' });
    use(before);
    expect(candidates()).toEqual([]);
    expect(threads()[0]?.next).toBe('11 月 26 日：当天说一句');

    core.clock.advance(DAY);
    const [dayof] = candidates();
    expect(dayof).toMatchObject({ beat: 'dayof', reason: '你的倒数日“面试”是 11 月 26 日，就是今天' });
    use(dayof);

    core.clock.advance(DAY);
    const [after] = candidates();
    expect(after).toMatchObject({ beat: 'after', reason: '你的倒数日“面试”是 11 月 26 日，已经过去 1 天了' });
    // 她决定不说的不算用掉
    skipDelivery(core.db, use(after).id, core.clock.now());
    expect(candidates().map((c) => c.beat)).toEqual(['after']);
    use(after);
    expect(candidates()).toEqual([]);
    expect(threads()[0]?.next).toBeNull();
    core.clock.advance(2 * DAY);
    expect(threads()).toEqual([]);
  });

  it('错过的一拍不补：直接到了当天就只说当天的', () => {
    addCountdown('回家', '2026-11-24');
    expect(candidates().map((c) => c.beat)).toEqual(['dayof']);
  });

  it('带日期的记忆和倒数日一样；同一天、同一件事的倒数日已经在了就不重复', () => {
    core.ok('memories.create', { content: '11 月 25 日去体检', eventDate: '2026-11-25' });
    expect(candidates()).toMatchObject([{ beat: 'before', target: { type: 'memory' }, reason: '你 11 月 24 日让她记住“11 月 25 日去体检”，日子是 11 月 25 日，明天就到了' }]);
    addCountdown('体检', '2026-11-25');
    expect(candidates().map((c) => c.target.type)).toEqual(['countdown']);
  });

  it('有期限的近况：记下满一天后、到期前问一次；过期或忘记后不再惦记', () => {
    const m = core.ok<{ id: string }>('memories.create', { content: '这周都在出差', expiresAt: Date.UTC(2026, 10, 29, 16, 0) });
    expect(candidates()).toEqual([]);
    expect(threads()[0]).toMatchObject({ source: '你让她记住的 · 到 11 月 29 日', next: '11 月 25 日以后：中途问问' });
    core.clock.advance(DAY);
    const [c] = candidates();
    expect(c).toMatchObject({ beat: 'midway', reason: '你 11 月 24 日让她记住“这周都在出差”，到 11 月 29 日为止' });
    core.ok('memories.forget', { id: m.id });
    expect(candidates()).toEqual([]);
    expect(threads()).toEqual([]);
  });

  it('事项：打开“可以问问”且 2 天没进展问一次，3 天内不再问；完成后道一次喜', () => {
    addTopic(core, '没打开开关', false);
    const t = addTopic(core, '准备面试', true);
    expect(candidates()).toEqual([]);
    expect(threads().map((x) => x.title)).toEqual(['准备面试']);
    core.clock.advance(2 * DAY);
    const [c] = candidates();
    expect(c).toMatchObject({ kind: 'topic_checkin', beat: 'checkin', target: { type: 'topic', id: t.id }, topicId: t.id });
    expect(c?.reason).toContain('你允许她问问这件事；还没有记过进展，已经 2 天了');
    use(c);
    core.clock.advance(2 * DAY);
    expect(candidates()).toEqual([]);
    core.clock.advance(DAY);
    expect(candidates().map((x) => x.beat)).toEqual(['checkin']);

    core.ok('topics.setStatus', { id: t.id, status: 'done' });
    const [congrats] = candidates();
    expect(congrats).toMatchObject({ beat: 'congrats' });
    use(congrats);
    expect(candidates()).toEqual([]);
    core.clock.advance(4 * DAY);
    expect(threads()).toEqual([]);
  });

  it('收藏和读过的文章只在和惦记的事有关时才分享，原因里写出有关的那件事', () => {
    addFavorite(core, '一首喜欢的诗', AFTERNOON - 3 * DAY);
    const fav = addFavorite(core, '面试常见问题清单', AFTERNOON - 3 * DAY);
    addReading(core, '刚读完的面试经验', AFTERNOON - DAY);
    expect(candidates()).toEqual([]);
    const t = addTopic(core, '准备面试', false);
    addCountdown('面试', '2026-12-20');
    const [c] = candidates();
    expect(c).toMatchObject({ kind: 'interest_share', beat: 'share', target: { type: 'favorite', id: fav }, topicId: t.id });
    expect(c?.reason).toBe('你 11 月 21 日收藏了这条；和“面试”有关');
    expect(candidates()).toHaveLength(1);
    // 同一条 30 天内不重复
    use(c);
    expect(candidates()).toEqual([]);
  });

  it('关联只看有意义的词：“准备面试”和“准备考试”连不上', () => {
    expect([...linkGrams('准备面试')]).toEqual(['备面', '面试']);
    const a = linkGrams('准备考试');
    expect([...linkGrams('准备面试')].some((g) => a.has(g))).toBe(false);
    expect(linkGrams('Transformer 论文').has('transformer')).toBe(true);
  });

  it('同时有好几件时，当天的最先，最多 3 个', () => {
    addCountdown('考试', '2026-11-25');
    addCountdown('生日', '2026-11-24');
    for (const title of ['甲事项', '乙事项', '丙事项']) addTopic(core, title, true);
    core.db.run('UPDATE topics SET created_at = ?', AFTERNOON - 3 * DAY);
    const list = candidates();
    expect(list.map((c) => c.beat)).toEqual(['dayof', 'before', 'checkin']);
    expect(list.map((c) => c.key)).toEqual(['c1', 'c2', 'c3']);
  });

  it('别再提这件事：不再出现，页面上列在“不再提的”里，可以恢复', () => {
    const id = addCountdown('面试', '2026-11-25');
    expect(candidates()).toHaveLength(1);
    core.ok('proactive.mute', { target: { type: 'countdown', id }, muted: true });
    expect(candidates()).toEqual([]);
    expect(threads()).toMatchObject([{ title: '面试', muted: true, next: null }]);
    core.ok('proactive.mute', { target: { type: 'countdown', id }, muted: false });
    expect(candidates()).toHaveLength(1);
    // 收藏也能别再提：列出来，方便恢复
    const fav = addFavorite(core, '面试技巧', AFTERNOON - 3 * DAY);
    core.ok('proactive.mute', { target: { type: 'favorite', id: fav }, muted: true });
    expect(threads().find((x) => x.target.id === fav)).toMatchObject({ title: '面试技巧', source: '收藏', muted: true });
    expect(candidates().map((c) => c.target.type)).toEqual(['countdown']);
  });

  it('“少一点”的一类每 7 天最多 1 次，“不要”就不出现，页面上说明', () => {
    addCountdown('甲', '2026-11-25');
    addCountdown('乙', '2026-11-25');
    const less = settings({ kinds: { event: 'less', topic_checkin: 'normal', interest_share: 'normal' } });
    expect(proactiveCandidates(core.db, less, core.clock.now(), TZ)).toHaveLength(2);
    use(candidates()[0]);
    expect(proactiveCandidates(core.db, less, core.clock.now(), TZ)).toEqual([]);
    expect(candidates()).toHaveLength(1);
    core.ok('proactive.setKind', { kind: 'event', setting: 'off' });
    expect(candidates()).toEqual([]);
    expect(threads()[0]?.next).toBe('这一类设成了“不要”');
  });

  it('页面上显示上次她说了什么、你怎么回应的', () => {
    addCountdown('面试', '2026-11-25');
    const [c] = candidates();
    const r = use(c);
    const inboxId = finalizeDelivery(core.db, r.id, { candidate: c as ProactiveCandidate, text: '明天面试，早点睡～', source: 'template' }, core.clock.now(), nextId) as string;
    markDeliveriesShown(core.db, [inboxId], core.clock.now());
    expect(threads()[0]?.last).toMatchObject({ text: '明天面试，早点睡～', feedback: null, replied: false });
    core.ok('proactive.feedback', { deliveryId: r.id, feedback: 'later' });
    expect(threads()[0]?.last).toMatchObject({ feedback: 'later' });
  });
});

describe('接着她的问话回答', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(AFTERNOON);
  });
  afterEach(() => core.dispose());

  const prep = (args: unknown, userText: string): unknown =>
    recordTopicProgress.tool?.prepare?.(args, { db: core.db, baseTime: core.clock.now(), timeZone: TZ, userText } as never);

  const say = (text: string): void => {
    core.clock.advance(1000);
    core.db.run(
      `INSERT INTO messages (id, conversation_id, role, content, status, created_at) VALUES (?, 'default', 'user', ?, 'sent', ?)`,
      nextId(),
      text,
      core.clock.now(),
    );
  };

  function askAbout(candidate: ProactiveCandidate): void {
    const r = reserveDelivery(core.db, candidate, core.clock.now(), TZ, nextId) as { id: string };
    const inboxId = finalizeDelivery(core.db, r.id, { candidate, text: '面试怎么样啦？', source: 'template' }, core.clock.now(), nextId) as string;
    core.ok('chat.openFollowUp', { inboxId });
  }

  it('倒数日关联的事项：紧接着的回答直接记为那个事项的进展', () => {
    const topic = addTopic(core, '准备面试', false);
    core.ok('countdowns.create', { title: '面试', targetDate: '2026-11-23' });
    const [c] = proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ);
    expect(c).toMatchObject({ beat: 'after', topicId: topic.id });
    askAbout(c as ProactiveCandidate);
    expect(pendingCheckin(core.db, core.clock.now())).toMatchObject({ topicId: topic.id, title: '准备面试', text: '面试怎么样啦？' });
    say('还不错，等二面通知');
    expect(prep({ id: topic.id, note: '还不错，等二面通知' }, '还不错，等二面通知')).toMatchObject({ kind: 'ready' });
    // 别的事项照常要明确说
    const other = addTopic(core, '学吉他', false);
    expect(prep({ id: other.id, note: '还不错' }, '还不错，等二面通知')).toMatchObject({ kind: 'needs_input' });
    // 第二句就不算了
    say('对了今天下雨');
    expect(pendingCheckin(core.db, core.clock.now())).toBeNull();
  });

  it('过了 12 小时不算；没有关联事项的不算', () => {
    const topic = addTopic(core, '准备面试', false);
    core.ok('countdowns.create', { title: '面试', targetDate: '2026-11-23' });
    core.ok('countdowns.create', { title: '回家', targetDate: '2026-11-25' });
    const list = proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ);
    const home = list.find((c) => c.title === '回家') as ProactiveCandidate;
    expect(home.topicId).toBeNull();
    askAbout(home);
    expect(pendingCheckin(core.db, core.clock.now())).toBeNull();
    core.clock.advance(61 * MIN);
    askAbout(list.find((c) => c.title === '面试') as ProactiveCandidate);
    expect(pendingCheckin(core.db, core.clock.now())?.topicId).toBe(topic.id);
    core.clock.advance(13 * HOUR);
    say('挺好');
    expect(pendingCheckin(core.db, core.clock.now())).toBeNull();
    expect(prep({ id: topic.id, note: '挺好' }, '挺好')).toMatchObject({ kind: 'needs_input' });
  });

  it('接连接进来两句时，回答的是后面那句', () => {
    addTopic(core, '准备面试', false);
    core.ok('countdowns.create', { title: '面试', targetDate: '2026-11-23' });
    core.ok('countdowns.create', { title: '回家', targetDate: '2026-11-25' });
    const list = proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ);
    askAbout(list.find((c) => c.title === '面试') as ProactiveCandidate);
    core.clock.advance(61 * MIN);
    askAbout(list.find((c) => c.title === '回家') as ProactiveCandidate);
    expect(pendingCheckin(core.db, core.clock.now())).toBeNull();
  });
});

describe('每天的次数', () => {
  let core: TestCore;
  let fav: ProactiveCandidate;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(T0 + HOUR); // 10:00
    core.ok('countdowns.create', { title: '面试', targetDate: '2026-11-25' });
    fav = proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ)[0] as ProactiveCandidate;
  });
  afterEach(() => core.dispose());

  const quota = (): string | null => quotaReason(core.db, readProactiveSettings(core.db), core.clock.now(), TZ);
  const reserve = (): { id: string } | { reason: string } => reserveDelivery(core.db, fav, core.clock.now(), TZ, nextId);

  it('默认每天 2 次，间隔至少 60 分钟', () => {
    expect(reserve()).toHaveProperty('id');
    core.clock.advance(30 * MIN);
    expect(reserve()).toEqual({ reason: 'COOLDOWN' });
    core.clock.advance(30 * MIN);
    expect(reserve()).toHaveProperty('id');
    core.clock.advance(2 * HOUR);
    expect(quota()).toBe('QUOTA');
  });

  it('“少一点”每天 1 次；关掉就不预留', () => {
    core.ok('proactive.setLevel', { level: 'less' });
    expect(reserve()).toHaveProperty('id');
    core.clock.advance(2 * HOUR);
    expect(reserve()).toEqual({ reason: 'QUOTA' });
    core.ok('proactive.setLevel', { level: 'off' });
    expect(quota()).toBe('OFF');
  });

  it('最近 24 小时不超过上限 + 1 次（跨过午夜也算）', () => {
    core.clock.set(T0 + 13 * HOUR); // 22:00
    reserve();
    core.clock.advance(61 * MIN); // 23:01
    reserve();
    core.clock.advance(9 * HOUR); // 第二天 08:01
    expect(reserve()).toHaveProperty('id');
    core.clock.advance(61 * MIN);
    expect(quota()).toBe('ROLLING');
  });

  it('她决定不说时退回次数；每天最多尝试 6 次', () => {
    for (let i = 0; i < 6; i++) {
      const r = reserve() as { id: string };
      skipDelivery(core.db, r.id, core.clock.now());
    }
    expect(quota()).toBe('TRIES');
  });

  it('预留了却没显示的，重启后记为 unknown，照样算用掉', () => {
    reserve();
    core.clock.advance(61 * MIN);
    reserve();
    core.clock.advance(11 * MIN);
    expect(settleStaleReservations(core.db, core.clock.now())).toBe(2);
    const status = core.queries.run<ProactiveStatusDto>('proactive.status', {});
    expect(status).toMatchObject({ usedToday: 2, limit: 2 });
    core.clock.advance(HOUR);
    expect(quota()).toBe('QUOTA');
  });

  it('定下那句话后进信箱；气泡确认后记为已显示', () => {
    const r = reserve() as { id: string };
    const inboxId = finalizeDelivery(core.db, r.id, { candidate: fav, text: '还记得这条吗？', source: 'template' }, core.clock.now(), nextId);
    expect(inboxId).toBeTruthy();
    const bubble = companionBubbleItem(core.db, inboxId as string);
    expect(bubble).toMatchObject({ kind: 'companion', content: '还记得这条吗？', companion: { askConsent: true, openLabel: '去聊聊' } });
    markDeliveriesShown(core.db, [inboxId as string], core.clock.now());
    const status = core.queries.run<ProactiveStatusDto>('proactive.status', {});
    expect(status.recent[0]).toMatchObject({ state: 'shown', text: '还记得这条吗？', source: 'template', reason: fav.reason, beat: 'before' });
    const inbox = core.queries.run<InboxItemDto[]>('inbox.list', {});
    expect(inbox[0]).toMatchObject({ category: 'companion', text: '还记得这条吗？', status: 'unread', companion: { reason: fav.reason } });
  });

  it('已经记为 unknown 的预留不能再定下', () => {
    const r = reserve() as { id: string };
    core.clock.advance(11 * MIN);
    settleStaleReservations(core.db, core.clock.now());
    expect(finalizeDelivery(core.db, r.id, { candidate: fav, text: '晚了', source: 'template' }, core.clock.now(), nextId)).toBeNull();
  });
});

describe('回应和同意', () => {
  let core: TestCore;
  let deliveryId: string;
  let inboxId: string;
  beforeEach(() => {
    core = createTestCore();
    core.clock.set(T0 + HOUR);
    core.ok('countdowns.create', { title: '面试', targetDate: '2026-11-25' });
    const c = proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ)[0] as ProactiveCandidate;
    deliveryId = (reserveDelivery(core.db, c, core.clock.now(), TZ, nextId) as { id: string }).id;
    inboxId = finalizeDelivery(core.db, deliveryId, { candidate: c, text: '还记得吗？', source: 'model' }, core.clock.now(), nextId) as string;
  });
  afterEach(() => core.dispose());

  const inboxStatus = (): string | undefined => core.queries.run<InboxItemDto[]>('inbox.list', {}).find((i) => i.id === inboxId)?.status;

  it('别再提这件事（从气泡里点）：这一条同时收起', () => {
    core.ok('proactive.mute', { target: deliveryTarget(core.db, deliveryId), muted: true, deliveryId });
    expect(inboxStatus()).toBe('read');
    expect(proactiveCandidates(core.db, readProactiveSettings(core.db), core.clock.now(), TZ)).toEqual([]);
  });

  it('稍后：留在信箱未读；看看、收起：已读', () => {
    core.ok('proactive.feedback', { deliveryId, feedback: 'later' });
    expect(inboxStatus()).toBe('unread');
    core.ok('proactive.feedback', { deliveryId, feedback: 'open' });
    expect(inboxStatus()).toBe('read');
  });

  it('这类少一点：这种依据变成“少一点”', () => {
    core.ok('proactive.feedback', { deliveryId, feedback: 'less' });
    expect(readProactiveSettings(core.db).kinds).toEqual({ event: 'less', topic_checkin: 'normal', interest_share: 'normal' });
    expect(inboxStatus()).toBe('read');
  });

  it('去聊聊：她说的话接到对话里，标为她来问的', () => {
    core.ok('chat.openFollowUp', { inboxId });
    const last = chatHistory(core.db).at(-1);
    expect(last).toMatchObject({ role: 'assistant', content: '还记得吗？', followUp: true, companion: true });
    expect(inboxStatus()).toBe('read');
  });

  it('第一次开口问同意：好呀 / 少一点 / 别了', () => {
    core.ok('proactive.consent', { answer: 'yes' });
    expect(readProactiveSettings(core.db)).toMatchObject({ level: 'normal', consented: true });
    expect(companionBubbleItem(core.db, inboxId)?.companion?.askConsent).toBe(false);
    core.ok('proactive.consent', { answer: 'less' });
    expect(readProactiveSettings(core.db).level).toBe('less');
    core.ok('proactive.consent', { answer: 'no' });
    expect(readProactiveSettings(core.db).level).toBe('off');
  });
});

describe('设置命令和对话工具', () => {
  let core: TestCore;
  beforeEach(() => {
    core = createTestCore();
  });
  afterEach(() => core.dispose());

  const prep = (tool: { prepare?: (a: unknown, c: never) => unknown } | undefined, args: unknown, userText: string): unknown =>
    tool?.prepare?.(args, { db: core.db, baseTime: core.clock.now(), timeZone: TZ, userText } as never);

  it('改主动程度：用户明确说了才直接执行，可以撤销回原来的程度', () => {
    expect(prep(setLevel.tool, { level: 'less' }, '少找我说话')).toMatchObject({ kind: 'ready' });
    expect(prep(setLevel.tool, { level: 'off' }, '今天好累')).toMatchObject({ kind: 'needs_input', missing: ['confirm'] });
    const change = core.ok('proactive.setLevel', { level: 'less' });
    expect(setLevel.tool?.summarize(change, {}, TZ)).toBe('主动找用户说话已调成少一点（每天最多 1 次）');
    expect(setLevel.tool?.card?.(core.db, change)).toEqual({ setting: { label: '主动找你说话', value: '少一点（每天最多 1 次）' } });
    const undo = setLevel.tool?.undo?.(change, {});
    expect(undo).toEqual({ command: 'proactive.setLevel', input: { level: 'normal' } });
    core.ok(undo?.command as string, undo?.input);
    expect(readProactiveSettings(core.db).level).toBe('normal');
  });

  it('加安静时段：重复的不重复加，撤销时删掉这一段', () => {
    expect(prep(addQuietHours.tool, { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' }, '工作日上午别打扰我')).toMatchObject({
      kind: 'ready',
    });
    const change = core.ok<{ range: { id: string } }>('proactive.addQuietHours', { days: [5, 1, 2, 3, 4], start: '09:00', end: '12:00' });
    expect(addQuietHours.tool?.summarize(change, {}, TZ)).toContain('工作日 09:00–12:00');
    const again = core.ok<{ range: { id: string } }>('proactive.addQuietHours', { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' });
    expect(again.range.id).toBe(change.range.id);
    expect(readProactiveSettings(core.db).quietHours).toHaveLength(1);
    const undo = addQuietHours.tool?.undo?.(change, {});
    core.ok(undo?.command as string, undo?.input);
    expect(readProactiveSettings(core.db).quietHours).toEqual([]);
    expect(core.exec('proactive.addQuietHours', { days: [1], start: '09:00', end: '09:00' })).toMatchObject({ ok: false });
  });

  it('事项的“可以问问”：明确说了才打开，可以撤销', () => {
    const topic = core.ok<TopicDto>('topics.create', { title: '准备面试' });
    expect(topic.checkinAllowed).toBe(false);
    expect(prep(setTopicCheckin.tool, { id: topic.id, allowed: true }, '你可以时不时问问我面试准备得怎么样')).toMatchObject({
      kind: 'ready',
    });
    expect(prep(setTopicCheckin.tool, { id: topic.id, allowed: true }, '面试好难')).toMatchObject({ kind: 'needs_input' });
    const on = core.ok<TopicDto>('topics.setCheckin', { id: topic.id, allowed: true });
    expect(on.checkinAllowed).toBe(true);
    const undo = setTopicCheckin.tool?.undo?.(on, {});
    expect(undo).toEqual({ command: 'topics.setCheckin', input: { id: topic.id, allowed: false } });
  });
});

describe('那一句话', () => {
  it('超过 60 字、带链接、假装刚在网上看到的都不用', () => {
    expect(acceptableText('  还记得这条吗？\n有空再看看～ ')).toBe('还记得这条吗？ 有空再看看～');
    expect(acceptableText('一'.repeat(61))).toBeNull();
    expect(acceptableText('看看 https://example.com')).toBeNull();
    expect(acceptableText('我刚看到一篇很像的文章')).toBeNull();
    expect(acceptableText('网上说这个方法很好')).toBeNull();
    expect(acceptableText('   ')).toBeNull();
  });

  it('本地模板按这一拍说', () => {
    const t = (beat: ProactiveCandidate['beat'], type: ProactiveCandidate['target']['type'] = 'countdown'): string =>
      templateText({ beat, target: { type, id: 'x' }, title: '面试' });
    expect(t('before')).toBe('明天就是“面试”啦，今晚早点休息～');
    expect(t('dayof')).toBe('今天就是“面试”啦，我在这儿陪着你～');
    expect(t('after')).toBe('“面试”怎么样啦？想说的话可以跟我讲讲～');
    expect(t('midway', 'memory')).toBe('“面试”这几天还顺利吗？');
    expect(t('checkin', 'topic')).toBe('“面试”最近怎么样啦？有新进展可以跟我说说～');
    expect(t('congrats', 'topic')).toBe('“面试”完成啦，辛苦了，恭喜你！');
    expect(t('share', 'reading')).toContain('前阵子读完的“面试”');
    expect(t('share', 'favorite')).toContain('收藏的“面试”');
    for (const beat of ['before', 'dayof', 'after', 'midway', 'checkin', 'congrats', 'share'] as const) {
      expect(acceptableText(templateText({ beat, target: { type: 'favorite', id: 'x' }, title: '一'.repeat(40) }))).not.toBeNull();
    }
  });
});
