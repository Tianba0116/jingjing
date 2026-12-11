// 主动陪伴：她偶尔主动找你说一句话。
// 依据是“她惦记的事”（proactive-threads.ts），只来自你自己的记录，由本地筛选，不用模型；
// 能不能开口由门禁和每天的次数决定，也都在本地算。模型只负责从候选里挑一个、写那一句话。
// 次数先在事务里预留再展示：重启不会多得次数，展示失败也算用掉。

import { z } from 'zod';
import { CommandErrorCodes } from '../../shared/contracts/command';
import {
  BLOCK_REASON_TEXT,
  COMPANION_TEXT_MAX,
  DAILY_LIMIT,
  DEFAULT_PROACTIVE_SETTINGS,
  HM,
  KIND_SETTING_LABELS,
  PROACTIVE_KIND_LABELS,
  PROACTIVE_LEVEL_LABELS,
  QUIET_HOURS_MAX,
  inQuietRange,
  isNight,
  quietRangeText,
  type CompanionBubble,
  type CompanionInboxDto,
  type CompanionTarget,
  COMPANION_TARGET_TYPES,
  opensSource,
  type ProactiveBeat,
  type ProactiveThreadDto,
  type ProactiveDeliveryDto,
  type ProactiveFeedback,
  type ProactiveKind,
  type ProactiveLevel,
  type ProactiveSettings,
  type ProactiveStatusDto,
  type QuietRange,
} from '../../shared/contracts/proactive';
import type { BubbleItem } from '../../shared/contracts/reminders';
import { shortTitle } from '../../shared/desk-tags';
import { CommandError, defineCommand, requireExplicit, sourceMessageId } from '../application/commands';
import { defineQuery } from '../application/queries';
import { toZoned } from '../application/time-resolver';
import type { Database } from '../storage/database';
import { localDate } from './brief';
import { readValue, writeValue } from './preferences';
import { proactiveThreads, targetTitle, type ProactiveCandidate } from './proactive-threads';

export { pendingCheckin, proactiveCandidates, type ProactiveCandidate } from './proactive-threads';

const SETTINGS_KEY = 'proactive';
/** 最近一次被拦下的原因：只是诊断信息，放在应用设置里，不算用户偏好 */
export const LAST_BLOCKED_KEY = 'proactive.lastBlocked';

const DAY = 24 * 60 * 60_000;
export const COOLDOWN_MS = 60 * 60_000;
export const ROLLING_MS = DAY;
/** 每天最多尝试几次（含她决定不说的），防止反复请求模型 */
export const DAILY_TRIES = 6;
/** 预留后超过这么久还没显示：应用多半在中途退出了 */
export const STALE_RESERVED_MS = 10 * 60_000;
/** 刚打开应用的这段时间不开口 */
export const WARMUP_MS = 20 * 60_000;
/** 这么久没碰键盘鼠标就当作不在电脑前 */
export const AWAY_IDLE_MS = 5 * 60_000;

const Level = z.enum(['off', 'less', 'normal']);
const KindSettingSchema = z.enum(['normal', 'less', 'off']);
const Kind = z.enum(['event', 'topic_checkin', 'interest_share']);
const HourMinute = z.string().regex(HM, '时间要写成 HH:MM');
const Days = z.array(z.number().int().min(1).max(7)).min(1).max(7);

const QuietRangeSchema = z.object({ id: z.string().min(1).max(100), days: Days, start: HourMinute, end: HourMinute });

const SettingsSchema = z.object({
  level: Level,
  // 旧的设置里没有 event：默认正常
  kinds: z.object({ event: KindSettingSchema.default('normal'), topic_checkin: KindSettingSchema, interest_share: KindSettingSchema }),
  quietHours: z.array(QuietRangeSchema).max(QUIET_HOURS_MAX),
  consented: z.boolean(),
});

export function readProactiveSettings(db: Database): ProactiveSettings {
  const value = readValue(db, SETTINGS_KEY, SettingsSchema);
  return value ? { ...value, quietHours: value.quietHours.map((r) => ({ ...r, days: [...r.days] })) } : structuredClone(DEFAULT_PROACTIVE_SETTINGS);
}

