// 沙箱 preload：只暴露宠物窗口需要的窄接口，不暴露 ipcRenderer 本身。

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { PetIpc, type PetBridge, type PetEvent } from '../shared/contracts/pet-ipc';

const petBridge: PetBridge = {
  ready: () => ipcRenderer.send(PetIpc.ready),
  dragStart: () => ipcRenderer.send(PetIpc.dragStart),
  dragEnd: () => ipcRenderer.send(PetIpc.dragEnd),
  setInteractive: (interactive) => ipcRenderer.send(PetIpc.setInteractive, interactive === true),
  openMenu: () => ipcRenderer.send(PetIpc.openMenu),
  touched: () => ipcRenderer.send(PetIpc.touched),
  reaction: (kind) => ipcRenderer.send(PetIpc.reaction, kind),
  feed: ({ files, uris, text }) => {
    // 只把路径交给主进程，文件内容由主进程读取（渲染层不读文件）
    const paths = files.flatMap((file) => {
      try {
        const path = webUtils.getPathForFile(file);
        return path ? [path] : [];
      } catch {
        return [];
      }
    });
    ipcRenderer.send(PetIpc.feed, { paths, uris, text });
  },
  onEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: PetEvent): void => listener(payload);
    ipcRenderer.on(PetIpc.event, handler);
    return () => ipcRenderer.removeListener(PetIpc.event, handler);
  },
};

contextBridge.exposeInMainWorld('petBridge', petBridge);
