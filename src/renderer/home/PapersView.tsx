// 论文页：一页里看论文、管关注、改设置。
// 顶上是这一次公告查得怎么样和“立即查一次”；左边是关注（点一个只看它命中的）和论文的设置；
// 右边按状态筛、搜、前后翻公告日。顺序和桌面卡片一样（最相关的在前），处理方式也一样。

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { CheckResult, PaperCheckStatus, PaperDayDto, PaperEntryDto, PaperProblem, PaperSettings, WatchDto } from '../../shared/contracts/papers';
import { categoryName, DELIVER_HOURS, handled, PAPER_FAILURE_TEXT } from '../../shared/contracts/papers';
import { formatClock } from '../../shared/format-time';
import { formatTime, useQuery } from './api';
import { Icon } from './icons';
import { useNestNav } from './nav';
import { useAction } from './useAction';
import { useToast } from './toast';

/** 论文页最多看最近几次公告 */
const DAYS = 14;

type StateFilter = 'todo' | 'saved' | 'reading' | 'seen' | 'dismissed' | 'all';

const FILTERS: ReadonlyArray<{ id: StateFilter; label: string }> = [
  { id: 'todo', label: '还没处理' },
  { id: 'saved', label: '收藏了' },
  { id: 'reading', label: '交给她了' },
  { id: 'seen', label: '看过' },
  { id: 'dismissed', label: '不看了' },
  { id: 'all', label: '全部' },
];

const STATE_LABEL = {
  saved: '收藏了',
  reading: '交给她了',
  seen: '看过',
  dismissed: '不看了',
} as const;

function stateOf(paper: PaperEntryDto): keyof typeof STATE_LABEL | null {
  if (paper.saved) return 'saved';
  if (paper.readingId) return 'reading';
  return paper.mark;
}

function inFilter(paper: PaperEntryDto, filter: StateFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'todo') return !handled(paper);
  return stateOf(paper) === filter;
}

