import { describe, expect, it } from 'vitest';
import { DOCK_OVERLAP, dockLayout, draggedAway, droppedNearPet, rectDistance } from '../../src/main/desktop/desk-dock';

const area = { x: 0, y: 0, width: 1920, height: 1040 };

describe('卡片跟在宠物身边', () => {
  it('宠物在右下角：卡片放左边，从脚下往上叠', () => {
    const pet = { x: 1700, y: 800, width: 200, height: 220 };
    const layout = dockLayout(pet, [{ id: 'countdown', width: 180, height: 60 }, { id: 'plan', width: 200, height: 70 }], area);
    expect(layout.get('countdown')).toEqual({ x: 1700 + DOCK_OVERLAP - 180, y: 1020 - 130 });
    expect(layout.get('plan')).toEqual({ x: 1700 + DOCK_OVERLAP - 200, y: 1020 - 70 });
  });

  it('宠物在左边：卡片放右边', () => {
    const pet = { x: 40, y: 400, width: 200, height: 220 };
    const layout = dockLayout(pet, [{ id: 'plan', width: 200, height: 70 }], area);
    expect(layout.get('plan')?.x).toBe(240 - DOCK_OVERLAP);
  });

  it('宠物在顶上、卡片很高：整体挪进可用区，不跑到屏幕外', () => {
    const pet = { x: 900, y: 0, width: 200, height: 220 };
    const layout = dockLayout(pet, [{ id: 'countdown', width: 280, height: 400 }, { id: 'plan', width: 280, height: 300 }], area);
    expect(layout.get('countdown')?.y).toBe(0);
    expect(layout.get('plan')?.y).toBe(400);
  });

  it('多屏：按宠物所在显示器的可用区算', () => {
    const second = { x: 1920, y: 0, width: 1280, height: 1000 };
    const pet = { x: 3000, y: 780, width: 200, height: 220 };
    const layout = dockLayout(pet, [{ id: 'plan', width: 200, height: 70 }], second);
    const p = layout.get('plan')!;
    expect(p.x).toBeGreaterThanOrEqual(1920);
    expect(p.x + 200).toBeLessThanOrEqual(3200);
  });

  it('拖走、拖回的判断', () => {
    expect(draggedAway({ x: 100, y: 100 }, { x: 130, y: 120 })).toBe(false);
    expect(draggedAway({ x: 100, y: 100 }, { x: 300, y: 100 })).toBe(true);
    const pet = { x: 1000, y: 500, width: 200, height: 200 };
    expect(droppedNearPet({ x: 790, y: 520, width: 200, height: 80 }, pet)).toBe(true);
    expect(droppedNearPet({ x: 500, y: 520, width: 200, height: 80 }, pet)).toBe(false);
    expect(rectDistance({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 })).toBe(0);
  });
});
