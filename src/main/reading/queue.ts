// 阅读队列：一次只读一份，其余排队；状态持久化在 reading_jobs，重启后从中断处继续。
// 读取文件、抓网页、请求模型都在事务之外；写入读取结果、写入卡片是短事务。
// 本地文件第一次发给模型前先问；细读前先估计用量、等你确认。

import { basename } from 'node:path';
import { READING_LIMITS, type ReadingPoint, type ReadingState } from '../../shared/contracts/reading';
import type { ModelAdapter } from '../conversation/model-adapter';
import type { Database } from '../storage/database';
import {
  addItem,
  findItem,
  findJob,
  loadChunks,
  purgeExpiredText,
  readReadingSettings,
  saveReadOutput,
  saveSummary,
  setJob,
  type ItemRow,
} from '../domains/reading';
import { estimateTokens, recordUsage, usageAllowed } from '../domains/usage';
import { toChunks, type Chunk } from './chunks';
import { fullText, type ReadResult } from './document';
import { parseWebUrl, type Fetcher } from './fetcher';
import { fingerprint, fingerprintFile, probeFile, readLink, readLocalFile, readText } from './readers';
import {
  buildMergePrompt,
  buildPrompt,
  buildSegmentPrompt,
  callModel,
  estimateFullTokens,
  extractJson,
  pickQuickChunks,
  PROMPT_VERSION,
  segmentsForFull,
  validateCard,
  validateNotes,
  type ModelCall,
} from './summarizer';
import { canonicalUrl } from './web';

export interface QueueDeps {
  db: Database;
  now(): number;
  newId(): string;
  timeZone: string;
  fetcher: Fetcher;
  createAdapter(): { adapter: ModelAdapter; label: string } | null;
  /** 某份资料的状态变了（刷新界面） */
  onChanged(itemId: string): void;
  /** 一份读完、读不了或需要你回应（宠物说一句、进信箱） */
  onSettled(itemId: string, state: ReadingState): void;
  /** 队列开始读、全部读完（宠物显示“在读”） */
  onBusy(busy: boolean): void;
}

/** 喂进来的东西处理结果 */
export interface FeedOutcome {
  /** linkHost：新收下、还没读出标题的链接（宠物说“收到这个链接”而不是网址当标题） */
  accepted: Array<{ id: string; title: string; existed: boolean; previousState: ReadingState | null; linkHost?: string }>;
  refused: Array<{ name: string; reason: string }>;
  /** 较短的一段文字：先问用户怎么处理 */
  shortText: string | null;
}

/** 模型输出不合格时，同一次读最多请求几次 */
const MAX_ATTEMPTS = 2;

interface Card {
  depth: 'quick' | 'full';
  oneLine: string;
  points: ReadingPoint[];
  keywords: string[];
  truncatedAt: number | null;
}

export class ReadingQueue {
  private running = false;
  private current: { itemId: string; controller: AbortController } | null = null;
  private stopped = false;

  constructor(private readonly d: QueueDeps) {}

  /** 启动：上次没读完的（读取中、总结中）放回队列，继续读 */
  start(): void {
    const now = this.d.now();
    this.d.db.run(`UPDATE reading_jobs SET state = 'queued', progress = NULL, updated_at = ? WHERE state IN ('reading', 'summarizing')`, now);
    this.kick();
  }

  dispose(): void {
    this.stopped = true;
    this.current?.controller.abort();
  }

  /** 有命令改了阅读状态（停止、重读、同意）：被叫停的中止，排队的开始读 */
  onCommitted(): void {
    if (this.current) {
      const job = findJob(this.d.db, this.current.itemId);
      if (!job || job.state === 'stopped') this.current.controller.abort();
    }
    this.kick();
  }

  get busy(): boolean {
    return this.running;
  }

  // ---------- 喂进来 ----------

