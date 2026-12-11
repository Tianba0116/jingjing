// 桌面卡片窗口的沙箱 preload：只暴露卡片用得到的命令、查询和几个窗口操作。

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { CardIpc, type CardBridge, type CardInfo } from '../shared/contracts/card-ipc';
import type { DataTopic } from '../shared/contracts/command';

const card: CardBridge = {
  command: (name, input, operationId) => ipcRenderer.invoke(CardIpc.command, name, input, operationId),
  query: (name, input) => ipcRenderer.invoke(CardIpc.query, name, input),
  onChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, topics: DataTopic[]): void => listener(topics);
    ipcRenderer.on(CardIpc.changed, handler);
    return () => ipcRenderer.removeListener(CardIpc.changed, handler);
  },
  info: () => ipcRenderer.invoke(CardIpc.info),
  onInfo: (listener) => {
    const handler = (_event: IpcRendererEvent, info: CardInfo): void => listener(info);
    ipcRenderer.on(CardIpc.infoChanged, handler);
    return () => ipcRenderer.removeListener(CardIpc.infoChanged, handler);
  },
  setOnTop: (onTop) => ipcRenderer.send(CardIpc.setOnTop, onTop),
  setPinnedOpen: (pinnedOpen) => ipcRenderer.send(CardIpc.setPinnedOpen, pinnedOpen),
  close: () => ipcRenderer.send(CardIpc.close),
  resize: (size) => ipcRenderer.send(CardIpc.resize, size),
  openNest: (target) => ipcRenderer.send(CardIpc.openNest, target),
  openPaper: (arxivId, pdf) => ipcRenderer.send(CardIpc.openPaper, { arxivId, pdf }),
  openSettings: () => ipcRenderer.send(CardIpc.openSettings),
  onExpand: (listener) => {
    const handler = (): void => listener();
    ipcRenderer.on(CardIpc.expand, handler);
    return () => ipcRenderer.removeListener(CardIpc.expand, handler);
  },
};

contextBridge.exposeInMainWorld('card', card);
