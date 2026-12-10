// 头顶气泡窗口的沙箱 preload。

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { SpeechIpc, type SpeechBridge, type SpeechMessage } from '../shared/contracts/speech-ipc';

const speech: SpeechBridge = {
  onShow: (listener) => {
    const handler = (_event: IpcRendererEvent, message: SpeechMessage): void => listener(message);
    ipcRenderer.on(SpeechIpc.show, handler);
    return () => ipcRenderer.removeListener(SpeechIpc.show, handler);
  },
  resize: (size) => ipcRenderer.send(SpeechIpc.resize, size),
  click: () => ipcRenderer.send(SpeechIpc.click),
};

contextBridge.exposeInMainWorld('speech', speech);
