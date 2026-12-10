// 拖到宠物身上的东西：拖过来时判断吃不吃得下，松手时取出文件、链接和文字。
// 文件内容不在渲染层读取：只把 File 交给 preload 换成路径，由主进程读取并检查。

/** 第一批能读的文件类型；系统给不出类型（例如 .md）时先收下，由主进程按扩展名判断 */
const SUPPORTED_MIME = new Set(['application/pdf', 'text/plain', 'text/markdown', 'text/x-markdown', 'text/html', '']);

export type DropVerdict = 'ok' | 'refuse' | 'none';

/** 拖过来时（dragover）只能看到每一项的种类和 MIME 类型：有一项能吃就张嘴，全都吃不了就提前摇头 */
export function judgeDrag(items: ArrayLike<{ kind: string; type: string }>): DropVerdict {
  if (items.length === 0) return 'none';
  let anyOk = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as { kind: string; type: string };
    if (item.kind === 'string') anyOk = true;
    else if (item.kind === 'file' && SUPPORTED_MIME.has(item.type)) anyOk = true;
  }
  return anyOk ? 'ok' : 'refuse';
}

/** 从 text/uri-list 里取出链接（# 开头的是注释） */
export function parseUriList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/** 松手时取出内容；浏览器拖链接时 text/plain 往往就是同一个链接，不重复收 */
/** 只用到 DataTransfer 的这两个部分（测试在没有 DOM 类型的环境里也能检查） */
interface DropData<F> {
  files?: ArrayLike<F> | null;
  getData(type: string): string;
}

export function readDrop<F>(dt: DropData<F>): { files: F[]; uris: string[]; text: string | null } {
  const files: F[] = Array.from(dt.files ?? []);
  const uris = parseUriList(dt.getData('text/uri-list') || '').filter((u) => /^https?:\/\//i.test(u));
  let text: string | null = dt.getData('text/plain') || null;
  if (text && uris.includes(text.trim())) text = null;
  if (text && files.length > 0 && !text.trim()) text = null;
  return { files, uris, text };
}
