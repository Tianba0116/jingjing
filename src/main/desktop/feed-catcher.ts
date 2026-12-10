// 接住拖到宠物身上的东西。
// 宠物窗口除了角色本身都是点击穿透的，Windows 不会把拖放交给穿透的窗口。
// 主进程已经为眼睛跟随定时读取鼠标位置，这里再结合鼠标主键的状态判断：
// 主键按着、鼠标在宠物窗口范围内、而且这次按下不是从宠物身上开始的（是从别处拖过来的），
// 就临时取消穿透，让宠物窗口接收拖放；松手或离开后恢复。
// 只是路过、或者拖动宠物本身时不受影响。

export interface CatchInput {
  /** 鼠标主键此刻是否按着 */
  buttonDown: boolean;
  /** 鼠标是否在宠物窗口范围内 */
  cursorInside: boolean;
  /** 渲染层报告指针正停在角色上（按下会落在宠物身上） */
  overPet: boolean;
  /** 正在拖动宠物本身 */
  draggingPet: boolean;
}

export interface CatchState {
  /** 这次按下从哪里开始：none 没按着；pet 从宠物身上；elsewhere 从别处 */
  pressOrigin: 'none' | 'pet' | 'elsewhere';
  /** 正在接收：宠物窗口临时不穿透 */
  catching: boolean;
}

export const IDLE_CATCH: CatchState = { pressOrigin: 'none', catching: false };

/** 每次读取鼠标后调用；第一次看到主键按下时记住按下的位置 */
export function nextCatchState(prev: CatchState, input: CatchInput): CatchState {
  if (!input.buttonDown) return IDLE_CATCH;
  const pressOrigin = prev.pressOrigin === 'none' ? (input.overPet || input.draggingPet ? 'pet' : 'elsewhere') : prev.pressOrigin;
  return { pressOrigin, catching: pressOrigin === 'elsewhere' && input.cursorInside && !input.draggingPet };
}

/** 点是否在矩形内（含边界） */
export function inside(rect: { x: number; y: number; width: number; height: number }, p: { x: number; y: number }): boolean {
  return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
}
