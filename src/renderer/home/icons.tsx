// 小窝里用到的线性图标：统一 1.6 粗细、圆角端点，颜色跟随文字。

const PATHS = {
  today: 'M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  plan: 'M4 6h16v14H4zM4 10h16M8 3v5M16 3v5M8 14h3M8 17h6',
  library: 'M5 4h5v16H5zM10 4h4v16h-4zM14.5 5.2l3.9-1 4 15.4-3.9 1z',
  her: 'M3 13c2-5 7-7 11-6 3 .8 5 3 6 5-2-.6-3.4 0-4 1.6.8 2.6-1.6 5.4-6 5.4-4 0-6.2-2-7-6zM16 6c.4-1.6 1.6-2.6 3-3M9.5 12.5h.01',
  spark: 'M12 3l1.8 4.7 4.7 1.8-4.7 1.8L12 16l-1.8-4.7-4.7-1.8 4.7-1.8zM18 15l.8 2.2 2.2.8-2.2.8L18 21l-.8-2.2-2.2-.8 2.2-.8z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
  chat: 'M4 5h16v11H9l-5 4z',
  note: 'M6 3h9l4 4v14H6zM15 3v4h4M9 12h7M9 16h5',
  task: 'M5 5h14v14H5zM8.5 12l2.5 2.5 4.5-5',
  topic: 'M12 3l2.5 5 5.5.8-4 3.9.9 5.5-4.9-2.6-4.9 2.6.9-5.5-4-3.9 5.5-.8z',
  book: 'M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14c-3-1-6-1-8 1-2-2-5-2-8-1zM12 6v14',
  star: 'M12 4l2.3 4.7 5.2.7-3.8 3.6.9 5.1L12 15.7 7.4 18.1l.9-5.1-3.8-3.6 5.2-.7z',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  flag: 'M6 21V4M6 4h11l-2 4 2 4H6',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v8',
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  papers: 'M8 3h8l4 4v12H8zM16 3v4h4M5 6v15h11M11 11h6M11 14h6',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  refresh: 'M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5',
  chevronLeft: 'M15 5l-7 7 7 7',
  chevronRight: 'M9 5l7 7-7 7',
  hourglass: 'M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9',
  pause: 'M9 6v12M15 6v12',
  play: 'M8 5l11 7-11 7z',
  stop: 'M7 7h10v10H7z',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg className={`icon${className ? ` ${className}` : ''}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}