function writeSettings(db: Database, settings: ProactiveSettings, sourceMessage: string | null, now: number): void {
  writeValue(db, SETTINGS_KEY, settings, sourceMessage, now);
}

// ---------- 命令 ----------

/** 对话里明确在说“主动找我说话”这件事 */
const EXPLICIT_LEVEL = /主动|找我|打扰|说话|开口|别烦|烦我|吵/;
const EXPLICIT_QUIET = /打扰|安静|免打扰|别.{0,6}(找|吵|说|叫|烦)|不要.{0,6}(找|吵|说|叫|烦)/;

export interface ProactiveChange {
  settings: ProactiveSettings;
  previousLevel: ProactiveLevel;
  /** 加的那段安静时段 */
  range?: QuietRange;
}

function levelText(level: ProactiveLevel): string {
  return level === 'off' ? '关（不主动找你说话）' : `${PROACTIVE_LEVEL_LABELS[level]}（每天最多 ${DAILY_LIMIT[level]} 次）`;
}

export const setLevel = defineCommand({
  name: 'proactive.setLevel',
  input: z.object({ level: Level }),
  invalidates: ['settings'],
  tool: {
    description:
      '调整你主动找用户说话的频率（提醒不受影响）。只有用户明确要求时调用：“少找我说话”“一天找我一次就好”填 less；“别主动找我了”“不要主动跟我说话”填 off；“可以多找我聊聊”“恢复默认”填 normal。',
    parameters: z.object({ level: Level.describe('off 不主动说话；less 每天最多 1 次；normal 默认，每天最多 2 次') }),
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as { level: ProactiveLevel };
      return requireExplicit(ctx, EXPLICIT_LEVEL, { input: args }, {
        question: `要把主动找你说话调成“${PROACTIVE_LEVEL_LABELS[args.level]}”吗？`,
        label: '调整',
        partial: args,
      });
    },
    summarize(result) {
      return `主动找用户说话已调成${levelText((result as ProactiveChange).settings.level)}`;
    },
    card(_db, result) {
      return { setting: { label: '主动找你说话', value: levelText((result as ProactiveChange).settings.level) } };
    },
    undo(result) {
      return { command: 'proactive.setLevel', input: { level: (result as ProactiveChange).previousLevel } };
    },
  },
  execute({ db, now, meta }, input): ProactiveChange {
    const before = readProactiveSettings(db);
    // 用户自己调过就算回答过“可以偶尔找你说话吗”
    const settings = { ...before, level: input.level, consented: true };
    writeSettings(db, settings, sourceMessageId(db, meta), now);
    return { settings, previousLevel: before.level };
  },
});

export const setKind = defineCommand({
  name: 'proactive.setKind',
  input: z.object({ kind: Kind, setting: KindSettingSchema }),
  invalidates: ['settings'],
  execute({ db, now, meta }, input): ProactiveChange {
    const before = readProactiveSettings(db);
    const settings = { ...before, kinds: { ...before.kinds, [input.kind]: input.setting } };
    writeSettings(db, settings, sourceMessageId(db, meta), now);
    return { settings, previousLevel: before.level };
  },
});

const QuietInput = z
  .object({ days: Days, start: HourMinute, end: HourMinute })
  .refine((v) => v.start !== v.end, { message: '开始和结束不能是同一时间', path: ['end'] });

