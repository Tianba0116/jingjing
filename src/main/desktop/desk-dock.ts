// 桌面卡片跟在宠物身边时的位置：纯计算，不依赖 Electron，便于单元测试。坐标为 DIP。
// 卡片放在宠物左右两边空间大的一侧，从宠物脚下往上叠；整体放进宠物所在显示器的可用区。

import type { Point, Rect, Size } from './placement';

/** 卡片窗口四周有一圈透明边（留给阴影），贴近宠物时可以和宠物窗口的透明部分重叠这么多 */
export const DOCK_OVERLAP = 16;
/** 两张卡片上下之间的间距（窗口边到窗口边，透明边已经隔开了一些） */
export const DOCK_GAP = 0;
/** 把跟着的卡片拖离原位超过这个距离，就变成“自己放” */
export const UNDOCK_DISTANCE = 60;
/** 把自己放的卡片拖到离宠物这么近，就重新跟着她 */
export const REDOCK_DISTANCE = 24;

export interface DockCard<Id extends string> extends Size {
  id: Id;
}

export function dockLayout<Id extends string>(pet: Rect, cards: ReadonlyArray<DockCard<Id>>, area: Rect): Map<Id, Point> {
  const result = new Map<Id, Point>();
  if (cards.length === 0) return result;
  const roomLeft = pet.x - area.x;
  const roomRight = area.x + area.width - (pet.x + pet.width);
  const right = roomRight >= roomLeft;
  const total = cards.reduce((sum, c) => sum + c.height, 0) + DOCK_GAP * (cards.length - 1);
  // 底边和宠物底边对齐，往上叠；放不下时整体挪进可用区
  const bottom = pet.y + pet.height;
  let top = Math.min(bottom - total, area.y + area.height - total);
  top = Math.max(area.y, top);
  for (const card of cards) {
    const rawX = right ? pet.x + pet.width - DOCK_OVERLAP : pet.x + DOCK_OVERLAP - card.width;
    const x = Math.min(Math.max(rawX, area.x), area.x + area.width - card.width);
    result.set(card.id, { x: Math.round(x), y: Math.round(top) });
    top += card.height + DOCK_GAP;
  }
  return result;
}

/** 两个矩形之间的最短距离；相交为 0 */
export function rectDistance(a: Rect, b: Rect): number {
  const dx = Math.max(0, b.x - (a.x + a.width), a.x - (b.x + b.width));
  const dy = Math.max(0, b.y - (a.y + a.height), a.y - (b.y + b.height));
  return Math.hypot(dx, dy);
}

/** 用户拖完一张跟着的卡片：离原来的位置够远才算拖走 */
export function draggedAway(slot: Point, now: Point): boolean {
  return Math.hypot(now.x - slot.x, now.y - slot.y) > UNDOCK_DISTANCE;
}

/** 用户拖完一张自己放的卡片：贴到宠物旁边就重新跟着 */
export function droppedNearPet(card: Rect, pet: Rect): boolean {
  return rectDistance(card, pet) <= REDOCK_DISTANCE;
}
