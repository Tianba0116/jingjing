// 小窝内部的跳转：切换页面、打开右侧的面板（查看一条记录，或新建一条，或加 / 改论文的关注）。各页通过这个上下文跳转，不直接改 App 的状态。

import { createContext, useContext } from 'react';
import type { NestCreate, NestPage } from '../../shared/nest-layout';

export type NestDetail =
  | { kind: 'task' | 'reminder' | 'countdown'; id: string }
  | { kind: 'new'; what: NestCreate }
  /** 加一个关注（id 为 null）或改一个关注 */
  | { kind: 'watch'; id: string | null };

export interface NestNav {
  go(page: NestPage, focusId?: string): void;
  openDetail(detail: NestDetail): void;
}

export const NestNavContext = createContext<NestNav | null>(null);

export function useNestNav(): NestNav {
  const nav = useContext(NestNavContext);
  if (!nav) throw new Error('NestNavContext missing');
  return nav;
}
