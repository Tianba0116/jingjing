// 桌面卡片的设置菜单：每张都有的、各张自己的，点了做什么。

import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { cardSettingsMenu, type CardMenuActions, type CardMenuState } from '../../src/main/desktop/card-menu';
import { DEFAULT_DESK_CARDS } from '../../src/shared/contracts/countdowns';

function actions() {
  return {
    setDocked: vi.fn<CardMenuActions['setDocked']>(),
    setPinnedOpen: vi.fn<CardMenuActions['setPinnedOpen']>(),
    setOnTop: vi.fn<CardMenuActions['setOnTop']>(),
    toggleCard: vi.fn<CardMenuActions['toggleCard']>(),
    close: vi.fn<CardMenuActions['close']>(),
    openNest: vi.fn<CardMenuActions['openNest']>(),
    setPapers: vi.fn<CardMenuActions['setPapers']>(),
    checkPapersNow: vi.fn<CardMenuActions['checkPapersNow']>(),
  } satisfies CardMenuActions;
}

const on = { enabled: true, onTop: false, docked: true, pinnedOpen: false };
const state = (patch: Partial<CardMenuState> = {}): CardMenuState => ({
  cards: { ...DEFAULT_DESK_CARDS, papers: on, plan: { ...on, docked: false, onTop: true } },
  papers: { settings: { enabled: true, deliverHour: 9, asked: true }, hasWatches: true, allChecked: false },
  ...patch,
});

const labels = (items: MenuItemConstructorOptions[]): string[] => items.map((i) => (i.type === 'separator' ? '—' : String(i.label)));
const item = (items: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions => {
  const found = items.find((i) => i.label === label);
  if (!found) throw new Error(`没有“${label}”`);
  return found;
};
const click = (i: MenuItemConstructorOptions): void => (i.click as () => void)();

describe('桌面卡片的设置菜单', () => {
  it('跟着她的论文卡片：位置、一直展开、论文设置、卡片开关、关掉', () => {
    const menu = cardSettingsMenu('papers', state(), actions());
    expect(labels(menu)).toEqual([
      '跟着她',
      '自己放',
      '一直展开',
      '—',
      '每天自动查',
      '早上几点以后告诉你',
      '立即查一次',
      '打开论文页…',
      '—',
      '桌面卡片',
      '关掉这张卡片',
    ]);
    expect(item(menu, '跟着她').checked).toBe(true);
    expect(item(menu, '每天自动查').checked).toBe(true);
    const hours = item(menu, '早上几点以后告诉你').submenu as MenuItemConstructorOptions[];
    expect(labels(hours)).toEqual(['6 点', '7 点', '8 点', '9 点', '10 点', '11 点', '12 点']);
    expect(hours.find((h) => h.checked)?.label).toBe('9 点');
  });

  it('自己放的卡片是“置顶”，没有“一直展开”', () => {
    const menu = cardSettingsMenu('plan', state(), actions());
    expect(labels(menu)).toEqual(['跟着她', '自己放', '置顶', '—', '全部安排…', '—', '桌面卡片', '关掉这张卡片']);
    expect(item(menu, '自己放').checked).toBe(true);
    expect(item(menu, '置顶').checked).toBe(true);
  });

  it('点了做对应的事', () => {
    const a = actions();
    const menu = cardSettingsMenu('papers', state(), a);
    click(item(menu, '自己放'));
    expect(a.setDocked).toHaveBeenCalledWith(false);
    click(item(menu, '一直展开'));
    expect(a.setPinnedOpen).toHaveBeenCalledWith(true);
    click(item(menu, '每天自动查'));
    expect(a.setPapers).toHaveBeenCalledWith({ enabled: false });
    click((item(menu, '早上几点以后告诉你').submenu as MenuItemConstructorOptions[])[1]!);
    expect(a.setPapers).toHaveBeenCalledWith({ deliverHour: 7 });
    click(item(menu, '立即查一次'));
    expect(a.checkPapersNow).toHaveBeenCalled();
    click(item(menu, '打开论文页…'));
    expect(a.openNest).toHaveBeenCalledWith({ page: 'papers' });
    const cards = item(menu, '桌面卡片').submenu as MenuItemConstructorOptions[];
    expect(cards.map((c) => [c.label, c.checked])).toEqual([
      ['倒数', false],
      ['今天的安排', true],
      ['论文', true],
    ]);
    click(cards[0]!);
    expect(a.toggleCard).toHaveBeenCalledWith('countdown');
    click(item(menu, '关掉这张卡片'));
    expect(a.close).toHaveBeenCalled();
  });

  it('倒数卡片：新建倒数日、全部倒数日', () => {
    const a = actions();
    const menu = cardSettingsMenu('countdown', state(), a);
    click(item(menu, '新建倒数日…'));
    expect(a.openNest).toHaveBeenCalledWith({ create: 'countdown' });
    click(item(menu, '全部倒数日…'));
    expect(a.openNest).toHaveBeenCalledWith({ page: 'plan' });
  });

  it('还没有关注：不能立即查，入口改成去加关注', () => {
    const menu = cardSettingsMenu('papers', state({ papers: { settings: { enabled: false, deliverHour: 9, asked: false }, hasWatches: false, allChecked: false } }), actions());
    expect(item(menu, '立即查一次').enabled).toBe(false);
    expect(item(menu, '加一个关注…')).toBeDefined();
    expect(item(menu, '每天自动查').checked).toBe(false);
  });

  it('这一次的公告都查到了：不再提供立即查', () => {
    const menu = cardSettingsMenu('papers', state({ papers: { settings: { enabled: true, deliverHour: 9, asked: true }, hasWatches: true, allChecked: true } }), actions());
    expect(item(menu, '这一次的公告都查过了').enabled).toBe(false);
    expect(menu.some((i) => i.label === '立即查一次')).toBe(false);
  });

  it('正在查：不能再点立即查', () => {
    const menu = cardSettingsMenu('papers', state({ papers: { settings: { enabled: true, deliverHour: 9, asked: true }, hasWatches: true, allChecked: false, checking: true } }), actions());
    expect(item(menu, '正在查…').enabled).toBe(false);
    expect(menu.some((i) => i.label === '立即查一次')).toBe(false);
  });
});
