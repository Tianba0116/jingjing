// 健康提醒的数据约定。只放类型和常量。

export const HEALTH_KINDS = ['water', 'move', 'eyes'] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];

export const HEALTH_LABELS: Record<HealthKind, string> = {
  water: '喝口水吧',
  move: '起来活动一下吧',
  eyes: '看看远处，让眼睛休息一下',
};

export const HEALTH_NAMES: Record<HealthKind, string> = {
  water: '喝水',
  move: '起来活动',
  eyes: '远眺护眼',
};

export interface HealthDto {
  kind: HealthKind;
  label: string;
  enabled: boolean;
  everyMinutes: number;
  /** 生效时段（分钟数） */
  windowStart: number;
  windowEnd: number;
  weekdaysOnly: boolean;
  nextAt: number | null;
  ruleText: string | null;
}
