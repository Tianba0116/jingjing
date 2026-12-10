import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Chat } from './Chat';
import { QuickCapture } from './QuickCapture';
import './chat.css';

// 同一个页面两种用法：对话窗口；?mode=quick 是全局快捷键打开的快速记录
const quick = new URLSearchParams(window.location.search).get('mode') === 'quick';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<StrictMode>{quick ? <QuickCapture /> : <Chat />}</StrictMode>);
}
