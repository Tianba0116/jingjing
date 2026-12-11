// 桌面上的“今天的论文”卡片：最近一次公告里和关注有关的新论文，还没处理的最相关几篇放在上面。
// 处理过（收藏、交给她读、看过、不看了）的从卡片上拿下，后面的顶上来；全处理完就只剩一句“今天的都看过啦”。

import { z } from 'zod';
import { CARD_PICKS, handled, type PaperCardDto, type PaperEntryDto } from '../../shared/contracts/papers';
import { defineQuery } from '../application/queries';
import { toZoned } from '../application/time-resolver';
import { arxivAnnounceDate, isAnnounceDay } from '../reading/arxiv';
import type { Database } from '../storage/database';
import { paperCheckStatus } from './paper-check';
import { pickTop, rankDay, readDigest, watchOrder } from './paper-digest';
import { listWatches, matchedEntriesForDay, readPaperSettings, withStates } from './papers';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 卡片上的这一天：最近一次已经有条目的公告日（今天的还没查到时先显示上一次的） */
function cardDate(db: Database, now: number): string | null {
  return (
    db.get<{ d: string | null }>(
      `SELECT MAX(announce_date) AS d FROM paper_entries WHERE announce_date <= ? AND deleted_at IS NULL`,
      arxivAnnounceDate(now),
    )?.d ?? null
  );
}

export function paperCard(db: Database, now: number, timeZone: string): PaperCardDto {
  const settings = readPaperSettings(db);
  const watches = listWatches(db).filter((w) => w.enabled);
  const local = toZoned(now, timeZone);
  const base = {
    enabled: settings.enabled && watches.length > 0,
    hasWatches: watches.length > 0,
    status: paperCheckStatus(db, now),
    weekend: !isAnnounceDay(`${local.year}-${pad(local.month)}-${pad(local.day)}`),
  };
  const date = cardDate(db, now);
  const empty: PaperCardDto = {
    ...base,
    announceDate: date,
    matched: 0,
    items: [],
    remaining: 0,
    done: { saved: 0, reading: 0, seen: 0, dismissed: 0 },
    inboxItemId: null,
    unread: false,
  };
  if (!date) return empty;

  const ranked = rankDay(db, date);
  const entries = new Map(matchedEntriesForDay(db, date, watches, false).map((e) => [e.arxivId, e]));
  const papers = withStates(
    db,
    ranked.flatMap((r): PaperEntryDto[] => {
      const e = entries.get(r.arxivId);
      return e ? [{ ...e, why: r.why }] : [];
    }),
  );
  const watchIds = new Map(ranked.map((r) => [r.arxivId, r.watchIds]));
  const open = papers.filter((p) => !handled(p)).map((p) => ({ ...p, watchIds: watchIds.get(p.arxivId) ?? new Set<string>() }));
  const items = pickTop(open, watchOrder(db), CARD_PICKS).map(({ watchIds: _w, ...p }) => p);

  const done = { saved: 0, reading: 0, seen: 0, dismissed: 0 };
  for (const p of papers) {
    // 每篇只算一次，按“做得最多的”那一种
    if (p.saved) done.saved++;
    else if (p.readingId) done.reading++;
    else if (p.mark === 'dismissed') done.dismissed++;
    else if (p.mark === 'seen') done.seen++;
  }

  const digest = readDigest(db, date);
  const inbox = digest?.inboxItemId
    ? db.get<{ status: string }>('SELECT status FROM inbox_items WHERE id = ?', digest.inboxItemId)
    : undefined;
  return {
    ...empty,
    matched: papers.length,
    items,
    remaining: open.length - items.length,
    done,
    inboxItemId: digest?.inboxItemId ?? null,
    unread: inbox?.status === 'unread',
  };
}

export const paperCardQueries = [
  defineQuery({
    name: 'paper.card',
    input: z.object({}),
    run: ({ db, now, timeZone }) => paperCard(db, now, timeZone),
  }),
] as const;