export const addQuietHours = defineCommand({
  name: 'proactive.addQuietHours',
  input: QuietInput,
  invalidates: ['settings'],
  tool: {
    description:
      '用户明确说某段时间别打扰时，加一段安静时段：这段时间你不主动开口（提醒照常）。例如“工作日上午别打扰我”。含糊的说法用这些时间：工作日上午 09:00–12:00，工作日下午 14:00–18:00，午休 12:00–13:30，晚上 19:00–23:00。说不清是哪段时间时先问用户，不要猜。',
    parameters: z.object({
      days: Days.describe('星期几，1～7 表示周一到周日；工作日填 [1,2,3,4,5]，每天填 [1,2,3,4,5,6,7]'),
      start: HourMinute.describe('开始时间，24 小时制 HH:MM'),
      end: HourMinute.describe('结束时间，24 小时制 HH:MM；早于开始时间表示到第二天'),
    }),
    risk: 'undoable',
    prepare(raw, ctx) {
      const args = raw as { days: number[]; start: string; end: string };
      if (args.start === args.end) return { kind: 'needs_input', missing: ['time'], question: '是从几点到几点呢？', partial: args };
      return requireExplicit(ctx, EXPLICIT_QUIET, { input: args }, {
        question: `要在${quietRangeText(args)}不主动找你说话吗？`,
        label: '加上这段安静时段',
        partial: args,
      });
    },
    summarize(result) {
      const r = result as ProactiveChange;
      return `已加一段安静时段：${r.range ? quietRangeText(r.range) : ''}，这段时间不主动开口，提醒照常`;
    },
    card(_db, result) {
      const r = result as ProactiveChange;
      return { setting: { label: '安静时段', value: r.range ? quietRangeText(r.range) : '' } };
    },
    undo(result) {
      const r = result as ProactiveChange;
      return r.range ? { command: 'proactive.removeQuietHours', input: { id: r.range.id } } : null;
    },
  },
  execute({ db, now, meta, newId }, input): ProactiveChange {
    const before = readProactiveSettings(db);
    const days = [...new Set(input.days)].sort((a, b) => a - b);
    const same = before.quietHours.find((r) => r.start === input.start && r.end === input.end && r.days.join(',') === days.join(','));
    if (same) return { settings: before, previousLevel: before.level, range: same };
    if (before.quietHours.length >= QUIET_HOURS_MAX) {
      throw new CommandError(CommandErrorCodes.invalidState, `安静时段最多 ${QUIET_HOURS_MAX} 段，先删掉一段吧`);
    }
    const range: QuietRange = { id: newId(), days, start: input.start, end: input.end };
    const settings = { ...before, quietHours: [...before.quietHours, range] };
    writeSettings(db, settings, sourceMessageId(db, meta), now);
    return { settings, previousLevel: before.level, range };
  },
});

export const removeQuietHours = defineCommand({
  name: 'proactive.removeQuietHours',
  input: z.object({ id: z.string().min(1).max(100) }),
  invalidates: ['settings'],
  execute({ db, now, meta }, input): ProactiveChange {
    const before = readProactiveSettings(db);
    const settings = { ...before, quietHours: before.quietHours.filter((r) => r.id !== input.id) };
    if (settings.quietHours.length !== before.quietHours.length) writeSettings(db, settings, sourceMessageId(db, meta), now);
    return { settings, previousLevel: before.level };
  },
});

/**
 * 对她说的那句话的回应。
 * open 看看、dismiss 收起：这一条已读；later 稍后：留在信箱未读；less 这类少一点：这种依据每 7 天最多 1 次。
 */
export const giveFeedback = defineCommand({
  name: 'proactive.feedback',
  input: z.object({ deliveryId: z.string().min(1).max(100), feedback: z.enum(['open', 'later', 'less', 'dismiss']) }),
  invalidates: ['inbox', 'settings'],
  execute({ db, now, meta }, input): { delivery: ProactiveDeliveryDto; settings: ProactiveSettings } {
    const row = findDelivery(db, input.deliveryId);
    if (!row) throw new CommandError(CommandErrorCodes.notFound);
    db.run('UPDATE proactive_deliveries SET feedback = ?, updated_at = ? WHERE id = ?', input.feedback, now, row.id);
    if (input.feedback !== 'later') {
      db.run(
        `UPDATE inbox_items SET status = 'read', read_at = ? WHERE source_type = 'proactive' AND source_id = ? AND status = 'unread'`,
        now,
        row.id,
      );
    }
    let settings = readProactiveSettings(db);
    if (input.feedback === 'less' && settings.kinds[row.kind] === 'normal') {
      settings = { ...settings, kinds: { ...settings.kinds, [row.kind]: 'less' } };
      writeSettings(db, settings, sourceMessageId(db, meta), now);
    }
    return { delivery: toDeliveryDto(findDelivery(db, row.id) as DeliveryRow), settings };
  },
});

