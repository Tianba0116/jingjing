// 应用图标：托盘、窗口标题栏、任务栏和系统通知都用同一个 ico。
// 文件放在 asar 外面（打包时复制到 resources），系统按显示尺寸挑 ico 里对应的那一张。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';

let cached: string | null | undefined;

/** 图标文件的路径；找不到时返回 undefined，调用方退回系统默认图标 */
export function appIconPath(): string | undefined {
  if (cached === undefined) {
    const path = app.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(app.getAppPath(), 'build', 'icon.ico');
    cached = existsSync(path) ? path : null;
  }
  return cached ?? undefined;
}
