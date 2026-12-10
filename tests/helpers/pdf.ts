// 测试用：生成只有文字的最小 PDF（每页若干行，可以指定字号），不依赖外部文件。

export interface PdfLine {
  text: string;
  size?: number;
}

/** 只支持 ASCII 文字（Helvetica）；每页从上往下排 */
export function makePdf(pages: PdfLine[][]): Uint8Array {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = objects.length + 1 + pages.length * 2;
  const pageIds: number[] = [];
  for (const lines of pages) {
    let y = 760;
    const ops = lines
      .map((l) => {
        const size = l.size ?? 10;
        y -= size + 6;
        const text = l.text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        return `BT /F1 ${size} Tf 50 ${y} Td (${text}) Tj ET`;
      })
      .join('\n');
    const content = add(`<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`);
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  const pagesObj = add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  if (pagesObj !== pagesId) throw new Error('page tree id mismatch');
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** 一篇最小的“论文”：标题、作者、摘要、几个章节、参考文献 */
export function samplePaper(): Uint8Array {
  const body = (s: string, n: number): PdfLine[] => Array.from({ length: n }, (_, i) => ({ text: `${s} sentence ${i + 1} explains the idea in enough words to count as body text.` }));
  return makePdf([
    [
      { text: 'Learning Tiny Pets To Read', size: 18 },
      { text: 'Alice Zhang', size: 11 },
      { text: 'Bob Li', size: 11 },
      { text: 'Abstract', size: 12 },
      { text: 'We study how a desktop pet can read papers. Our method splits text into cited chunks.' },
      { text: 'Experiments show the summaries stay faithful to the source and cite real pages.' },
      { text: '1 Introduction', size: 12 },
      ...body('Introduction', 6),
    ],
    [{ text: '2 Method', size: 12 }, ...body('Method', 10), { text: '3 Results', size: 12 }, ...body('Results', 8)],
    [{ text: '4 Conclusion', size: 12 }, ...body('Conclusion', 5), { text: 'References', size: 12 }, { text: '[1] Someone. A paper. 2020.' }],
  ]);
}
