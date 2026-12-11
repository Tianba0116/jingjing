// 喂给宠物的组合：接住的东西交给阅读队列，宠物做出反应、头顶说一句，
// 读完或读不了时提醒你（安静、专注、全屏时只进信箱）。小窝、对话、快速记录、右键菜单都走这里。

import { basename } from 'node:path';
import { existsSync } from 'node:fs';
import type { ReadingResponse, ReadingRequest } from '../../shared/contracts/nest-ipc';
import type { FeedPayload } from '../../shared/contracts/pet-ipc';
import type { ReadingState } from '../../shared/contracts/reading';
import type { Database } from '../storage/database';
import { findItem, findJob, pushReadingInbox, readingItemDto } from '../domains/reading';
import { getFavorite, paperUrl } from '../domains/papers';
import type { FeedOutcome, ReadingQueue } from '../reading/queue';
import { parseWebUrl } from '../reading/fetcher';

export interface FeedUi {
  /** 宠物吞下或摇头 */
  fed(result: 'accepted' | 'refused'): void;
  /** 宠物在读的样子 */
  reading(busy: boolean): void;
  /** 头顶说一句；返回 false 表示现在不方便说（安静、专注、全屏等） */
  say(text: string, onClick: (() => void) | null): boolean;
  /** 打开阅读页并展开某一份 */
  openItem(id: string): void;
  /** 问问这篇 */
  ask(id: string): void;
  /** 短文字先问怎么处理：打开快速记录并填好 */
  askAboutText(text: string): void;
  /** 选文件（系统对话框） */
  pickFiles(): Promise<string[]>;
  readClipboard(): Promise<{ text: string; paths: string[] }>;
  openPath(path: string): Promise<string>;
  showInFolder(path: string): void;
  openExternal(url: string): Promise<void>;
  /** 阅读数据变了 */
  changed(): void;
}

/** 截短标题，用在头顶气泡里 */
function short(title: string, n = 16): string {
  const chars = [...title];
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : title;
}

export class FeedController {
  constructor(
    private readonly db: Database,
    private readonly queue: ReadingQueue,
    private readonly ui: FeedUi,
    private readonly now: () => number,
    private readonly newId: () => string,
  ) {}

  /** 拖到宠物身上松手 */
  async onDrop(payload: FeedPayload): Promise<void> {
    const outcome = await this.queue.feed(payload);
    this.react(outcome);
  }

  /** 右键菜单、托盘：喂一份文件 */
  async feedFilePicker(): Promise<void> {
    const paths = await this.ui.pickFiles();
    if (paths.length === 0) return;
    this.react(await this.queue.feed({ paths, uris: [], text: null }));
  }

  /** 右键菜单、托盘：把剪贴板里的内容喂给它（只在点击时读一次） */
  async feedClipboard(): Promise<void> {
    const clip = await this.ui.readClipboard();
    if (!clip.text.trim() && clip.paths.length === 0) {
      this.ui.fed('refused');
      this.ui.say('剪贴板是空的，先复制一段文字、链接或文件', null);
      return;
    }
    const url = parseWebUrl(clip.text.trim());
    this.react(await this.queue.feed({ paths: clip.paths, uris: url ? [clip.text.trim()] : [], text: url ? null : clip.text }));
  }

  /** 快速记录、对话里交给宠物的链接或文字 */
  async feedText(text: string, intent: 'read' | 'save'): Promise<FeedOutcome> {
    const url = parseWebUrl(text.trim());
    // 从快速记录来的文字：用户已经点了“读一下”，不再反问
    const outcome = await this.queue.feed({ paths: [], uris: url ? [text.trim()] : [], text: url ? null : text }, intent, false);
    this.react(outcome);
    return outcome;
  }

  /** 宠物的反应：吞下 + 说一句；什么都没吃到就摇头说原因 */
  private react(outcome: FeedOutcome): void {
    const { accepted, refused, shortText } = outcome;
    if (shortText) {
      this.ui.fed('accepted');
      this.ui.say('这一小段，要记下来还是聊聊？', null);
      this.ui.askAboutText(shortText);
      return;
    }
    if (accepted.length === 0) {
      this.ui.fed('refused');
      const reason = refused[0]?.reason ?? '这个我吃不了';
      this.ui.say(refused.length > 1 ? `这些我都吃不了：${reason}` : `${short(refused[0]?.name ?? '这个', 12)}：${reason}`, null);
      return;
    }
    this.ui.fed('accepted');
    const first = accepted[0] as FeedOutcome['accepted'][number];
    let line: string;
    if (accepted.length === 1 && first.existed) {
      line = first.previousState === 'done' ? `《${short(first.title)}》我读过了，点我看看` : `《${short(first.title)}》已经在我这儿了`;
    } else if (accepted.length === 1) {
      line = first.linkHost ? `收到这个链接（${first.linkHost}），我读一下～` : `收到《${short(first.title)}》，我读一下～`;
    } else {
      line = `吃了 ${accepted.length} 份，一份一份读～`;
    }
    if (refused.length > 0) line += `（有 ${refused.length} 份吃不了）`;
    this.ui.say(line, () => this.ui.openItem(first.id));
  }