/** 第一次开口时的回答：好呀 / 少一点 / 别了 */
export const answerConsent = defineCommand({
  name: 'proactive.consent',
  input: z.object({ answer: z.enum(['yes', 'less', 'no']) }),
  invalidates: ['settings'],
  execute({ db, now, meta }, input): ProactiveChange {
    const before = readProactiveSettings(db);
    const level: ProactiveLevel = input.answer === 'yes' ? before.level : input.answer === 'less' ? 'less' : 'off';
    const settings = { ...before, level, consented: true };
    writeSettings(db, settings, sourceMessageId(db, meta), now);
    return { settings, previousLevel: before.level };
  },
});

const Target = z.object({ type: z.enum(COMPANION_TARGET_TYPES), id: z.string().min(1).max(100) });

/**
 * 别再提这件事（或恢复）。从气泡、信箱里点时带上那一次的 id：那一条同时收起。
 * 只影响主动开口，原来的记录不动。
 */
export const muteThread = defineCommand({
  name: 'proactive.mute',
  input: z.object({ target: Target, muted: z.boolean(), deliveryId: z.string().min(1).max(100).optional() }),
  invalidates: ['inbox', 'settings'],
  execute({ db, now }, input): { target: CompanionTarget; muted: boolean; title: string | null } {
    const { target } = input;
    if (input.muted) {
      db.run(
        'INSERT INTO proactive_mutes (target_type, target_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
        target.type,
        target.id,
        now,
      );
    } else {
      db.run('DELETE FROM proactive_mutes WHERE target_type = ? AND target_id = ?', target.type, target.id);
    }
    if (input.deliveryId) {
      db.run(`UPDATE proactive_deliveries SET feedback = 'dismiss', updated_at = ? WHERE id = ?`, now, input.deliveryId);
      db.run(
        `UPDATE inbox_items SET status = 'read', read_at = ? WHERE source_type = 'proactive' AND source_id = ? AND status = 'unread'`,
        now,
        input.deliveryId,
      );
    }
    return { target, muted: input.muted, title: targetTitle(db, target) };
  },
});

export const proactiveCommands = [setLevel, setKind, addQuietHours, removeQuietHours, giveFeedback, answerConsent, muteThread];

// ---------- 门禁：纯计算 ----------

export interface ProactiveSignals {
  locked: boolean;
  asleep: boolean;
  /** 专注或番茄钟进行中 */
  focusing: boolean;
  quietMode: boolean;
  petVisible: boolean;
  /** 外部程序全屏；看不出来时是 unknown，按全屏算 */
  fullscreen: boolean | 'unknown';
  /** 你正在用本应用的输入框，或刚刚还在打字 */
  typing: boolean;
  idleMs: number;
  startedAt: number;
  /** 提醒气泡正在显示 */
  bubbleVisible: boolean;
}

/** 现在能不能开口；不能时给出原因码 */
export function gateReason(settings: ProactiveSettings, signals: ProactiveSignals, now: number, timeZone: string): string | null {
  if (settings.level === 'off') return 'OFF';
  return busyReason(settings, signals, now, timeZone) ?? (now - signals.startedAt < WARMUP_MS ? 'WARMUP' : null) ?? idleReason(signals);
}

/**
 * 你现在忙不忙、方不方便被打扰：锁屏、睡眠、夜里、安静时段、安静模式、专注、宠物藏起来、全屏。
 * 每天早上的论文也用它（主动陪伴关了照样送，也不用等启动后的 20 分钟）。
 */
export function busyReason(settings: ProactiveSettings, signals: ProactiveSignals, now: number, timeZone: string): string | null {
  if (signals.locked) return 'LOCKED';
  if (signals.asleep) return 'ASLEEP';
  const z = toZoned(now, timeZone);
  const minutes = z.hour * 60 + z.minute;
  if (isNight(minutes)) return 'NIGHT';
  if (settings.quietHours.some((r) => inQuietRange(r, z.weekday, minutes))) return 'QUIET_HOURS';
  if (signals.quietMode) return 'QUIET_MODE';
  if (signals.focusing) return 'FOCUS';
  if (!signals.petVisible) return 'PET_HIDDEN';
  if (signals.fullscreen !== false) return 'FULLSCREEN';
  return null;
}