function dayText(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${m} 月 ${d} 日`;
}

export function PapersView() {
  const { data: days } = useQuery('paper.days', { limit: DAYS }, ['papers', 'inbox']);
  const { data: watches } = useQuery('paper.watches', {}, ['papers', 'settings']);
  const { data: settings } = useQuery('paper.settings', {}, ['settings']);
  const { data: status } = useQuery('paper.status', {}, ['papers', 'settings']);
  const nav = useNestNav();
  // 左边点了哪个关注：全部时为 null
  const [picked, pick] = useState<string | null>(null);

  if (!watches || !settings) return <p className="empty">正在读取…</p>;

  if (watches.length === 0) {
    return (
      <div className="papers-start">
        <span className="papers-start-icon" aria-hidden="true">
          <Icon name="papers" />
        </span>
        <h2>每个工作日，帮你看看 arXiv 上新出的论文</h2>
        <p>
          选几个 arXiv 分类、写几个关键词。arXiv 每个工作日更新一次新论文（北京时间中午到下午 1 点多），她在本机挑出和你的关注有关的，最相关的放在桌面的“今天的论文”卡片上。
          加关注的时候就能看到按最近一次公告会命中哪些。
        </p>
        <button type="button" className="primary" onClick={() => nav.openDetail({ kind: 'watch', id: null })}>
          <Icon name="plus" />
          加一个关注
        </button>
        <p className="papers-start-note">只读 arxiv.org 的公开列表，不发送你的关键词；匹配和排序都在本机，不用模型，不下载 PDF。</p>
      </div>
    );
  }

  const offer = !settings.enabled && !settings.asked;
  return (
    <div className="papers-page">
      <StatusBar settings={settings} status={status ?? null} latest={days?.[0] ?? null} />
      {status?.problem && status.state !== 'checking' && (
        <ProblemPanel
          status={status}
          problem={status.problem}
          settings={settings}
          partial={days?.some((d) => d.date === status.announceDate && d.checks.some((c) => c.failure === null)) ?? false}
        />
      )}
      {offer && <DailyOffer deliverHour={settings.deliverHour} />}
      <div className="papers-body">
        <WatchSide watches={watches} settings={settings} days={days ?? []} picked={picked} pick={pick} />
        <PaperList days={days ?? []} watches={watches} picked={picked} pick={pick} explained={status?.problem ? status.announceDate : null} />
      </div>
    </div>
  );
}

// ---------- 顶上一行 ----------

function statusText(settings: PaperSettings, status: PaperCheckStatus | null, latest: PaperDayDto | null, checking: boolean): string {
  if (status) {
    const day = `${dayText(status.announceDate)}的公告`;
    if (checking || status.state === 'checking') return `正在查 ${day}…（每个分类之间要隔 15 秒）`;
    const problem = status.problem ? PAPER_FAILURE_TEXT[status.problem.kind].title : null;
    if (!problem) return `${day} ${formatClock(status.updatedAt)} 查过`;
    const when = `${formatClock(status.updatedAt)} 查过，${problem}`;
    if (status.state === 'done') return `${day}：${when}`;
    if (status.state === 'waiting' && settings.enabled && status.nextAt) return `${day}：${when}，${formatClock(status.nextAt)} 再看一次`;
    if (status.state === 'gave_up') return `${day}：${when}，今天不再自动查`;
    return `${day}：${when}`;
  }
  if (checking) return '正在查…（每个分类之间要隔 15 秒）';
  const last = latest ? `最近一次是${dayText(latest.date)}的公告` : '还没查过';
  return settings.enabled ? last : `每天自动查关着；${last}`;
}

/** 点了“立即查一次”以后：到顶上的状态更新（查完写进去）为止显示正在查；最多等 5 分钟 */
function useManualChecking(status: PaperCheckStatus | null): [boolean, () => void] {
  const [since, setSince] = useState<number | null>(null);
  const finished = since !== null && status !== null && status.updatedAt >= since;
  useEffect(() => {
    if (since === null) return;
    if (finished) {
      setSince(null);
      return;
    }
    const timer = window.setTimeout(() => setSince(null), 5 * 60_000);
    return () => window.clearTimeout(timer);
  }, [since, finished]);
  return [since !== null && !finished, () => setSince(Date.now())];
}

function StatusBar({ settings, status, latest }: { settings: PaperSettings; status: PaperCheckStatus | null; latest: PaperDayDto | null }) {
  const { data: toCheck } = useQuery('paper.toCheck', {}, ['papers', 'settings']);
  const { run, busy } = useAction();
  const toast = useToast();
  const [checking, startChecking] = useManualChecking(status);
  const allChecked = toCheck !== undefined && toCheck.categories.length === 0;

  async function checkNow(): Promise<void> {
    const r = await run<{ announceDate: string; started: boolean }>('paper.check.run', {});
    if (!r.ok) return;
    if (r.result.started) startChecking();
    else toast.show({ message: `${dayText(r.result.announceDate)}的公告都查过了` });
  }

  // 出错时顶上变红；只是 arXiv 还没更新、这一天没有新论文时不算出错
  const failed = status?.problem && status.problem.kind !== 'stale' && status.problem.kind !== 'no_update';
  const tone = checking || status?.state === 'checking' ? 'checking' : failed ? 'problem' : (status?.state ?? 'none');
  return (
    <div className={`papers-bar is-${tone}`}>
      <p className="papers-bar-text" role="status">
        {statusText(settings, status, latest, checking)}
      </p>
      <button
        type="button"
        disabled={busy || checking || allChecked || status?.state === 'checking'}
        title={allChecked && toCheck ? `${dayText(toCheck.announceDate)}的公告，你关注的分类都查到了` : '现在去 arXiv 查一次还没查到的分类'}
        onClick={() => void checkNow()}
      >
        <Icon name="refresh" />
        {allChecked ? '都查过了' : status?.problem ? '再查一次' : '立即查一次'}
      </button>
      <label className="inline-check papers-auto">
        <input
          type="checkbox"
          checked={settings.enabled}
          disabled={busy}
          onChange={(event) => void run('paper.settings.set', { enabled: event.target.checked, asked: true })}
        />
        <span>每天自动查</span>
      </label>
    </div>
  );
}

function categoriesText(categories: string[]): string {
  return categories.map((c) => `${categoryName(c)}（${c}）`).join('、');
}

/** 没查到时说清楚：是怎么回事、为什么、你可以做什么；原始出错信息收在“详细信息”里 */
/** partial：这一次公告别的分类已经查到了，只差一部分 */
function ProblemPanel({ status, problem, settings, partial }: { status: PaperCheckStatus; problem: PaperProblem; settings: PaperSettings; partial: boolean }) {
  const text = PAPER_FAILURE_TEXT[problem.kind];
  const nav = useNestNav();
  let why = text.why;
  let fix = text.fix;
  if (problem.kind === 'stale') {
    why = `arXiv 每个工作日更新一次新论文列表，一般在 ${formatClock(status.updatesAt)} 前后，有时会晚一些。${
      problem.pageDate ? `刚才看的时候，页面上还是 ${dayText(problem.pageDate)}的。` : ''
    }`;
    fix =
      settings.enabled && status.state === 'waiting' && status.nextAt
        ? `不用做什么，${formatClock(status.nextAt)} 会自动再看一次。`
        : settings.enabled
          ? '不用做什么，下一次公告时会自动查。'
          : '过一会儿再查一次；或者打开“每天自动查”，它会每 30 分钟自己看一次。';
  } else if (problem.kind === 'no_update' && problem.pageDate) {
    why = `${text.why}页面上一直是 ${dayText(problem.pageDate)}的。`;
  } else if (!settings.enabled && problem.kind === 'rate_limited') {
    fix = '过一会儿再查一次。';
  }
  const tone = problem.kind === 'stale' || problem.kind === 'no_update' ? 'is-wait' : 'is-error';
  return (
    <section className={`papers-problem ${tone}`} aria-label="没查到的原因">
      <p className="papers-problem-title">
        {text.title}
        {partial && problem.categories.length > 0 && <span className="papers-problem-which">只差{categoriesText(problem.categories)}没查到，别的分类已经查到了</span>}
      </p>
      <p>{why}</p>
      <p>
        <b>你可以：</b>
        {fix}
        {problem.kind === 'not_found' && (
          <button type="button" className="link-button" onClick={() => nav.openDetail({ kind: 'watch', id: null })}>
            看看有哪些分类
          </button>
        )}
      </p>
      <details className="papers-problem-detail">
        <summary>详细信息</summary>
        <ul role="list">
          <li>
            {problem.manual ? '你点“立即查一次”' : '自动查'}：{formatClock(status.updatedAt)}
            {status.attempts > 0 && !problem.manual ? `，这一次公告第 ${status.attempts} 次` : ''}
          </li>
          {problem.categories.length > 0 && <li>没查到的分类：{categoriesText(problem.categories)}</li>}
          {problem.detail && <li>出错信息：{problem.detail}</li>}
        </ul>
      </details>
    </section>
  );
}

function DailyOffer({ deliverHour }: { deliverHour: number }) {
  const { run, busy } = useAction();
  return (
    <div className="card paper-offer" role="group" aria-label="每个工作日帮你查一次吗？">
      <p className="card-title">每个工作日帮你查一次吗？</p>
      <p className="meta">
        arXiv 每个工作日更新一次新论文，北京时间一般在中午到下午 1 点多。查到和你的关注有关的，最相关的几篇放在她身边的“今天的论文”卡片上，她提一句；那时电脑没开的话，第二天打开后补查，早上 {deliverHour} 点以后告诉你。
      </p>
      <div className="card-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() =>
            void run('paper.settings.set', { enabled: true, asked: true }).then((r) => {
              if (r.ok) void setPapersCard(true);
            })
          }
        >
          好
        </button>
        <button type="button" disabled={busy} onClick={() => void run('paper.settings.set', { asked: true })}>
          先不用
        </button>
      </div>
    </div>
  );
}

/** 打开或关掉桌面上的论文卡片：和设置页、托盘是同一份设置 */
async function setPapersCard(enabled: boolean): Promise<void> {
  const prefs = await window.nest.prefs({ action: 'get' });
  if (prefs.deskCards.papers.enabled === enabled) return;
  await window.nest.prefs({ action: 'set', patch: { deskCards: { ...prefs.deskCards, papers: { ...prefs.deskCards.papers, enabled } } } });
}

// ---------- 左边：关注和设置 ----------

interface PickProps {
  picked: string | null;
  pick: (id: string | null) => void;
}

function WatchSide({ watches, settings, days, picked, pick }: { watches: WatchDto[]; settings: PaperSettings; days: PaperDayDto[] } & PickProps) {
  const nav = useNestNav();
  const latest = days[0];
  const countOf = (id: string): number => latest?.papers.filter((p) => p.matchedWatches.includes(id)).length ?? 0;
  // 这个关注的分类这一次一个都还没查到：篇数不是 0，是还不知道
  const fetched = new Set(latest?.checks.filter((c) => c.failure === null).map((c) => c.category) ?? []);
  const unknown = (w: WatchDto): boolean => w.categories.every((c) => !fetched.has(c));

  return (
    <aside className="papers-side" aria-label="关注和设置">
      <h3 className="papers-side-title">关注</h3>
      <ul role="list" className="watch-list">
        <li>
          <button type="button" className="watch-item" aria-pressed={picked === null} onClick={() => pick(null)}>
            <span className="watch-item-name">全部</span>
            {latest && <span className="watch-count">{latest.matched}</span>}
          </button>
        </li>
        {watches.map((w) => (
          <li key={w.id} className={w.enabled ? '' : 'is-off'}>
            <button
              type="button"
              className="watch-item"
              aria-pressed={picked === w.id}
              title={`${w.categories.map(categoryName).join('、')}${w.includeWords.length ? `；包含 ${w.includeWords.join('、')}` : ''}`}
              onClick={() => pick(picked === w.id ? null : w.id)}
            >
              <span className="watch-item-name">{w.name}</span>
              <span className="watch-count" title={w.enabled && latest && unknown(w) ? `${dayText(latest.date)}的公告还没查到它的分类` : undefined}>
                {!w.enabled ? '停用' : !latest ? '' : unknown(w) ? '—' : countOf(w.id)}
              </span>
            </button>
            <button type="button" className="icon-button watch-edit" aria-label={`改“${w.name}”`} title="改这个关注" onClick={() => nav.openDetail({ kind: 'watch', id: w.id })}>
              <Icon name="pencil" />
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="link-button watch-add" onClick={() => nav.openDetail({ kind: 'watch', id: null })}>
        <Icon name="plus" />
        加一个关注
      </button>

      <h3 className="papers-side-title">什么时候告诉你</h3>
      <PaperPrefs settings={settings} />
    </aside>
  );
}

function PaperPrefs({ settings }: { settings: PaperSettings }) {
  const { run, busy } = useAction();
  const [card, setCard] = useState<boolean | null>(null);
  useEffect(() => {
    void window.nest.prefs({ action: 'get' }).then((p) => setCard(p.deskCards.papers.enabled));
  }, []);

  return (
    <div className="paper-prefs">
      <label className="field">
        <span>早上几点以后告诉你</span>
        <select value={settings.deliverHour} disabled={busy} onChange={(e) => void run('paper.settings.set', { deliverHour: Number(e.target.value) })}>
          {DELIVER_HOURS.map((h) => (
            <option key={h} value={h}>
              {h} 点
            </option>
          ))}
        </select>
      </label>
      <label className="inline-check">
        <input
          type="checkbox"
          checked={card ?? false}
          disabled={card === null}
          onChange={(e) => {
            const next = e.target.checked;
            setCard(next);
            void setPapersCard(next);
          }}
        />
        <span>桌面上的“今天的论文”卡片</span>
      </label>
      <details className="paper-about">
        <summary>会访问哪些网站</summary>
        <p>
          arXiv 每周一至周五更新一次新论文列表，一般在美东半夜（北京时间冬天下午 1 点多、夏天中午 12 点多）。开着自动查时，到点后读一次 arxiv.org 上你关注的分类的新论文列表（公开页面，不发送你的关键词），还没更新就每 30 分钟再看一次，最多看 6 个小时。
          查到以后在你忙完一段的时候告诉你，不早于上面的钟点。匹配全部在本地完成，不使用模型。
        </p>
      </details>
    </div>
  );
}

// ---------- 右边：论文 ----------

/** explained：这一天没查到的原因已经在顶上说了，列表里不再重复 */
function PaperList({ days, watches, picked, pick, explained }: { days: PaperDayDto[]; watches: WatchDto[]; explained: string | null } & PickProps) {
  const [filter, setFilter] = useState<StateFilter>('todo');
  const [query, setQuery] = useState('');
  const [dayIndex, setDayIndex] = useState(0);
  const watch = watches.find((w) => w.id === picked) ?? null;
  const index = Math.min(dayIndex, Math.max(0, days.length - 1));
  const day = days[index];
  const q = query.trim().toLowerCase();

  // 搜的时候看最近几次公告的全部，不分天
  const pool = useMemo(() => {
    const source = q ? days.flatMap((d) => d.papers) : (day?.papers ?? []);
    const seen = new Set<string>();
    return source.filter((p) => {
      if (seen.has(p.arxivId)) return false;
      seen.add(p.arxivId);
      if (watch && !p.matchedWatches.includes(watch.id)) return false;
      if (!q) return true;
      return `${p.title} ${p.authors.join(' ')} ${p.abstract ?? ''} ${p.arxivId}`.toLowerCase().includes(q);
    });
  }, [days, day, watch, q]);

  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, pool.filter((p) => inFilter(p, f.id)).length])) as Record<StateFilter, number>, [pool]);
  const shown = pool.filter((p) => inFilter(p, filter));
  const words = watch ? watch.includeWords : [...new Set(watches.filter((w) => w.enabled).flatMap((w) => w.includeWords))];
  const failures = day?.checks.filter((c): c is CheckResult & { failure: NonNullable<CheckResult['failure']> } => c.failure !== null) ?? [];

  if (days.length === 0) {
    return (
      <section className="papers-main">
        <div className="papers-empty">
          <p className="empty-title">还没有查到过论文</p>
          <p>打开“每天自动查”，arXiv 下一次更新后这里就有了；也可以现在“立即查一次”。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="papers-main" aria-label="论文">
      <div className="papers-tools">
        {q ? (
          <p className="papers-day">在最近 {days.length} 次公告里搜</p>
        ) : (
          <div className="papers-day" role="group" aria-label="公告日">
            <button type="button" className="icon-button" aria-label="前一次公告" disabled={index >= days.length - 1} onClick={() => setDayIndex(index + 1)}>
              <Icon name="chevronLeft" />
            </button>
            <span className="papers-day-text">
              <b>{day ? dayText(day.date) : ''}</b>
              {day && (
                <span>
                  {day.matched} 篇有关 · 共 {day.total} 篇
                </span>
              )}
            </span>
            <button type="button" className="icon-button" aria-label="后一次公告" disabled={index === 0} onClick={() => setDayIndex(index - 1)}>
              <Icon name="chevronRight" />
            </button>
          </div>
        )}
        <label className="papers-search">
          <Icon name="search" />
          <input type="search" value={query} placeholder="搜标题、作者、摘要" aria-label="在论文里搜" onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      <div className="papers-filters" role="tablist" aria-label="按状态看">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}>
            {f.label}
            <span className="filter-count">{counts[f.id]}</span>
          </button>
        ))}
      </div>
      {watch && (
        <p className="papers-scope">
          只看“{watch.name}”命中的
          <button type="button" className="link-button" onClick={() => pick(null)}>
            看全部
          </button>
        </p>
      )}
      {!q && failures.length > 0 && day?.date !== explained && (
        <p className="papers-failures" title={failures.map((c) => c.failureDetail).filter(Boolean).join('\n') || undefined}>
          这一天没查到：{failures.map((c) => `${categoryName(c.category)}（${PAPER_FAILURE_TEXT[c.failure].title}）`).join('、')}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="papers-none">{emptyText(filter, counts, q, failures.length > 0)}</p>
      ) : (
        <ul className="paper-items" role="list">
          {shown.map((paper) => (
            <PaperItem key={paper.arxivId} paper={paper} words={words} showDate={!!q} />
          ))}
        </ul>
      )}
    </section>
  );
}

function emptyText(filter: StateFilter, counts: Record<StateFilter, number>, q: string, failed: boolean): string {
  if (counts.all === 0 && failed && !q) return '这一天的论文还没查到，原因见上面。';
  if (counts.all === 0) return q ? '没搜到。' : '这一天没有和你的关注有关的论文。';
  if (filter === 'todo') return '这一天的都处理过啦。';
  return `没有${FILTERS.find((f) => f.id === filter)?.label ?? ''}的。`;
}

/** 把命中的词标出来：只拆分本机记录里的文字，不当作 HTML。和匹配一样，词里的空格可以对上连字符 */
function highlight(text: string, words: string[]): ReactNode {
  const list = words.map((w) => w.trim()).filter(Boolean);
  if (list.length === 0) return text;
  const source = list
    .map((w) => w.split(/[\s\-‐‑–—_/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\-‐‑–—_/]+'))
    .join('|');
  const pattern = new RegExp(`(${source})`, 'gi');
  return text.split(pattern).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part));
}

/** 一篇论文：和桌面卡片上一样可以收藏、交给她读、不看了；打开摘要页或 PDF 记为看过。处理过的可以恢复 */
function PaperItem({ paper, words, showDate }: { paper: PaperEntryDto; words: string[]; showDate: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();
  const { run, busy } = useAction();
  const id = paper.arxivId;
  const state = stateOf(paper);

  function open(pdf: boolean): void {
    void window.nest.reading({ action: 'openPaper', arxivId: id, pdf }).then((r) => {
      if (!r.ok) toast.error(r.message);
    });
    if (!paper.mark) void run('paper.mark', { arxivId: id, mark: 'seen' });
  }

  function act(name: 'paper.save' | 'paper.read', done: string): void {
    void run(name, { arxivId: id }).then((r) => {
      if (r.ok) toast.show({ message: done });
    });
  }

  return (
    <li className={`paper-item${state ? ` is-${state}` : ''}`}>
      <div className="paper-item-head">
        <button type="button" className="paper-item-title" title="在浏览器里打开 arXiv 摘要页" onClick={() => open(false)}>
          {highlight(paper.title, words)}
        </button>
        {state && <span className={`paper-state is-${state}`}>{STATE_LABEL[state]}</span>}
      </div>
      {paper.why && <p className="paper-why">{paper.why}</p>}
      <p className="paper-meta">
        <span>
          {paper.authors.slice(0, 4).join(', ')}
          {paper.authors.length > 4 ? ' 等' : ''}
        </span>
        <span className="paper-category" title={categoryName(paper.primaryCategory ?? paper.category)}>
          {paper.primaryCategory ?? paper.category}
        </span>
        {showDate && <span>{dayText(paper.announceDate)}</span>}
        {!showDate && paper.publishedAt ? <span>{formatTime(paper.publishedAt)}</span> : null}
      </p>
      {paper.abstract && state !== 'dismissed' && (
        <p className={`paper-abstract${expanded ? ' is-open' : ''}`}>
          {highlight(paper.abstract, words)}
        </p>
      )}
      <div className="paper-item-actions">
        {paper.abstract && state !== 'dismissed' && (
          <button type="button" className="link-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起摘要' : '展开摘要'}
          </button>
        )}
        <span className="paper-item-spacer" />
        {!paper.saved && (
          <button type="button" disabled={busy} onClick={() => act('paper.save', '收藏了')}>
            <Icon name="star" />
            收藏
          </button>
        )}
        {!paper.readingId && (
          <button type="button" disabled={busy} onClick={() => act('paper.read', '交给她了，读完会告诉你')}>
            <Icon name="book" />
            让她读
          </button>
        )}
        {!paper.mark && !paper.saved && !paper.readingId && (
          <>
            <button type="button" disabled={busy} onClick={() => void run('paper.mark', { arxivId: id, mark: 'seen' })}>
              看过
            </button>
            <button type="button" disabled={busy} onClick={() => void run('paper.mark', { arxivId: id, mark: 'dismissed' })}>
              不看了
            </button>
          </>
        )}
        {paper.mark && (
          <button type="button" className="link-button" disabled={busy} onClick={() => void run('paper.mark', { arxivId: id, mark: null })}>
            恢复
          </button>
        )}
        <button type="button" className="link-button" onClick={() => open(true)}>
          PDF
        </button>
      </div>
    </li>
  );
}