  /** 阅读队列：一份读完、读不了、需要你回应 */
  onSettled(itemId: string, state: ReadingState): void {
    const item = findItem(this.db, itemId);
    if (!item) return;
    pushReadingInbox(this.db, itemId, this.now(), this.newId);
    this.ui.changed();
    const title = short(item.title);
    const open = (): void => this.ui.openItem(itemId);
    switch (state) {
      case 'done':
        this.ui.say(`读完了《${title}》，点我看要点`, open);
        break;
      case 'failed': {
        const failure = findJob(this.db, itemId)?.failure;
        this.ui.say(`《${title}》没读成${failure === 'LIMIT' ? '：今天的用量到上限了' : '，点我看原因'}`, open);
        break;
      }
      case 'waiting_consent':
        this.ui.say(`《${title}》是本地文件，发给模型前想先问问你`, open);
        break;
      case 'waiting_confirm':
        this.ui.say(`细读《${title}》要多花点用量，点我确认`, open);
        break;
      case 'saved':
        this.ui.say(`存下《${title}》了`, open);
        break;
      default:
        break;
    }
  }

  /** 小窝阅读页的请求 */
  async handle(request: ReadingRequest): Promise<ReadingResponse> {
    switch (request.action) {
      case 'add': {
        const text = (request.url ?? request.text ?? '').trim();
        if (!text) return { ok: false, message: '先粘贴一个链接或一段文字' };
        const url = parseWebUrl(text);
        // 小窝里粘贴的文字：用户已经点了“读”或“稍后读”，不再反问
        return this.describe(await this.queue.feed({ paths: [], uris: url ? [text] : [], text: url ? null : text }, request.intent, false));
      }
      case 'pickFiles': {
        const paths = await this.ui.pickFiles();
        if (paths.length === 0) return { ok: false, message: '' };
        return this.describe(await this.queue.feed({ paths, uris: [], text: null }));
      }
      case 'feedPaths':
        return this.describe(await this.queue.feed({ paths: request.paths, uris: [], text: null }));
      case 'openFile': {
        const item = findItem(this.db, request.id);
        if (!item?.file_path || !existsSync(item.file_path)) return { ok: false, message: '找不到原文件了，可能被移动或删除' };
        const error = await this.ui.openPath(item.file_path);
        return error ? { ok: false, message: '打不开这个文件' } : { ok: true, message: '' };
      }
      case 'showFile': {
        const item = findItem(this.db, request.id);
        if (!item?.file_path || !existsSync(item.file_path)) return { ok: false, message: '找不到原文件了，可能被移动或删除' };
        this.ui.showInFolder(item.file_path);
        return { ok: true, message: '' };
      }
      case 'openUrl': {
        const item = findItem(this.db, request.id);
        const url = item?.url ? parseWebUrl(item.url) : null;
        if (!url) return { ok: false, message: '这份没有链接' };
        await this.ui.openExternal(url.toString());
        return { ok: true, message: '' };
      }
      case 'openPaper': {
        // 地址只从本机记录给出
        const url = paperUrl(this.db, request.arxivId, request.pdf);
        if (!url) return { ok: false, message: '找不到这篇论文的记录' };
        await this.ui.openExternal(url);
        return { ok: true, message: '' };
      }
      case 'openFavorite': {
        // 地址只从本机的收藏记录给出；论文没存链接时按编号给
        const fav = getFavorite(this.db, request.id);
        if (!fav || fav.deleted_at != null) return { ok: false, message: '这条收藏不在了' };
        const raw = fav.url ?? (fav.kind === 'paper' ? paperUrl(this.db, fav.ref_key, false) : null);
        const url = raw ? parseWebUrl(raw) : null;
        if (!url) return { ok: false, message: '这条收藏没有链接' };
        await this.ui.openExternal(url.toString());
        return { ok: true, message: '' };
      }
      case 'ask': {
        if (!readingItemDto(this.db, request.id)) return { ok: false, message: '这份资料不在了' };
        this.ui.ask(request.id);
        return { ok: true, message: '' };
      }
    }
  }

  private describe(outcome: FeedOutcome): ReadingResponse {
    const ids = outcome.accepted.map((a) => a.id);
    if (outcome.accepted.length === 0) {
      const r = outcome.refused[0];
      return { ok: false, message: r ? `${basename(r.name)}：${r.reason}` : '没有收到能读的东西', ids };
    }
    const existed = outcome.accepted.filter((a) => a.existed).length;
    const parts = [`收到 ${outcome.accepted.length} 份`];
    if (existed > 0) parts.push(`其中 ${existed} 份之前就有了`);
    if (outcome.refused.length > 0) parts.push(`${outcome.refused.length} 份读不了（${outcome.refused[0]?.reason}）`);
    return { ok: true, message: parts.join('，'), ids };
  }
}