  /** askShort：较短的文字先问怎么处理（拖到宠物身上时）；用户已经点了“读一下”时为 false */
  async feed(payload: { paths: string[]; uris: string[]; text: string | null }, intent: 'read' | 'save' = 'read', askShort = true): Promise<FeedOutcome> {
    const out: FeedOutcome = { accepted: [], refused: [], shortText: null };
    for (const path of payload.paths) {
      const name = basename(path);
      const probe = await probeFile(path);
      if (!probe.ok) {
        out.refused.push({ name, reason: probe.failure === 'TOO_LARGE' ? '太大了' : probe.failure === 'NOT_FOUND' ? '找不到文件' : '这个格式我还不会读' });
        continue;
      }
      const key = await fingerprintFile(path);
      if (!key) {
        out.refused.push({ name, reason: '打不开这个文件' });
        continue;
      }
      const r = addItem(this.d.db, { origin: 'file', dedupeKey: `file:${key}`, title: name.replace(/\.[^.]+$/, ''), url: null, filePath: path, text: null, intent }, this.d.now(), () => this.d.newId());
      // 同一份内容换了位置：记住新的位置
      if (r.existed) this.d.db.run('UPDATE content_items SET file_path = ? WHERE id = ?', path, r.id);
      out.accepted.push({ id: r.id, title: findItem(this.d.db, r.id)?.title ?? name, existed: r.existed, previousState: r.previousState });
    }
    for (const raw of payload.uris) {
      const url = parseWebUrl(raw);
      if (!url) {
        out.refused.push({ name: raw.slice(0, 40), reason: '只认 http 和 https 的网页链接' });
        continue;
      }
      const key = canonicalUrl(url.toString());
      const r = addItem(this.d.db, { origin: 'link', dedupeKey: `link:${key}`, title: url.hostname, url: key, filePath: null, text: null, intent }, this.d.now(), () => this.d.newId());
      const title = findItem(this.d.db, r.id)?.title ?? url.hostname;
      out.accepted.push({ id: r.id, title, existed: r.existed, previousState: r.previousState, ...(title === url.hostname ? { linkHost: url.hostname } : {}) });
    }
    const text = payload.text?.trim() ?? '';
    if (text) {
      // 只是一个链接的文字：当作链接
      const asUrl = /^\S+$/.test(text) ? parseWebUrl(text) : null;
      if (asUrl && payload.uris.length === 0) return this.feed({ paths: [], uris: [text], text: null }, intent, askShort).then((r) => ({ ...r, accepted: [...out.accepted, ...r.accepted], refused: [...out.refused, ...r.refused] }));
      if (text.length > READING_LIMITS.textChars) out.refused.push({ name: '这段文字', reason: `太长了（超过 ${READING_LIMITS.textChars / 10000} 万字）` });
      else if (askShort && text.length < READING_LIMITS.shortTextChars && out.accepted.length === 0) out.shortText = text;
      else {
        const r = addItem(this.d.db, { origin: 'text', dedupeKey: `text:${fingerprint(text)}`, title: titleOf(text), url: null, filePath: null, text, intent }, this.d.now(), () => this.d.newId());
        out.accepted.push({ id: r.id, title: findItem(this.d.db, r.id)?.title ?? titleOf(text), existed: r.existed, previousState: r.previousState });
      }
    }
    // 已经读过的不重新排队：addItem 只在新建时排队
    this.kick();
    return out;
  }

  // ---------- 处理 ----------

  private kick(): void {
    if (this.running || this.stopped) return;
    void this.loop();
  }

  private nextJob(): string | null {
    return this.d.db.get<{ item_id: string }>(`SELECT item_id FROM reading_jobs WHERE state = 'queued' ORDER BY queued_at LIMIT 1`)?.item_id ?? null;
  }

  private async loop(): Promise<void> {
    this.running = true;
    this.d.onBusy(true);
    try {
      for (let id = this.nextJob(); id && !this.stopped; id = this.nextJob()) {
        const controller = new AbortController();
        this.current = { itemId: id, controller };
        try {
          await this.process(id, controller.signal);
        } catch (error) {
          console.error('[reading] job failed:', error instanceof Error ? error.name : 'unknown');
          this.finish(id, 'failed', 'MODEL');
        } finally {
          this.current = null;
        }
      }
    } finally {
      this.running = false;
      this.d.onBusy(false);
    }
  }

  private set(id: string, patch: Parameters<typeof setJob>[2]): void {
    setJob(this.d.db, id, patch, this.d.now());
    this.d.onChanged(id);
  }

