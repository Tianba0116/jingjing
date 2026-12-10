// 所有出站网页请求的唯一入口。
// 只允许 http/https；解析域名后拒绝本机、局域网和链路本地地址（重定向后每一跳都检查）；
// 超时、大小上限、重定向次数上限；同一网站的请求有最小间隔，遇到 429 后退避；
// 如实的 User-Agent，不带 Cookie，不登录、不绕过验证。

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ReadFailure } from '../../shared/contracts/reading';

export interface FetchedPage {
  /** 最终地址（跟随重定向后） */
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
}

export type FetchResult = { ok: true; page: FetchedPage } | { ok: false; failure: ReadFailure; detail?: string };

/** 底层请求：生产环境用 Electron net.fetch（跟随系统代理），测试用假实现 */
export type RawFetch = (url: string, init: RequestInit) => Promise<Response>;
export type Resolver = (hostname: string) => Promise<string[]>;

export interface FetcherOptions {
  fetch: RawFetch;
  resolve?: Resolver;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** 同一网站两次请求之间的最小间隔 */
  minIntervalMs?: number;
  userAgent?: string;
}

const DEFAULTS = {
  timeoutMs: 15_000,
  maxBytes: 20 * 1024 * 1024,
  maxRedirects: 5,
  minIntervalMs: 3_000,
  userAgent: 'Jingjing/0.1 (desktop companion; reads pages you share with it)',
};

/** 遇到 429 后这个网站暂停多久 */
const BACKOFF_MS = 60_000;

const defaultResolve: Resolver = async (hostname) => (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

/** 是否是本机、局域网、链路本地或保留地址（不允许访问） */
export function isPrivateAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const x = address.toLowerCase().replace(/^\[|\]$/g, '');
    if (x === '::' || x === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1] as string);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
  }
  return true;
}

/** 只接受 http/https 的完整地址 */
export function parseWebUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export class Fetcher {
  private readonly lastRequest = new Map<string, number>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly o: Required<Omit<FetcherOptions, 'resolve' | 'now' | 'sleep'>> & {
    resolve: Resolver;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
  };

  constructor(options: FetcherOptions) {
    this.o = {
      ...DEFAULTS,
      ...options,
      resolve: options.resolve ?? defaultResolve,
      now: options.now ?? Date.now,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    } as typeof this.o;
  }

  async get(raw: string, signal?: AbortSignal, accept = 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5'): Promise<FetchResult> {
    const first = parseWebUrl(raw);
    if (!first) return { ok: false, failure: 'UNSUPPORTED_TYPE', detail: 'only http/https' };
    let url: URL = first;
    for (let hop = 0; hop <= this.o.maxRedirects; hop++) {
      const check = await this.checkHost(url.hostname);
      if (check) return { ok: false, failure: check };
      const wait = this.waitFor(url.hostname);
      if (wait === null) return { ok: false, failure: 'HTTP_STATUS', detail: '429 backoff' };
      if (wait > 0) await this.o.sleep(wait);
      this.lastRequest.set(url.hostname, this.o.now());

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.o.timeoutMs);
      const onAbort = (): void => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let response: Response;
      try {
        response = await this.o.fetch(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          credentials: 'omit',
          headers: { 'User-Agent': this.o.userAgent, Accept: accept, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        });
      } catch {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) return { ok: false, failure: 'NETWORK', detail: 'aborted' };
        return { ok: false, failure: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK' };
      }

      if (response.status >= 300 && response.status < 400) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const location = response.headers.get('location');
        const next: URL | null = location ? parseWebUrl(new URL(location, url).toString()) : null;
        if (!next) return { ok: false, failure: 'HTTP_STATUS', detail: `redirect ${response.status}` };
        url = next;
        continue;
      }
      if (response.status === 429) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.blockedUntil.set(url.hostname, this.o.now() + BACKOFF_MS);
        return { ok: false, failure: 'HTTP_STATUS', detail: '429' };
      }
      if (response.status === 401 || response.status === 403) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        return { ok: false, failure: 'LOGIN_REQUIRED', detail: String(response.status) };
      }
      if (response.status === 404 || response.status === 410) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        return { ok: false, failure: 'DELETED', detail: String(response.status) };
      }
      if (response.status >= 400) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        return { ok: false, failure: 'HTTP_STATUS', detail: String(response.status) };
      }
      try {
        const body = await this.readLimited(response);
        if (!body) return { ok: false, failure: 'TOO_LARGE' };
        return { ok: true, page: { url: url.toString(), status: response.status, contentType: response.headers.get('content-type') ?? '', body } };
      } catch {
        return { ok: false, failure: controller.signal.aborted ? 'TIMEOUT' : 'NETWORK' };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return { ok: false, failure: 'HTTP_STATUS', detail: 'too many redirects' };
  }

  /** 域名解析到的任何一个地址是私有地址都拒绝（防 DNS 指向内网） */
  private async checkHost(hostname: string): Promise<ReadFailure | null> {
    const host = hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return 'BLOCKED_ADDRESS';
    if (isIP(host)) return isPrivateAddress(host) ? 'BLOCKED_ADDRESS' : null;
    let addresses: string[];
    try {
      addresses = await this.o.resolve(host);
    } catch {
      return 'NETWORK';
    }
    if (addresses.length === 0) return 'NETWORK';
    return addresses.some(isPrivateAddress) ? 'BLOCKED_ADDRESS' : null;
  }

  /** 距离下一次可以请求还要等多久；正在退避时返回 null */
  private waitFor(hostname: string): number | null {
    const now = this.o.now();
    const blocked = this.blockedUntil.get(hostname);
    if (blocked && blocked > now) return null;
    const last = this.lastRequest.get(hostname);
    return last === undefined ? 0 : Math.max(0, last + this.o.minIntervalMs - now);
  }

  private async readLimited(response: Response): Promise<Uint8Array | null> {
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > this.o.maxBytes) return null;
    if (!response.body) return new Uint8Array(await response.arrayBuffer());
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.o.maxBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  }
}

/** 按 Content-Type 或 HTML 里的 meta 判断编码，转成文字（处理 GBK 等） */
export function decodeBody(body: Uint8Array, contentType: string): string {
  const fromHeader = /charset=([\w-]+)/i.exec(contentType)?.[1];
  let charset = fromHeader?.toLowerCase();
  if (!charset) {
    const head = new TextDecoder('latin1').decode(body.subarray(0, 4096));
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1]?.toLowerCase();
  }
  if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030';
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}
