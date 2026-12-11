// 桌面卡片的设置菜单：卡片顶栏的设置按钮、卡片和小签上右键弹出。
// 只放已有的设置和入口；改动走和小窝设置页、托盘同一份设置和同一个命令入口。纯函数，便于测试。

import type { MenuItemConstructorOptions } from 'electron';
import { DESK_CARDS, type DeskCardId, type DeskCardsPrefs } from '../../shared/contracts/countdowns';
import type { CardOpenNest } from '../../shared/contracts/card-ipc';
import { DELIVER_HOURS, type PaperSettings } from '../../shared/contracts/papers';

export interface CardMenuState {
  cards: DeskCardsPrefs;
  /** 论文卡片用：论文设置、有没有关注 */
  papers: { settings: PaperSettings; hasWatches: boolean; allChecked: boolean; checking?: boolean } | null;
}

export interface CardMenuActions {
  setDocked(docked: boolean): void;
  setPinnedOpen(pinnedOpen: boolean): void;
  setOnTop(onTop: boolean): void;
  toggleCard(id: DeskCardId): void;
  close(): void;
  openNest(target: CardOpenNest): void;
  setPapers(patch: Partial<Pick<PaperSettings, 'enabled' | 'deliverHour'>>): void;
  checkPapersNow(): void;
}

function cardItems(id: DeskCardId, state: CardMenuState, actions: CardMenuActions): MenuItemConstructorOptions[] {
  if (id === 'papers') {
    const papers = state.papers;
    if (!papers) return [];
    const { settings, hasWatches, allChecked, checking = false } = papers;
    return [
      {
        label: '每天自动查',
        type: 'checkbox',
        checked: settings.enabled,
        click: () => actions.setPapers({ enabled: !settings.enabled }),
      },
      {
        label: '早上几点以后告诉你',
        submenu: DELIVER_HOURS.map((hour) => ({
          label: `${hour} 点`,
          type: 'radio' as const,
          checked: settings.deliverHour === hour,
          click: () => actions.setPapers({ deliverHour: hour }),
        })),
      },
      // 没有关注时查了也没有东西：去论文页先加关注；这一次公告都查到了就不用再查；正在查时点了也没用
      checking
        ? { label: '正在查…', enabled: false }
        : hasWatches && allChecked
          ? { label: '这一次的公告都查过了', enabled: false }
          : { label: '立即查一次', enabled: hasWatches, click: () => actions.checkPapersNow() },
      { label: hasWatches ? '打开论文页…' : '加一个关注…', click: () => actions.openNest({ page: 'papers' }) },
    ];
  }
  if (id === 'countdown') {
    return [
      { label: '新建倒数日…', click: () => actions.openNest({ create: 'countdown' }) },
      { label: '全部倒数日…', click: () => actions.openNest({ page: 'plan' }) },
    ];
  }
  return [{ label: '全部安排…', click: () => actions.openNest({ page: 'plan' }) }];
}

export function cardSettingsMenu(id: DeskCardId, state: CardMenuState, actions: CardMenuActions): MenuItemConstructorOptions[] {
  const card = state.cards[id];
  const own = cardItems(id, state, actions);
  return [
    { label: '跟着她', type: 'radio', checked: card.docked, click: () => actions.setDocked(true) },
    { label: '自己放', type: 'radio', checked: !card.docked, click: () => actions.setDocked(false) },
    card.docked
      ? { label: '一直展开', type: 'checkbox', checked: card.pinnedOpen, click: () => actions.setPinnedOpen(!card.pinnedOpen) }
      : { label: '置顶', type: 'checkbox', checked: card.onTop, click: () => actions.setOnTop(!card.onTop) },
    ...(own.length > 0 ? [{ type: 'separator' as const }, ...own] : []),
    { type: 'separator' },
    {
      label: '桌面卡片',
      submenu: DESK_CARDS.map((c) => ({
        label: c.label,
        type: 'checkbox' as const,
        checked: state.cards[c.id].enabled,
        click: () => actions.toggleCard(c.id),
      })),
    },
    { label: '关掉这张卡片', click: () => actions.close() },
  ];
}
