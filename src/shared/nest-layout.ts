// 小窝的页面结构：按用途分五个入口，加左下角的设置；不按数据表分。
// 每个功能的设置放在它自己的页面里（论文的在论文页、主动陪伴在“她”），设置页只放整个应用的。
// 主进程和其他窗口仍然用旧的页面名（NestView）跳转，这里统一换算成入口和页面。

import type { NestView } from './contracts/nest-ipc';

export type NestArea = 'today' | 'plan' | 'library' | 'papers' | 'her' | 'settings';

export type NestPage =
  | 'overview'
  | 'inbox'
  | 'focus'
  | 'timeline'
  | 'topics'
  | 'notes'
  | 'reading'
  | 'papers'
  | 'favorites'
  | 'about'
  | 'settings'
  | 'recycle';

export interface NestPlace {
  area: NestArea;
  page: NestPage;
}

/** 右上角“新建”能建的东西；表单在右侧面板里打开 */
export type NestCreate = 'task' | 'reminder' | 'countdown' | 'note';

// 子页只是同一类东西的不同看法，不按数据种类再拆
export const NEST_AREAS: ReadonlyArray<{
  id: NestArea;
  label: string;
  hint: string;
  pages: ReadonlyArray<{ id: NestPage; label: string; hint: string }>;
  create: ReadonlyArray<{ id: NestCreate; label: string }>;
  /** 放在左栏底部（设置） */
  bottom?: boolean;
}> = [
  {
    id: 'today',
    label: '今天',
    hint: '现在要处理什么',
    pages: [
      { id: 'overview', label: '概览', hint: '要你看一下的、今天的提醒和待办' },
      { id: 'inbox', label: '信箱', hint: '到点的提醒、约好的跟进和读完的资料都留在这里；关掉气泡不会删除' },
      { id: 'focus', label: '专注', hint: '按真实时间计时；专注时提醒只进信箱，不弹气泡' },
    ],
    create: [],
  },
  {
    id: 'plan',
    label: '安排',
    hint: '手上的事和时间',
    pages: [
      { id: 'timeline', label: '按时间', hint: '待办和提醒排在一起，点一条在右边查看和修改' },
      { id: 'topics', label: '按事项', hint: '一件在忙的事：进展、相关的待办和约好的跟进' },
    ],
    create: [
      { id: 'task', label: '待办' },
      { id: 'reminder', label: '提醒' },
      { id: 'countdown', label: '倒数日' },
    ],
  },
  {
    id: 'library',
    label: '资料',
    hint: '记下的和读过的',
    pages: [
      { id: 'notes', label: '笔记', hint: '随手记下的想法；删除后在回收站保留 7 天' },
      { id: 'reading', label: '阅读', hint: '喂给她读的文章、文件和论文' },
      { id: 'favorites', label: '收藏', hint: '收藏的论文、要点、文字和链接' },
    ],
    create: [{ id: 'note', label: '笔记' }],
  },
  {
    id: 'papers',
    label: '论文',
    hint: '关注的 arXiv 领域每天的新论文',
    pages: [{ id: 'papers', label: '论文', hint: '关注的 arXiv 领域每天的新论文' }],
    create: [],
  },
  {
    id: 'her',
    label: '她',
    hint: '她惦记的事、怎么叫你、她记得的事',
    pages: [{ id: 'about', label: '她', hint: '她惦记着你的哪些事、怎么叫你、怎么说话、多主动找你，以及她记得的事' }],
    create: [],
  },
  {
    id: 'settings',
    label: '设置',
    hint: '模型服务、日常、桌面卡片、数据和回收站',
    pages: [
      { id: 'settings', label: '设置', hint: '整个应用的设置；论文、阅读、主动陪伴的设置在它们自己的页面里' },
      { id: 'recycle', label: '回收站', hint: '删除的笔记和待办保留 7 天' },
    ],
    create: [],
    bottom: true,
  },
];

export const DEFAULT_PLACE: NestPlace = { area: 'today', page: 'overview' };

// 主进程、托盘和对话卡片仍在用旧的页面名；提醒和待办都并进了“按时间”
const VIEW_PLACES: Record<NestView, NestPlace> = {
  inbox: { area: 'today', page: 'inbox' },
  focus: { area: 'today', page: 'focus' },
  reminders: { area: 'plan', page: 'timeline' },
  tasks: { area: 'plan', page: 'timeline' },
  topics: { area: 'plan', page: 'topics' },
  notes: { area: 'library', page: 'notes' },
  reading: { area: 'library', page: 'reading' },
  papers: { area: 'papers', page: 'papers' },
  favorites: { area: 'library', page: 'favorites' },
  settings: { area: 'settings', page: 'settings' },
  recycle: { area: 'settings', page: 'recycle' },
};

export function placeOfView(view: NestView): NestPlace {
  return VIEW_PLACES[view] ?? DEFAULT_PLACE;
}

export function areaOfPage(page: NestPage): NestArea {
  return NEST_AREAS.find((a) => a.pages.some((p) => p.id === page))?.id ?? 'today';
}

/** 按时段打招呼 */
export function greetingOf(now: number): string {
  const hour = new Date(now).getHours();
  return hour < 5 ? '夜深啦' : hour < 11 ? '早上好呀' : hour < 13 ? '中午好呀' : hour < 18 ? '下午好呀' : '晚上好呀';
}

export type TimeBucket = 'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none';

export const TIME_BUCKETS: ReadonlyArray<{ id: TimeBucket; label: string }> = [
  { id: 'overdue', label: '已过期' },
  { id: 'today', label: '今天' },
  { id: 'tomorrow', label: '明天' },
  { id: 'week', label: '这周' },
  { id: 'later', label: '以后' },
  { id: 'none', label: '没定时间' },
];

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addDays(dayStart: number, days: number): number {
  const d = new Date(dayStart);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/** 按本地日历分组；“这周”到本周日为止（周一为一周的第一天） */
export function timeBucketOf(dueAt: number | null, now: number): TimeBucket {
  if (dueAt === null) return 'none';
  if (dueAt < now) return 'overdue';
  const today = startOfDay(now);
  const tomorrow = addDays(today, 1);
  if (dueAt < tomorrow) return 'today';
  if (dueAt < addDays(today, 2)) return 'tomorrow';
  const weekday = (new Date(today).getDay() + 6) % 7;
  if (dueAt < addDays(today, 7 - weekday)) return 'week';
  return 'later';
}

export function isSameLocalDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

// 像是要她做事或问她的话：回车默认交给她；其余（多半是几个关键词）默认打开第一条结果
const REQUEST_WORDS =
  /提醒|记一下|记住|帮我|推迟|提前|改到|改成|延后|明天|后天|下周|今晚|晚上|上午|下午|点钟|\d+\s*点|完成了|做完|删掉|删了|取消|忘掉|忘了|总结|有哪些|有什么|是什么|怎么|为什么|吗[?？]?$|[?？]$/;

export function looksLikeRequest(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return REQUEST_WORDS.test(t) || [...t].length > 14;
}
