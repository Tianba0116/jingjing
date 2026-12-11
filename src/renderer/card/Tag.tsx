// 跟着宠物时折起来的小签：一个按钮，点开整张卡片。

import type { DeskTag } from '../../shared/desk-tags';
import { Icon, type IconName } from '../home/icons';

export interface TagProps {
  icon: IconName;
  title: string;
  onOpen(): void;
}

export function TagButton({ icon, title, tag, onOpen }: TagProps & { tag: DeskTag | null }) {
  const shown = tag ?? { text: title, tone: 'calm' as const, label: title };
  return (
    <button type="button" className="desk-tag" data-tone={shown.tone} title={`${title}：${shown.label}（右键设置）`} aria-label={`${title}：${shown.label}。点开看看`} onClick={onOpen}>
      <span className="tag-chip" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="tag-text">{shown.text}</span>
    </button>
  );
}
