// 把回复里的 Markdown 结构渲染成普通元素；内容一律当文字，不插入 HTML。

import type { ReactNode } from 'react';
import { parseRichText, type Inline } from '../../shared/rich-text';

function renderInline(parts: Inline[]): ReactNode[] {
  return parts.map((part, i) => {
    if (part.kind === 'strong') return <strong key={i}>{part.text}</strong>;
    if (part.kind === 'em') return <em key={i}>{part.text}</em>;
    if (part.kind === 'code') return <code key={i}>{part.text}</code>;
    return part.text;
  });
}

function renderLines(lines: Inline[][]): ReactNode[] {
  return lines.flatMap((line, i) => (i === 0 ? renderInline(line) : [<br key={`br-${i}`} />, ...renderInline(line)]));
}

export function RichText({ text }: { text: string }) {
  const blocks = parseRichText(text);
  return (
    <div className="rich">
      {blocks.map((block, i) => {
        switch (block.kind) {
          case 'heading':
            return (
              <p key={i} className="rich-heading">
                {renderInline(block.content)}
              </p>
            );
          case 'list': {
            const items = block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>);
            return block.ordered ? (
              <ol key={i} start={block.start}>
                {items}
              </ol>
            ) : (
              <ul key={i}>{items}</ul>
            );
          }
          case 'quote':
            return <blockquote key={i}>{renderLines(block.lines)}</blockquote>;
          case 'code':
            return <pre key={i}>{block.text}</pre>;
          case 'rule':
            return <hr key={i} />;
          default:
            return <p key={i}>{renderLines(block.lines)}</p>;
        }
      })}
    </div>
  );
}
