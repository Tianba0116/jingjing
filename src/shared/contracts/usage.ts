// 模型用量与花费的数据约定。只放类型和常量。

/** chat 对话；quick 快速记录；test 测试连接；review 每周回顾的宠物总结 */
export type UsageSource = 'chat' | 'quick' | 'test' | 'review' | 'reading' | 'proactive';

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  requests: number;
  /** 其中有估算值（服务没有返回用量） */
  estimated: boolean;
}

export interface UsageSettings {
  /** 每日上限（token）；null 表示不设 */
  dailyLimitTokens: number | null;
  /** 每百万 token 的单价（元），由用户按服务商价格填写；null 表示不估算花费 */
  priceInputPerM: number | null;
  priceOutputPerM: number | null;
}

export interface UsageSummary {
  today: UsageTotals;
  month: UsageTotals;
  settings: UsageSettings;
  /** 估算花费（元）；没填单价时为 null */
  costToday: number | null;
  costMonth: number | null;
  /** 今天已到上限 */
  limitReached: boolean;
  /** 今天临时放开了上限 */
  liftedToday: boolean;
}

export const DEFAULT_USAGE_SETTINGS: UsageSettings = { dailyLimitTokens: null, priceInputPerM: null, priceOutputPerM: null };
