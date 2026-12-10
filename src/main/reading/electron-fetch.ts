// 抓网页用的底层请求（Electron，走 Chromium 网络栈、跟随系统代理）。
// Electron 的 net.fetch 在 redirect: 'manual' 时遇到重定向会直接报错（“Redirect was cancelled”），
// 拿不到 Location；而自动跟随又会跳过对每一跳地址的检查（可能被重定向到本机或局域网）。
// 所以这里用 net.request：收到重定向时不跟随，把它变成一个 3xx 响应交还给 Fetcher，由 Fetcher 检查下一跳。

import { net } from 'electron';
import type { RawFetch } from './fetcher';

export const electronRawFetch: RawFetch = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const request = net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    const headers = new Headers(init.headers);
    headers.forEach((value, key) => request.setHeader(key, value));
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const onAbort = (): void => {
      request.abort();
      fail(new Error('aborted'));
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });

    request.on('redirect', (statusCode, _method, redirectUrl) => {
      if (settled) return;
      settled = true;
      request.abort();
      init.signal?.removeEventListener('abort', onAbort);
      resolve(new Response(null, { status: statusCode, headers: { location: redirectUrl } }));
    });
    request.on('response', (response) => {
      if (settled) return;
      settled = true;
      const out = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) value.forEach((v) => out.append(key, v));
        else if (value !== undefined) out.set(key, String(value));
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          response.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => {
            init.signal?.removeEventListener('abort', onAbort);
            controller.close();
          });
          response.on('error', (error: Error) => controller.error(error));
        },
        cancel() {
          request.abort();
        },
      });
      // 204、304 之类不能带 body
      const nullBody = response.statusCode === 204 || response.statusCode === 304;
      resolve(new Response(nullBody ? null : body, { status: response.statusCode, headers: out }));
    });
    request.on('error', (error) => fail(error));
    request.end();
  });
