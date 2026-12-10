import { StrictMode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { CardInfo } from '../../shared/contracts/card-ipc';
import type { DeskCardId } from '../../shared/contracts/countdowns';
import { Icon, type IconName } from '../home/icons';
import { CountdownCard, CountdownTag } from './CountdownCard';
import { PlanCard, PlanTag } from './PlanCard';
import './card.css';

/** 卡片四周留给阴影的空白，和 card.css 里 #root 的内边距一致 */
const ROOM = 14;
/** 点开的小签在鼠标离开这么久以后折回去 */
const FOLD_AFTER_MS = 2000;

const CARDS: Record<DeskCardId, { title: string; icon: IconName }> = {
  countdown: { title: '倒数', icon: 'hourglass' },
  plan: { title: '今天的安排', icon: 'plan' },
};

function Card() {
  const id = (new URLSearchParams(location.search).get('card') as DeskCardId | null) ?? 'plan';
  const [info, setInfo] = useState<CardInfo>({ id, onTop: false, docked: false, pinnedOpen: false, side: null });
  const [opened, setOpened] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const foldTimer = useRef<number | undefined>(undefined);
  const card = CARDS[id] ?? CARDS.plan;
  // 自己放的卡片总是展开；跟着她的默认折成小签，点开或设成一直展开时才展开
  const expanded = !info.docked || info.pinnedOpen || opened;

  useEffect(() => {
    document.title = card.title;
    void window.card.info().then(setInfo);
    return window.card.onInfo(setInfo);
  }, [card.title]);

  // 窗口大小跟着内容走：量不受变换影响的 offsetWidth / offsetHeight
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = (): void => window.card.resize({ width: el.offsetWidth + ROOM * 2, height: el.offsetHeight + ROOM * 2 });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded]);

  const cancelFold = useCallback(() => window.clearTimeout(foldTimer.current), []);
  const scheduleFold = useCallback(() => {
    window.clearTimeout(foldTimer.current);
    foldTimer.current = window.setTimeout(() => setOpened(false), FOLD_AFTER_MS);
  }, []);
  useEffect(() => cancelFold, [cancelFold]);

  if (!expanded) {
    return (
      <main className="desk-tag-wrap" data-card={id} data-side={info.side ?? undefined} ref={ref}>
        {id === 'countdown' ? (
          <CountdownTag icon={card.icon} title={card.title} onOpen={() => setOpened(true)} />
        ) : (
          <PlanTag icon={card.icon} title={card.title} onOpen={() => setOpened(true)} />
        )}
      </main>
    );
  }

  const folding = info.docked && !info.pinnedOpen;
  // 跟着她时这颗按钮是“一直展开”；自己放时是“置顶”
  const pin = info.docked
    ? { on: info.pinnedOpen, title: info.pinnedOpen ? '不再一直展开（平时折成小签）' : '一直展开', toggle: () => window.card.setPinnedOpen(!info.pinnedOpen) }
    : { on: info.onTop, title: info.onTop ? '取消置顶' : '置顶：盖在其他窗口上面', toggle: () => window.card.setOnTop(!info.onTop) };

  return (
    <main
      className={`desk-card${opened && folding ? ' is-opened' : ''}`}
      data-card={id}
      data-side={info.side ?? undefined}
      ref={ref}
      onPointerEnter={folding ? cancelFold : undefined}
      onPointerLeave={folding ? scheduleFold : undefined}
    >
      <header className="card-head" title={info.docked ? '拖开就可以自己放；拖回她身边又会跟着她' : '拖到她身边就会跟着她'}>
        <span className="card-chip" aria-hidden="true">
          <Icon name={card.icon} />
        </span>
        <h1>{card.title}</h1>
        <button type="button" className={`head-btn${pin.on ? ' is-on' : ''}`} aria-pressed={pin.on} title={pin.title} onClick={pin.toggle}>
          <Icon name="pin" />
        </button>
        <button type="button" className="head-btn" title="关掉这张卡片（托盘里可以再打开）" onClick={() => window.card.close()}>
          <Icon name="close" />
        </button>
      </header>
      {id === 'countdown' ? <CountdownCard /> : <PlanCard />}
    </main>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Card />
    </StrictMode>,
  );
}
