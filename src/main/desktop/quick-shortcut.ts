// 快速记录的全局快捷键。默认快捷键被其他程序占用时，自动改用下一个能注册的备选，
// 并如实告诉用户实际生效的是哪个；用户自己选的快捷键注册失败时不替换，只提示。
// 改用的备选不写回偏好：下次启动仍先试默认的，占用解除后就恢复默认。

export interface ShortcutState {
  /** 实际生效的快捷键；null 表示关闭或都没注册成功 */
  active: string | null;
  registered: boolean;
  /** 默认快捷键被占用、改用了备选时，记下原来的那个 */
  fallbackFrom: string | null;
}

export function registerQuickShortcut(
  configured: string | null,
  defaultShortcut: string,
  fallbacks: readonly string[],
  register: (accelerator: string) => boolean,
): ShortcutState {
  if (!configured) return { active: null, registered: false, fallbackFrom: null };
  const tryRegister = (accelerator: string): boolean => {
    try {
      return register(accelerator);
    } catch {
      return false;
    }
  };
  if (tryRegister(configured)) return { active: configured, registered: true, fallbackFrom: null };
  if (configured !== defaultShortcut) return { active: configured, registered: false, fallbackFrom: null };
  for (const candidate of fallbacks) {
    if (candidate === configured) continue;
    if (tryRegister(candidate)) return { active: candidate, registered: true, fallbackFrom: configured };
  }
  return { active: configured, registered: false, fallbackFrom: null };
}

/** 菜单和设置里显示的写法：Control+Alt+Space → Ctrl + Alt + 空格 */
export function shortcutLabel(accelerator: string): string {
  return accelerator.replace('Control', 'Ctrl').split('+').join(' + ').replace('Space', '空格');
}