  private finish(id: string, state: ReadingState, failure: Parameters<typeof setJob>[2]['failure'] = null, progress: string | null = null): void {
    this.set(id, { state, failure, progress });
    purgeExpiredText(this.d.db, this.d.now());
    this.d.onSettled(id, state);
  }

  private stoppedNow(id: string, signal: AbortSignal): boolean {
    return signal.aborted || findJob(this.d.db, id)?.state === 'stopped';
  }

  private async process(id: string, signal: AbortSignal): Promise<void> {
    const item = findItem(this.d.db, id);
    const job = findJob(this.d.db, id);
    if (!item || !job || item.deleted_at !== null) return;

    // 1. 读取（已经读过、片段还在的跳过）
    let chunks = loadChunks(this.d.db, id);
    if (chunks.length === 0) {
      this.set(id, { state: 'reading', progress: '正在打开', failure: null });
      const result = await this.read(item, signal);
      if (this.stoppedNow(id, signal)) return this.set(id, { state: 'stopped', progress: null });
      if (!result.ok) return this.finish(id, 'failed', result.failure);
      chunks = toChunks(result.doc.blocks);
      if (chunks.length === 0) return this.finish(id, 'failed', 'NO_CONTENT');
      saveReadOutput(
        this.d.db,
        id,
        {
          kind: result.doc.kind,
          title: result.doc.title,
          authors: result.doc.authors,
          source: result.doc.source,
          publishedAt: result.doc.publishedAt,
          url: result.doc.finalUrl,
          pages: result.doc.pages,
          text: fullText(result.doc),
          abstract: result.doc.abstract,
          chunks,
        },
        this.d.now(),
      );
      this.d.onChanged(id);
    }

    // 2. 只保存
    const fresh = findJob(this.d.db, id) ?? job;
    if (fresh.intent === 'save') return this.finish(id, 'saved');

    // 3. 能不能发给模型
    const built = this.d.createAdapter();
    if (!built) return this.finish(id, 'saved', null, '配置模型后可以总结');
    const current = findItem(this.d.db, id) as ItemRow;
    if (current.origin === 'file') {
      const consent = readReadingSettings(this.d.db).fileConsent;
      if (consent === 'never') return this.finish(id, 'saved', null, '本地文件只保存，不发给模型（可以在阅读页底下“阅读的设置”里改）');
      if (consent === 'ask' && fresh.attempts !== -1) return this.finish(id, 'waiting_consent');
    }
    if (!usageAllowed(this.d.db, this.d.now(), this.d.timeZone)) return this.finish(id, 'failed', 'LIMIT');

    // 4. 细读：先估计用量、等你确认（确认后 full_estimate 记成负数）
    if (fresh.depth === 'full' && !(fresh.full_estimate !== null && fresh.full_estimate < 0)) {
      this.set(id, { full_estimate: estimateFullTokens(chunks) });
      return this.finish(id, 'waiting_confirm');
    }

    // 5. 总结
    this.set(id, { state: 'summarizing', progress: fresh.depth === 'full' ? '细读中' : '正在总结' });
    // 模型输出不合格（不是 JSON、要点都没有出处）时同一次再请求一次
    let card: Card | null | 'limit' = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !card; attempt++) {
      card = fresh.depth === 'full' ? await this.summarizeFull(id, current, chunks, built, signal) : await this.summarizeQuick(current, chunks, built, signal);
      if (this.stoppedNow(id, signal)) return this.set(id, { state: 'stopped', progress: null });
    }
    if (card === 'limit') return this.finish(id, 'failed', 'LIMIT');
    if (!card) return this.finish(id, 'failed', 'MODEL');
    saveSummary(this.d.db, id, { ...card, model: built.label }, PROMPT_VERSION, this.d.now(), () => this.d.newId());
    purgeExpiredText(this.d.db, this.d.now());
    this.d.onChanged(id);
    this.d.onSettled(id, 'done');
  }

  private async read(item: ItemRow, signal: AbortSignal): Promise<ReadResult> {
    const progress = (text: string): void => {
      setJob(this.d.db, item.id, { progress: text }, this.d.now());
      this.d.onChanged(item.id);
    };
    if (item.origin === 'file' && item.file_path) return readLocalFile(item.file_path, progress, signal);
    if (item.origin === 'link' && item.url) return readLink(item.url, this.d.fetcher, progress, signal);
    if (item.origin === 'text' && item.text) {
      const r = readText(item.text);
      return r.ok ? { ok: true, doc: { ...r.doc, title: item.title } } : r;
    }
    return { ok: false, failure: 'NO_CONTENT' };
  }

  private record(call: ModelCall, label: string, promptText: string): void {
    if (!call.reached) return;
    recordUsage(
      this.d.db,
      {
        source: 'reading',
        model: label,
        promptTokens: call.usage?.prompt ?? estimateTokens(promptText),
        completionTokens: call.usage?.completion ?? estimateTokens(call.text),
        estimated: !call.usage,
      },
      this.d.now(),
      this.d.timeZone,
      () => this.d.newId(),
    );
  }

  private async summarizeQuick(item: ItemRow, chunks: Chunk[], built: { adapter: ModelAdapter; label: string }, signal: AbortSignal): Promise<Card | null> {
    const picked = pickQuickChunks(chunks, item.kind);
    const total = chunks.reduce((n, c) => n + c.text.length, 0);
    const used = picked.reduce((n, c) => n + c.text.length, 0);
    const prompt = buildPrompt({ title: item.title, kind: item.kind, truncated: used < total }, picked);
    const call = await callModel(built.adapter, prompt, signal);
    this.record(call, built.label, prompt.system + prompt.user);
    if (!call.ok) return null;
    const card = validateCard(extractJson(call.text), new Map(picked.map((c) => [c.ord, c])));
    if (!card) return null;
    return { depth: 'quick', oneLine: card.oneLine, points: card.points, keywords: card.keywords, truncatedAt: used < total ? used : null };
  }

  /** 细读：逐段记要点（每段的结果存起来，重启后不重复请求），最后汇总 */
  private async summarizeFull(
    id: string,
    item: ItemRow,
    chunks: Chunk[],
    built: { adapter: ModelAdapter; label: string },
    signal: AbortSignal,
  ): Promise<Card | null | 'limit'> {
    const segments = segmentsForFull(chunks);
    const available = new Map(chunks.map((c) => [c.ord, c]));
    const job = findJob(this.d.db, id);
    const partials: Array<Array<{ text: string; cite: number[] }> | null> = job?.partials_json ? (JSON.parse(job.partials_json) as Array<Array<{ text: string; cite: number[] }> | null>) : [];
    for (let i = 0; i < segments.length; i++) {
      if (partials[i]) continue;
      if (this.stoppedNow(id, signal)) return null;
      if (!usageAllowed(this.d.db, this.d.now(), this.d.timeZone)) return 'limit';
      this.set(id, { progress: `细读第 ${i + 1}/${segments.length} 部分` });
      const prompt = buildSegmentPrompt(item.title, i, segments.length, segments[i] as Chunk[]);
      const call = await callModel(built.adapter, prompt, signal, 900);
      this.record(call, built.label, prompt.system + prompt.user);
      if (!call.ok) return null;
      partials[i] = validateNotes(extractJson(call.text), available);
      this.set(id, { partials_json: JSON.stringify(partials) });
    }
    this.set(id, { progress: '正在汇总' });
    const notes = partials.flatMap((p) => p ?? []);
    if (notes.length === 0) return null;
    const prompt = buildMergePrompt({ title: item.title, kind: item.kind }, notes);
    const call = await callModel(built.adapter, prompt, signal);
    this.record(call, built.label, prompt.system + prompt.user);
    if (!call.ok) return null;
    const card = validateCard(extractJson(call.text), available);
    if (!card) return null;
    return { depth: 'full', oneLine: card.oneLine, points: card.points, keywords: card.keywords, truncatedAt: null };
  }
}

function titleOf(text: string): string {
  const first = text.trim().split('\n')[0]?.trim() ?? '';
  return first.length > 0 && first.length <= 40 ? first : `${text.trim().slice(0, 24)}…`;
}
