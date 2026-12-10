import { describe, expect, it } from 'vitest';

import { parseInline, parseRichText, plainText } from '../../src/shared/rich-text';

describe('回复排版', () => {
  it('加粗、斜体、代码拆成片段，其余是文字', () => {
    expect(parseInline('明天有 **3 条**提醒，`code` 和 *一点*')).toEqual([
      { kind: 'text', text: '明天有 ' },
      { kind: 'strong', text: '3 条' },
      { kind: 'text', text: '提醒，' },
      { kind: 'code', text: 'code' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'em', text: '一点' },
    ]);
  });

  it('链接只留文字和地址，不变成可点的链接', () => {
    expect(parseInline('[论文](https://arxiv.org/abs/1)')).toEqual([{ kind: 'text', text: '论文（https://arxiv.org/abs/1）' }]);
  });

  it('HTML 当作普通文字', () => {
    expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([{ kind: 'text', text: '<img src=x onerror=alert(1)>' }]);
  });

  it('有序、无序列表，中文序号', () => {
    const blocks = parseRichText('提醒：\n1. 改简历\n2、开会\n\n- 甲\n* 乙\n  接着写');
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'list']);
    const ordered = blocks[1];
    expect(ordered?.kind === 'list' && ordered.ordered && ordered.items.length).toBe(2);
    const bullets = blocks[2];
    expect(bullets?.kind === 'list' && bullets.items[1]).toEqual([{ kind: 'text', text: '乙 接着写' }]);
  });

  it('标题、引用、分隔线、代码块；代码块没结束（还在流式输出）也能显示', () => {
    const blocks = parseRichText('### 要点\n> 引用\n---\n```\nconst a = 1;');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'quote', 'rule', 'code']);
    const code = blocks[3];
    expect(code?.kind === 'code' && code.text).toBe('const a = 1;');
  });

  it('段落里的换行保留成多行', () => {
    const [block] = parseRichText('第一行\n第二行');
    expect(block?.kind === 'paragraph' && block.lines.length).toBe(2);
  });

  it('纯文字：去掉标记，给头顶气泡用', () => {
    expect(plainText('### 要点\n明天有 **3 条**提醒：\n1. 改简历\n2. 开会')).toBe('要点 明天有 3 条提醒： 改简历；开会');
    expect(plainText('  普通的  一句话 ')).toBe('普通的 一句话');
  });
});
