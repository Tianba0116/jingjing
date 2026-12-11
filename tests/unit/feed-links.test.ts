// 小窝里打开论文和收藏的链接：地址只从本机记录给出。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedController, type FeedUi } from '../../src/main/desktop/feed-controller';
import { upsertEntry } from '../../src/main/domains/papers';
import type { ReadingQueue } from '../../src/main/reading/queue';
import { createTestCore, T0, type TestCore } from '../helpers/core';

describe('小窝里打开链接', () => {
  let core: TestCore;
  let opened: string[];
  let feed: FeedController;
  beforeEach(() => {
    core = createTestCore();
    opened = [];
    const ui = { openExternal: vi.fn(async (url: string) => void opened.push(url)) } as unknown as FeedUi;
    feed = new FeedController(core.db, {} as ReadingQueue, ui, () => core.clock.now(), () => 'x');
    upsertEntry(
      core.db,
      {
        arxivId: '2611.00001',
        announceDate: '2026-11-24',
        announceType: 'new',
        category: 'cs.CL',
        title: 'Retrieval paper',
        authors: [],
        primaryCategory: 'cs.CL',
        abstract: null,
        url: 'https://arxiv.org/abs/2611.00001',
        publishedAt: null,
      },
      T0,
    );
  });
  afterEach(() => core.dispose());

  it('论文：摘要页和 PDF；本机没有的不打开', async () => {
    expect(await feed.handle({ action: 'openPaper', arxivId: '2611.00001', pdf: true })).toMatchObject({ ok: true });
    expect(await feed.handle({ action: 'openPaper', arxivId: '2612.99999', pdf: false })).toMatchObject({ ok: false });
    expect(opened).toEqual(['https://arxiv.org/pdf/2611.00001']);
  });

  it('收藏：用收藏里存的链接；删掉的不打开', async () => {
    core.ok('paper.save', { arxivId: '2611.00001' });
    const fav = core.queries.run<Array<{ id: string }>>('favorites.list', {})[0]!;
    expect(await feed.handle({ action: 'openFavorite', id: fav.id })).toMatchObject({ ok: true });
    expect(opened).toEqual(['https://arxiv.org/abs/2611.00001']);
    core.ok('favorite.delete', { id: fav.id });
    expect(await feed.handle({ action: 'openFavorite', id: fav.id })).toMatchObject({ ok: false, message: '这条收藏不在了' });
  });
});
