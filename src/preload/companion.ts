// 小窝窗口的沙箱 preload：只暴露命名的命令、查询和订阅。

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { DataTopic } from '../shared/contracts/command';
import { NestIpc, type NestBridge, type NestOpenDetail, type NestView } from '../shared/contracts/nest-ipc';

const nest: NestBridge = {
  command: (name, input, operationId) => ipcRenderer.invoke(NestIpc.command, name, input, operationId),
  query: (name, input) => ipcRenderer.invoke(NestIpc.query, name, input),
  onChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, topics: DataTopic[]): void => listener(topics);
    ipcRenderer.on(NestIpc.changed, handler);
    return () => ipcRenderer.removeListener(NestIpc.changed, handler);
  },
  onNavigate: (listener) => {
    const handler = (_event: IpcRendererEvent, view: NestView): void => listener(view);
    ipcRenderer.on(NestIpc.navigate, handler);
    return () => ipcRenderer.removeListener(NestIpc.navigate, handler);
  },
  onOpenDetail: (listener) => {
    const handler = (_event: IpcRendererEvent, ref: NestOpenDetail): void => listener(ref);
    ipcRenderer.on(NestIpc.openDetail, handler);
    return () => ipcRenderer.removeListener(NestIpc.openDetail, handler);
  },
  system: (request) => ipcRenderer.invoke(NestIpc.system, request),
  model: (request) => ipcRenderer.invoke(NestIpc.model, request),
  openFollowUp: (inboxId) => ipcRenderer.invoke(NestIpc.followUp, inboxId),
  data: (request) => ipcRenderer.invoke(NestIpc.data, request),
  prefs: (request) => ipcRenderer.invoke(NestIpc.prefs, request),
  reading: (request) => ipcRenderer.invoke(NestIpc.reading, request),
  ask: (text, operationId) => ipcRenderer.invoke(NestIpc.ask, text, operationId),
  feedFiles: (files) => {
    const paths = files.flatMap((file) => {
      try {
        const path = webUtils.getPathForFile(file);
        return path ? [path] : [];
      } catch {
        return [];
      }
    });
    return ipcRenderer.invoke(NestIpc.reading, { action: 'feedPaths', paths });
  },
  onFocusReading: (listener) => {
    const handler = (_event: IpcRendererEvent, id: string): void => listener(id);
    ipcRenderer.on(NestIpc.focusReading, handler);
    return () => ipcRenderer.removeListener(NestIpc.focusReading, handler);
  },
};

contextBridge.exposeInMainWorld('nest', nest);
