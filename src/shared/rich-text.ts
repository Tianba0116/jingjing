// 模型回复里常带 Markdown（**加粗**、列表、标题、代码）。原样显示是一堆星号和井号，
// 这里把常见的几种拆成结构，由界面渲染成普通元素。
// 只认结构，不认 HTML：所有内容都当文字渲染。模型给的链接不能点，只显示文字和地址。
// 纯函数，不碰 DOM：对话窗口用它渲染，主进程用它给头顶气泡去掉标记。

export type Inline = { kind: 'text' | 'strong' | 'em' | 'code'; text: string };

export type Block =
  | { kind: 'paragraph'; lines: Inline[][] }
  | { kind: 'heading'; content: Inline[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Inline[][] }
  | { kind: 'quote'; lines: Inline[][] }
  | { kind: 'code'; text: string }
  | { kind: 'rule' };

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\*([^*\s](?:[^*\n]*?[^*\s])?)\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;

export function parseInline(source: string): Inline[] {
  const out: Inline[] = [];
  const push = (kind: Inline['kind'], text: string): void => {
    if (!text) return;
    const last = out[out.length - 1];
    if (kind === 'text' && last?.kind === 'text') last.text += text;
    else out.push({ kind, text });
  };
  let at = 0;
  for (const match of source.matchAll(INLINE)) {
    const index = match.index ?? 0;
    push('text', source.slice(at, index));
    const [, code, strong, strong2, em, linkText, linkUrl] = match;
    if (code !== undefined) push('code', code);
    else if (strong !== undefined || strong2 !== undefined) push('strong', (strong ?? strong2) as string);
    else if (em !== undefined) push('em', em);
    else if (linkText !== undefined) push('text', linkText === linkUrl ? linkText : `${linkText}（${linkUrl}）`);
    at = index + match[0].length;
  }
  push('text', source.slice(at));
  return out;
}

const FENCE = /^\s*```/;
const BULLET = /^\s*[-*+•·]\s+(.*)$/;
const ORDERED = /^\s*(\d{1,3})[.、)）]\s*(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

export function parseRichText(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (FENCE.test(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] as string)) body.push(lines[i++] as string);
      i += 1; // 结束的 ```；还在流式输出、没有结束时就到末尾为止
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', content: parseInline(heading[1] as string) });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: Inline[][] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) quoted.push(parseInline((QUOTE.exec(lines[i++] as string) as RegExpExecArray)[1] as string));
      blocks.push({ kind: 'quote', lines: quoted });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = !!ordered;
      const pattern = isOrdered ? ORDERED : BULLET;
      const items: string[] = [];
      const start = ordered ? Number(ordered[1]) : 1;
      while (i < lines.length) {
        const current = lines[i] as string;
        const item = pattern.exec(current);
        if (item) {
          items.push((isOrdered ? item[2] : item[1]) as string);
        } else if (current.trim() && /^\s{2,}/.test(current) && items.length > 0) {
          // 缩进的续行接在上一项后面
          items[items.length - 1] += ` ${current.trim()}`;
        } else {
          break;
        }
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: isOrdered, start, items: items.map(parseInline) });
      continue;
    }
    const paragraph: Inline[][] = [];
    while (i < lines.length) {
      const current = lines[i] as string;
      if (!current.trim() || FENCE.test(current) || HEADING.test(current) || BULLET.test(current) || ORDERED.test(current) || QUOTE.test(current) || RULE.test(current)) break;
      paragraph.push(parseInline(current));
      i += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph });
  }
  return blocks;
}

function inlineText(inline: Inline[]): string {
  return inline.map((part) => part.text).join('');
}

/** 去掉标记的纯文字：头顶气泡等只能放一行字的地方用 */
export function plainText(source: string): string {
  const parts: string[] = [];
  for (const block of parseRichText(source)) {
    if (block.kind === 'paragraph' || block.kind === 'quote') parts.push(block.lines.map(inlineText).join(' '));
    else if (block.kind === 'heading') parts.push(inlineText(block.content));
    else if (block.kind === 'list') parts.push(block.items.map((item) => inlineText(item)).join('；'));
    else if (block.kind === 'code') parts.push(block.text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
