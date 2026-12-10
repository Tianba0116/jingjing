import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SpeechMessage } from '../../shared/contracts/speech-ipc';
import './speech.css';

/** 气泡四周留给阴影和尖角的空白，和 speech.css 里 #root 的内边距一致 */
const ROOM = { x: 20, y: 20 };

function Speech() {
  const [message, setMessage] = useState<SpeechMessage | null>(null);
  const [key, setKey] = useState(0);
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(
    () =>
      window.speech.onShow((next) => {
        setMessage(next);
        setKey((k) => k + 1);
      }),
    [],
  );

  // 按内容决定气泡大小，再让窗口跟着变。
  // 不能用 getBoundingClientRect 量气泡：弹出动画开头是缩小的，量出来偏小，窗口跟着变窄，
  // 下一句在窄窗口里排版又更窄，几次之后就成了一个字一行。这里量不受变换影响的尺寸，
  // 气泡宽度也不受当前窗口宽度限制（见 speech.css 的 width: max-content）。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.width = '';
    // 多行时按最长的一行收窄，两边不留空白（行已经由 text-wrap: balance 排匀）
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [...range.getClientRects()];
    const scale = el.getBoundingClientRect().width / el.offsetWidth || 1;
    const tops = new Set(lines.map((r) => Math.round(r.top)));
    if (tops.size > 1) {
      const lefts = Math.min(...lines.map((r) => r.left));
      const rights = Math.max(...lines.map((r) => r.right));
      const style = getComputedStyle(el);
      const chrome =
        parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
      el.style.width = `${Math.ceil((rights - lefts) / scale + chrome + 1)}px`;
    }
    window.speech.resize({ width: el.offsetWidth + ROOM.x, height: el.offsetHeight + ROOM.y });
  }, [message, key]);

  if (!message) return null;
  return (
    <button
      key={key}
      ref={ref}
      type="button"
      className={`speech speech-${message.kind}`}
      aria-label={message.kind === 'reply' ? `宠物说：${message.text}。点开对话` : message.kind === 'reading' ? `宠物说：${message.text}。点开看看` : `宠物说：${message.text}`}
      onClick={() => window.speech.click()}
    >
      {message.text}
      {message.truncated && <span className="speech-more">…点开看完整</span>}
    </button>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Speech />
    </StrictMode>,
  );
}
