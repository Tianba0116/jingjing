// 今天的论文：最近一次公告里和你的关注有关的新论文，还没处理的最相关几篇。
// 每篇可以收藏、交给她读、不看了；点标题在浏览器里打开摘要页，同时记为看过。处理过的从卡片上拿下，后面的顶上来。

import { useEffect, useRef } from 'react';
import { PAPER_FAILURE_TEXT, type PaperCardDto, type PaperEntryDto } from '../../shared/contracts/papers';
import { papersTag } from '../../shared/desk-tags';
import { formatClock } from '../../shared/format-time';
import { useCardQuery, useRun } from './data';
import { TagButton, type TagProps } from './Tag';

const TOPICS = ['papers', 'reading', 'inbox'] as const;

export function PapersTag(props: TagProps) {
  const card = useCardQuery<PaperCardDto>('paper.card', TOPICS);
  return <TagButton {...props} tag={card ? papersTag(card) : null} />;
}

function dayText(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${m}月${d}日`;
}

/** 卡片顶上的一行：这是哪天的、有多少篇；今天的还没查到时说清楚在等什么 */
function headLine(card: PaperCardDto): string {
  const status = card.status;
  if (status?.state === 'checking') return '正在查 arXiv…';
  // 这一次的还没查到：说清楚是还没更新还是出了错（详细原因在论文页）
  const behind = status !== null && (card.announceDate === null || card.announceDate < status.announceDate);
  const problem = status?.problem ? PAPER_FAILURE_TEXT[status.problem.kind].title : null;
  // 下面放的还是上一次的：先说是哪天的
  const shown = card.announceDate ? `这是${dayText(card.announceDate)}的；` : '';
  if (behind && status.state === 'waiting') {
    const what = problem ?? 'arXiv 还没更新';
    return `${shown}${status.nextAt && card.enabled ? `${what}，${formatClock(status.nextAt)} 再看` : what}`;
  }
  if (behind && status.state === 'gave_up') return `${shown}${problem ?? '这一次没查到'}`;
  if (behind && problem) return `${shown}${problem}`;
  if (!card.announceDate) return '还没有查到论文';
  const day = dayText(card.announceDate);
  return card.weekend ? `周末没有公告，这是${day}的` : `${day}的公告，${card.matched} 篇和你的关注有关`;
}

function doneLine(done: PaperCardDto['done']): string | null {
  const parts = [
    done.saved > 0 && `收藏了 ${done.saved} 篇`,
    done.reading > 0 && `交给她 ${done.reading} 篇`,
    done.seen > 0 && `看过 ${done.seen} 篇`,
    done.dismissed > 0 && `不看 ${done.dismissed} 篇`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('，') : null;
}

/** engaged：你展开或碰过这张卡片了，信箱里那一条记为已读 */
export function PapersCard({ engaged }: { engaged: boolean }) {
  const card = useCardQuery<PaperCardDto>('paper.card', TOPICS);
  const { busy, run } = useRun();
  const marked = useRef<string | null>(null);

  useEffect(() => {
    if (!engaged || !card?.unread || !card.inboxItemId || marked.current === card.inboxItemId) return;
    marked.current = card.inboxItemId;
    void run('inbox.markRead', { ids: [card.inboxItemId] });
  }, [engaged, card?.unread, card?.inboxItemId, run]);

  if (!card) return <p className="muted card-loading">正在看今天的论文…</p>;

  const openPage = (
    <button type="button" className="more" onClick={() => window.card.openNest({ page: 'papers' })}>
      {card.remaining > 0 ? `还有 ${card.remaining} 篇，打开论文页` : '打开论文页'}
    </button>
  );

  if (!card.hasWatches) {
    return (
      <div className="card-empty">
        <p>还没有关注的领域。</p>
        <p className="muted">在论文页加一个关注，arXiv 每个工作日更新后，最相关的几篇会放在这里。</p>
        {openPage}
      </div>
    );
  }

  const done = doneLine(card.done);
  return (
    <>
      <p className="plan-date papers-head">{headLine(card)}</p>
      {!card.enabled && <p className="muted papers-off">每天自动检查没开，在论文页可以打开。</p>}
      {card.items.length > 0 ? (
        <ol className="papers" aria-label="最相关的新论文">
          {card.items.map((p) => (
            <PaperRow key={p.arxivId} paper={p} busy={busy} run={run} />
          ))}
        </ol>
      ) : (
        card.matched > 0 && (
          <div className="card-empty">
            <p>今天的都看过啦。</p>
          </div>
        )
      )}
      {done && <p className="papers-done">{done}</p>}
      {openPage}
    </>
  );
}

function PaperRow({ paper, busy, run }: { paper: PaperEntryDto; busy: boolean; run: ReturnType<typeof useRun>['run'] }) {
  const id = paper.arxivId;
  const open = (): void => {
    window.card.openPaper(id, false);
    void run('paper.mark', { arxivId: id, mark: 'seen' });
  };
  return (
    <li className="paper">
      <button type="button" className="paper-open" title={`在浏览器里打开 arXiv 上的这篇（${id}）`} onClick={open}>
        <span className="paper-title">{paper.title}</span>
      </button>
      {paper.why && <p className="paper-why">{paper.why}</p>}
      <div className="paper-acts">
        <button type="button" disabled={busy} onClick={() => void run('paper.save', { arxivId: id })}>
          收藏
        </button>
        <button type="button" disabled={busy} className="is-main" onClick={() => void run('paper.read', { arxivId: id })}>
          让她读
        </button>
        <button type="button" disabled={busy} className="is-quiet" onClick={() => void run('paper.mark', { arxivId: id, mark: 'dismissed' })}>
          不看了
        </button>
      </div>
    </li>
  );
}
