// 应用级偏好：安静模式、安静时是否用系统通知、开机启动提示、每日简报、头顶气泡、眼睛跟随、快速记录快捷键、桌面卡片。
// 存在 app_settings；不依赖 Electron。

import { z } from 'zod';
import { DEFAULT_DESK_CARDS } from '../../shared/contracts/countdowns';
import type { AppSettings } from '../storage/app-settings';

export const DEFAULT_SHORTCUT = 'Control+Alt+Space';

export const DeskCardSchema = z.object({
  enabled: z.boolean(),
  onTop: z.boolean(),
  // 旧版本存的值没有这两项
  docked: z.boolean().default(true),
  pinnedOpen: z.boolean().default(false),
});

const PrefsSchema = z.object({
  quietMode: z.boolean().catch(false),
  /** 安静、隐藏或全屏时，提醒是否另发系统通知（默认关闭） */
  notifyWhenQuiet: z.boolean().catch(false),
  /** 首次创建提醒时的开机启动提示，用户选了“不再提示” */
  startupPromptDismissed: z.boolean().catch(false),
  /** 每日简报：popup 弹出气泡；inbox 只进信箱；off 关闭 */
  briefMode: z.enum(['popup', 'inbox', 'off']).catch('popup'),
  /** 头顶气泡 */
  headBubble: z.boolean().catch(true),
  /** 眼睛跟随鼠标 */
  eyeFollow: z.boolean().catch(true),
  /** 快速记录的全局快捷键；null 表示关闭 */
  quickShortcut: z.string().max(60).nullable().catch(DEFAULT_SHORTCUT),
  /** 桌面卡片：每张是否显示、是否置顶（默认都不显示） */
  deskCards: z
    .object({
      countdown: DeskCardSchema.catch(DEFAULT_DESK_CARDS.countdown),
      plan: DeskCardSchema.catch(DEFAULT_DESK_CARDS.plan),
      papers: DeskCardSchema.catch(DEFAULT_DESK_CARDS.papers),
    })
    .catch(DEFAULT_DESK_CARDS),
});

export type AppPrefsValue = z.output<typeof PrefsSchema>;

const DEFAULTS: AppPrefsValue = {
  quietMode: false,
  notifyWhenQuiet: false,
  startupPromptDismissed: false,
  briefMode: 'popup',
  headBubble: true,
  eyeFollow: true,
  quickShortcut: DEFAULT_SHORTCUT,
  deskCards: DEFAULT_DESK_CARDS,
};
const KEY = 'app.prefs';

export class AppPrefs {
  private current: AppPrefsValue;
  private readonly listeners = new Set<(next: AppPrefsValue, previous: AppPrefsValue) => void>();

  constructor(private readonly settings: AppSettings) {
    this.current = { ...DEFAULTS, ...(settings.get(KEY, PrefsSchema.partial()) ?? {}) };
  }

  get value(): AppPrefsValue {
    return this.current;
  }

  update(patch: Partial<AppPrefsValue>): void {
    const previous = this.current;
    const next = { ...previous, ...PrefsSchema.partial().parse(patch) };
    if (JSON.stringify(next) === JSON.stringify(previous)) return;
    this.current = next;
    this.settings.set(KEY, next);
    for (const listener of this.listeners) listener(next, previous);
  }

  onChange(listener: (next: AppPrefsValue, previous: AppPrefsValue) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