/** 人不在、正在打字、气泡在显示 */
export function idleReason(signals: Pick<ProactiveSignals, 'idleMs' | 'typing' | 'bubbleVisible'>): string | null {
  if (signals.idleMs >= AWAY_IDLE_MS) return 'AWAY';
  if (signals.typing) return 'TYPING';
  if (signals.bubbleVisible) return 'BUBBLE';
  return null;
}

// ---------- 配额 ----------

const COUNTED = `state IN ('reserved', 'shown', 'unknown')`;

export function usedOn(db: Database, date: string): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM proactive_deliveries WHERE local_date = ? AND ${COUNTED}`, date)?.n ?? 0;
}

/** 次数还够不够；不够时给出原因码 */
export function quotaReason(db: Database, settings: ProactiveSettings, now: number, timeZone: string): string | null {
  const limit = DAILY_LIMIT[settings.level];
  if (limit === 0) return 'OFF';
  const date = localDate(now, timeZone);
  if (usedOn(db, date) >= limit) return 'QUOTA';
  const last = db.get<{ at: number | null }>(`SELECT MAX(created_at) AS at FROM proactive_deliveries WHERE ${COUNTED}`)?.at ?? null;
  if (last !== null && now - last < COOLDOWN_MS) return 'COOLDOWN';
  const rolling =
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM proactive_deliveries WHERE created_at > ? AND ${COUNTED}`, now - ROLLING_MS)?.n ?? 0;
  if (rolling >= limit + 1) return 'ROLLING';
  const tries = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM proactive_deliveries WHERE local_date = ?', date)?.n ?? 0;
  if (tries >= DAILY_TRIES) return 'TRIES';
  return null;
}

