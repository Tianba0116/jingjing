import { describe, expect, it } from 'vitest';

import type { NestView } from '../../src/shared/contracts/nest-ipc';
import { areaOfPage, looksLikeRequest, NEST_AREAS, placeOfView, timeBucketOf } from '../../src/shared/nest-layout';

const local = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();

describe('小窝的页面结构', () => {
  it('旧的页面名都能落到某个入口的某一页上', () => {
    const views: NestView[] = ['inbox', 'reminders', 'focus', 'notes', 'tasks', 'topics', 'recycle', 'settings', 'reading', 'papers', 'favorites'];
    for (const view of views) {
      const place = placeOfView(view);
      const area = NEST_AREAS.find((a) => a.id === place.area);
      expect(area?.pages.some((p) => p.id === place.page), view).toBe(true);
      expect(areaOfPage(place.page)).toBe(place.area);
    }
  });

  it('按用途归到四个入口', () => {
    expect(placeOfView('inbox').area).toBe('today');
    expect(placeOfView('reminders')).toEqual({ area: 'plan', page: 'timeline' });
    expect(placeOfView('tasks')).toEqual({ area: 'plan', page: 'timeline' });
    expect(placeOfView('topics').area).toBe('plan');
    expect(placeOfView('papers')).toEqual({ area: 'papers', page: 'papers' });
    expect(placeOfView('settings').area).toBe('settings');
    expect(placeOfView('recycle').area).toBe('settings');
  });

  it('每个入口最多四个子页；只有安排和资料能新建', () => {
    for (const area of NEST_AREAS) expect(area.pages.length).toBeLessThanOrEqual(4);
    expect(NEST_AREAS.filter((a) => a.create.length > 0).map((a) => a.id)).toEqual(['plan', 'library']);
  });
});

describe('按时间分组', () => {
  // 2026-12-10 是周四
  const now = local(2026, 12, 10, 17, 50);

  it('没定时间、已过期、今天、明天', () => {
    expect(timeBucketOf(null, now)).toBe('none');
    expect(timeBucketOf(local(2026, 12, 10, 9), now)).toBe('overdue');
    expect(timeBucketOf(local(2026, 12, 10, 23, 59), now)).toBe('today');
    expect(timeBucketOf(local(2026, 12, 11, 0), now)).toBe('tomorrow');
  });

  it('这周到周日为止，下周一起算以后', () => {
    expect(timeBucketOf(local(2026, 12, 13, 22), now)).toBe('week');
    expect(timeBucketOf(local(2026, 12, 14, 0), now)).toBe('later');
  });

  it('周日时“明天”已经是下周', () => {
    const sunday = local(2026, 12, 13, 10);
    expect(timeBucketOf(local(2026, 12, 14, 9), sunday)).toBe('tomorrow');
    expect(timeBucketOf(local(2026, 12, 15, 9), sunday)).toBe('later');
  });
});

describe('输入框回车的默认去向', () => {
  it('像请求或问题的句子交给她', () => {
    expect(looksLikeRequest('明天三点提醒我改简历')).toBe(true);
    expect(looksLikeRequest('把那条笔记删了')).toBe(true);
    expect(looksLikeRequest('我明天有哪些提醒')).toBe(true);
    expect(looksLikeRequest('RAG 是什么')).toBe(true);
  });

  it('几个关键词默认打开找到的记录', () => {
    expect(looksLikeRequest('简历')).toBe(false);
    expect(looksLikeRequest('RAG 论文')).toBe(false);
    expect(looksLikeRequest('  ')).toBe(false);
  });
});
