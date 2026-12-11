import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NestView } from '../../shared/contracts/nest-ipc';
import { areaOfPage, DEFAULT_PLACE, greetingOf, NEST_AREAS, placeOfView, type NestArea, type NestPage } from '../../shared/nest-layout';
import { AboutHer } from './AboutHer';
import { useQuery } from './api';
import { AskBar } from './AskBar';
import { DetailDrawer } from './DetailDrawer';
import { FavoritesView } from './FavoritesView';
import { FocusView } from './FocusView';
import { Icon, type IconName } from './icons';
import { InboxView } from './InboxView';
import { NestNavContext, type NestDetail, type NestNav } from './nav';
import { NotesView } from './NotesView';
import { PapersView } from './PapersView';
import { PlanTimeline, useNow } from './PlanTimeline';
import { ReadingView } from './ReadingView';
import { RecycleView } from './RecycleView';
import { SettingsView } from './SettingsView';
import { TodayView } from './TodayView';
import { TopicsView } from './TopicsView';
import { ToastProvider } from './toast';
import avatarUrl from '../pet/art/avatar.webp';

const AREA_ICONS: Record<NestArea, IconName> = { today: 'today', plan: 'plan', library: 'library', papers: 'papers', her: 'her', settings: 'sliders' };
const CREATE_ICONS: Record<string, IconName> = { task: 'task', reminder: 'bell', countdown: 'hourglass', note: 'note' };

export function App() {
  const [page, setPage] = useState<NestPage>(DEFAULT_PLACE.page);
  // 每个入口记住上次停留的子页，切回来时还在原处
  const [lastPage, setLastPage] = useState<Record<NestArea, NestPage>>({ today: 'overview', plan: 'timeline', library: 'notes', papers: 'papers', her: 'about', settings: 'settings' });
  const [focusId, setFocusId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NestDetail | null>(null);
  const { data: unread } = useQuery('inbox.unreadCount', {}, ['inbox', 'reminders', 'focus']);
  const now = useNow();
  const area = areaOfPage(page);
  const areaInfo = NEST_AREAS.find((a) => a.id === area) ?? NEST_AREAS[0]!;
  const pageInfo = areaInfo.pages.find((p) => p.id === page);

  const go = useCallback((next: NestPage, id?: string) => {
    setPage(next);
    setLastPage((prev) => ({ ...prev, [areaOfPage(next)]: next }));
    setFocusId(id ?? null);
    setDetail(null);
  }, []);

  const nav = useMemo<NestNav>(() => ({ go, openDetail: setDetail }), [go]);

  // 托盘、宠物菜单、对话卡片发来的是旧的页面名
  useEffect(() => window.nest.onNavigate((view: NestView) => go(placeOfView(view).page)), [go]);

  // 桌面卡片上点了一条：切到安排，在右侧打开它
  useEffect(
    () =>
      window.nest.onOpenDetail((ref) => {
        go('timeline');
        setDetail(ref);
      }),
    [go],
  );

  useEffect(() => {
    const onNavigate = (event: Event): void => go(placeOfView((event as CustomEvent<NestView>).detail).page);
    window.addEventListener('nest:navigate', onNavigate);
    return () => window.removeEventListener('nest:navigate', onNavigate);
  }, [go]);

  const closeDetail = useCallback(() => setDetail(null), []);
  const clearFocus = useCallback(() => setFocusId(null), []);

  return (
    <ToastProvider>
      <NestNavContext.Provider value={nav}>
        <div className="nest" data-area={area}>
          <nav className="nest-nav" aria-label="小窝">
            <div className="nest-me">
              <img src={avatarUrl} alt="" />
              <p className="nest-hi">{greetingOf(now)}～</p>
            </div>
            <ul role="list">
              {NEST_AREAS.filter((a) => !a.bottom).map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    className="nav-item"
                    data-area={a.id}
                    title={a.hint}
                    aria-current={area === a.id ? 'page' : undefined}
                    onClick={() => go(a.id === area ? a.pages[0]!.id : lastPage[a.id])}
                  >
                    <span className="nav-chip">
                      <Icon name={AREA_ICONS[a.id]} />
                    </span>
                    <span className="nav-text">{a.label}</span>
                    {a.id === 'today' && !!unread && (
                      <span className="nav-count" aria-label={`${unread} 件要看`}>
                        {unread}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            <ul role="list" className="nav-bottom">
              {NEST_AREAS.filter((a) => a.bottom).map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    className="nav-item"
                    data-area={a.id}
                    title={a.hint}
                    aria-current={area === a.id ? 'page' : undefined}
                    onClick={() => go(a.id === area ? a.pages[0]!.id : lastPage[a.id])}
                  >
                    <span className="nav-chip">
                      <Icon name={AREA_ICONS[a.id]} />
                    </span>
                    <span className="nav-text">{a.label}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="nest-tip">
              <kbd>Ctrl K</kbd> 随时说一句或搜索
            </p>
          </nav>
          <main className="nest-main">
            <AskBar />
            <div className="page-head">
              <h2 className="page-title">
                <span className="page-chip" aria-hidden="true">
                  <Icon name={AREA_ICONS[area]} />
                </span>
                {areaInfo.label}
              </h2>
              {areaInfo.pages.length > 1 && (
                <div className="subnav" role="tablist" aria-label={areaInfo.label}>
                  {areaInfo.pages.map((p) => (
                    <button key={p.id} type="button" role="tab" aria-selected={page === p.id} onClick={() => go(p.id)}>
                      {p.label}
                      {p.id === 'inbox' && !!unread && <span className="tab-dot" aria-label={`${unread} 条未读`} />}
                    </button>
                  ))}
                </div>
              )}
              {areaInfo.create.length > 0 && (
                <div className="create">
                  {areaInfo.create.map((c, i) => (
                    <button
                      key={c.id}
                      type="button"
                      className={i === 0 ? 'primary' : ''}
                      onClick={() => setDetail({ kind: 'new', what: c.id })}
                    >
                      <Icon name={i === 0 ? 'plus' : (CREATE_ICONS[c.id] ?? 'plus')} />
                      新建{c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {pageInfo && page !== 'overview' && page !== 'papers' && <p className="page-hint">{pageInfo.hint}</p>}
            <div className="nest-content" key={page}>
              <Page page={page} focusId={focusId} onFocused={clearFocus} />
            </div>
          </main>
          <DetailDrawer detail={detail} onClose={closeDetail} />
        </div>
      </NestNavContext.Provider>
    </ToastProvider>
  );
}

function Page({ page, focusId, onFocused }: { page: NestPage; focusId: string | null; onFocused: () => void }) {
  switch (page) {
    case 'overview':
      return <TodayView />;
    case 'inbox':
      return <InboxView />;
    case 'focus':
      return <FocusView />;
    case 'timeline':
      return <PlanTimeline />;
    case 'topics':
      return <TopicsView />;
    case 'notes':
      return <NotesView focusId={focusId} onFocused={onFocused} composer={false} />;
    case 'reading':
      return <ReadingView />;
    case 'papers':
      return <PapersView />;
    case 'favorites':
      return <FavoritesView />;
    case 'about':
      return <AboutHer />;
    case 'settings':
      return <SettingsView />;
    case 'recycle':
      return <RecycleView />;
  }
}