/** 在事务里再查一次次数并占用一次；次数不够时返回原因码 */
export function reserveDelivery(
  db: Database,
  candidate: ProactiveCandidate,
  now: number,
  timeZone: string,
  newId: () => string,
): { id: string } | { reason: string } {
  return db.transaction(() => {
    const reason = quotaReason(db, readProactiveSettings(db), now, timeZone);
    if (reason) return { reason };
    const id = newId();
    db.run(
      `INSERT INTO proactive_deliveries (id, kind, target_type, target_id, beat, topic_id, reason, state, local_date, turn_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
      id,
      candidate.kind,
      candidate.target.type,
      candidate.target.id,
      candidate.beat,
      candidate.topicId,
      candidate.reason,
      localDate(now, timeZone),
      id,
      now,
      now,
    );
    return { id };
  });
}

/** 启动时：预留了却一直没显示的，记为 unknown（照样算用掉） */
export function settleStaleReservations(db: Database, now: number): number {
  return db.run(
    `UPDATE proactive_deliveries SET state = 'unknown', updated_at = ? WHERE state = 'reserved' AND created_at < ?`,
    now,
    now - STALE_RESERVED_MS,
  ).changes;
}

/** 她决定不说：退回这次的次数 */
export function skipDelivery(db: Database, id: string, now: number): void {
  db.run(`UPDATE proactive_deliveries SET state = 'skipped', updated_at = ? WHERE id = ? AND state = 'reserved'`, now, id);
}

/**
 * 定下要说的那一句（可能改了依据：模型从候选里另选了一个），同一事务里放进信箱。
 * 返回信箱项 id；这一条已经不是预留状态（例如被启动清理记为 unknown）时返回 null。
 */
export function finalizeDelivery(
  db: Database,
  id: string,
  pick: { candidate: ProactiveCandidate; text: string; source: 'model' | 'template' },
  now: number,
  newId: () => string,
): string | null {
  return db.transaction(() => {
    const row = findDelivery(db, id);
    if (!row || row.state !== 'reserved') return null;
    const { candidate } = pick;
    db.run(
      `UPDATE proactive_deliveries SET kind = ?, target_type = ?, target_id = ?, beat = ?, topic_id = ?, reason = ?, text = ?, text_source = ?,
         updated_at = ? WHERE id = ?`,
      candidate.kind,
      candidate.target.type,
      candidate.target.id,
      candidate.beat,
      candidate.topicId,
      candidate.reason,
      pick.text,
      pick.source,
      now,
      id,
    );
    const inboxId = newId();
    db.run(
      `INSERT INTO inbox_items (id, source_type, source_id, source_revision, category, status, due_at, created_at)
       VALUES (?, 'proactive', ?, 1, 'companion', 'unread', ?, ?)`,
      inboxId,
      id,
      now,
      now,
    );
    return inboxId;
  });
}

/** 气泡确认显示后：这一次算真的说出口了 */
export function markDeliveriesShown(db: Database, inboxIds: string[], now: number): void {
  for (const inboxId of inboxIds) {
    db.run(
      `UPDATE proactive_deliveries SET state = 'shown', shown_at = ?, updated_at = ?
       WHERE id = (SELECT source_id FROM inbox_items WHERE id = ? AND source_type = 'proactive') AND state IN ('reserved', 'unknown')`,
      now,
      now,
      inboxId,
    );
  }
}

// ---------- 那一句话 ----------

const LINK = /https?:|www\.|\]\(|[a-z0-9-]+\.(com|cn|org|net|io)\b/i;
/** 她没有联网，不能装作刚在网上看到 */
const FAKE_SOURCE = /刚看到|刚刚看到|网上|新闻|热搜|刷到/;

/** 模型写的那句话能不能用；不能用时改用本地模板 */
export function acceptableText(text: string): string | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (Array.from(clean).length > COMPANION_TEXT_MAX) return null;
  if (LINK.test(clean) || FAKE_SOURCE.test(clean)) return null;
  return clean;
}

/** 没有模型、或模型写的不能用时的说法：按这一拍说，不编造 */
export function templateText(candidate: Pick<ProactiveCandidate, 'beat' | 'target' | 'title'>): string {
  const title = shortTitle(candidate.title, 16);
  switch (candidate.beat) {
    case 'before':
      return `明天就是“${title}”啦，今晚早点休息～`;
    case 'dayof':
      return `今天就是“${title}”啦，我在这儿陪着你～`;
    case 'after':
      return `“${title}”怎么样啦？想说的话可以跟我讲讲～`;
    case 'midway':
      return `“${title}”这几天还顺利吗？`;
    case 'congrats':
      return `“${title}”完成啦，辛苦了，恭喜你！`;
    case 'checkin':
      return `“${title}”最近怎么样啦？有新进展可以跟我说说～`;
    case 'share':
      return candidate.target.type === 'reading' ? `想起你前阵子读完的“${title}”，和你在忙的事有点关系～` : `想起你收藏的“${title}”，和你在忙的事有点关系～`;
  }
}

// ---------- 展示和查询 ----------

interface DeliveryRow {
  id: string;
  kind: ProactiveKind;
  target_type: CompanionTarget['type'];
  target_id: string;
  beat: ProactiveBeat;
  topic_id: string | null;
  message_id: string | null;
  reason: string;
  text: string | null;
  text_source: 'model' | 'template' | null;
  state: ProactiveDeliveryDto['state'];
  local_date: string;
  feedback: ProactiveFeedback | null;
  turn_id: string | null;
  created_at: number;
  shown_at: number | null;
}

function findDelivery(db: Database, id: string): DeliveryRow | undefined {
  return db.get<DeliveryRow>('SELECT * FROM proactive_deliveries WHERE id = ?', id);
}

function targetOf(row: DeliveryRow): CompanionTarget {
  return { type: row.target_type, id: row.target_id } as CompanionTarget;
}

function toDeliveryDto(row: DeliveryRow): ProactiveDeliveryDto {
  return {
    id: row.id,
    kind: row.kind,
    beat: row.beat,
    reason: row.reason,
    text: row.text,
    source: row.text_source,
    state: row.state,
    feedback: row.feedback,
    target: targetOf(row),
    createdAt: row.created_at,
    shownAt: row.shown_at,
  };
}

export function openLabelOf(target: CompanionTarget): string {
  return opensSource(target) ? '看看' : '去聊聊';
}

function deliveryForInbox(db: Database, inboxId: string): DeliveryRow | undefined {
  return db.get<DeliveryRow>(
    `SELECT d.* FROM proactive_deliveries d JOIN inbox_items i ON i.source_id = d.id AND i.source_type = 'proactive' WHERE i.id = ?`,
    inboxId,
  );
}

/** 气泡里的这一条（展示前再核验仍是未读） */
export function companionBubbleItem(db: Database, inboxId: string): BubbleItem | null {
  const unread = db.get(`SELECT 1 FROM inbox_items WHERE id = ? AND status = 'unread' AND category = 'companion'`, inboxId);
  const row = unread ? deliveryForInbox(db, inboxId) : undefined;
  if (!row || !row.text) return null;
  const companion: CompanionBubble = {
    deliveryId: row.id,
    kind: row.kind,
    reason: row.reason,
    target: targetOf(row),
    openLabel: openLabelOf(targetOf(row)),
    askConsent: !readProactiveSettings(db).consented,
  };
  return { inboxId, kind: 'companion', reminderId: row.id, content: row.text, dueAt: row.created_at, companion };
}

/** 信箱里的这一条：她说的话和依据 */
export function companionInbox(db: Database, deliveryId: string): { text: string; companion: CompanionInboxDto } | null {
  const row = findDelivery(db, deliveryId);
  if (!row) return null;
  return {
    text: row.text ?? '',
    companion: {
      deliveryId: row.id,
      kind: row.kind,
      reason: row.reason,
      target: targetOf(row),
      openLabel: openLabelOf(targetOf(row)),
      feedback: row.feedback,
    },
  };
}

export function companionInboxId(db: Database, deliveryId: string): string | null {
  return (
    db.get<{ id: string }>(`SELECT id FROM inbox_items WHERE source_type = 'proactive' AND source_id = ? AND category = 'companion'`, deliveryId)
      ?.id ?? null
  );
}

export function deliveryTarget(db: Database, deliveryId: string): CompanionTarget | null {
  const row = findDelivery(db, deliveryId);
  return row ? targetOf(row) : null;
}

const LastBlocked = z.object({ reason: z.string(), at: z.number() });

export const proactiveQueries = [
  defineQuery({
    name: 'proactive.status',
    input: z.object({}).strict(),
    run: ({ db, now, timeZone }): ProactiveStatusDto => {
      const settings = readProactiveSettings(db);
      const blocked = db.get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key = ?', LAST_BLOCKED_KEY);
      let lastBlocked: ProactiveStatusDto['lastBlocked'] = null;
      try {
        const parsed = blocked ? LastBlocked.safeParse(JSON.parse(blocked.value_json)) : null;
        if (parsed?.success && BLOCK_REASON_TEXT[parsed.data.reason]) lastBlocked = parsed.data;
      } catch {
        lastBlocked = null;
      }
      return {
        settings,
        limit: DAILY_LIMIT[settings.level],
        usedToday: usedOn(db, localDate(now, timeZone)),
        recent: db
          .all<DeliveryRow>(
            `SELECT * FROM proactive_deliveries WHERE state IN ('shown', 'unknown') AND text IS NOT NULL ORDER BY created_at DESC LIMIT 10`,
          )
          .map(toDeliveryDto),
        lastBlocked,
      };
    },
  }),
  defineQuery({
    name: 'proactive.threads',
    input: z.object({}).strict(),
    run: ({ db, now, timeZone }): ProactiveThreadDto[] => proactiveThreads(db, readProactiveSettings(db), now, timeZone),
  }),
];

/** 设置里两种依据的说明，例如“分享你收藏和读过的东西：少一点” */
export function kindSummary(settings: ProactiveSettings): string[] {
  return (Object.keys(PROACTIVE_KIND_LABELS) as ProactiveKind[]).map(
    (k) => `${PROACTIVE_KIND_LABELS[k]}：${KIND_SETTING_LABELS[settings.kinds[k]]}`,
  );
}
