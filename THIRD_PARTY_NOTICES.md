# 第三方组件与许可

鲸鲸 0.1.0 随应用发布的第三方代码如下；开发时使用、不随应用发布的工具（TypeScript、Vite、Vitest、electron-builder 等）不在此列。

| 组件 | 版本 | 许可 | 来源 | 用途 |
| --- | --- | --- | --- | --- |
| Electron | 45.4.1 | MIT | https://github.com/electron/electron | 桌面容器（含 Chromium、Node.js，许可见安装目录的 `LICENSE.electron.txt`、`LICENSES.chromium.html`） |
| React、React DOM | 19.3.1 | MIT | https://github.com/facebook/react | 小窝、对话、气泡、宠物窗口的界面 |
| scheduler | 0.28.0 | MIT | https://github.com/facebook/react | React 的依赖 |
| Zod | 4.6.7 | MIT | https://github.com/colinhacks/zod | IPC 和命令参数校验 |
| koffi | 3.3.7 | MIT | https://github.com/Koromix/koffi | 调用 Windows user32：识别外部全屏、读取鼠标按键（接住拖到宠物身上的东西） |
| pdfjs-dist | 6.5.438 | Apache-2.0 | https://github.com/mozilla/pdf.js | 读 PDF 的文字和页码（只读文字、不渲染；不包含它的可选原生依赖 @napi-rs/canvas） |
| @mozilla/readability | 0.6.0 | Apache-2.0 | https://github.com/mozilla/readability | 网页正文抽取 |
| linkedom | 0.18.15 | ISC | https://github.com/WebReflection/linkedom | 在主进程里解析网页 HTML，不执行脚本；以及它的依赖 htmlparser2、html-escaper、dom-serializer（MIT），css-select、css-what、domhandler、domutils、domelementtype、entities、nth-check（BSD-2-Clause），boolbase、uhyphen（ISC），cssomnom（Apache-2.0） |

## 美术、字体、音效

- 角色：由代码绘制的矢量图形，没有使用外部素材。
- 字体：使用系统字体（Segoe UI、微软雅黑），不随应用分发。
- 音效：没有。
- 图标：Electron 默认图标。

## 模型服务

应用不内置任何模型。用户自行配置的服务（DeepSeek、通义千问、Kimi、智谱、Ollama 等）按各自的服务条款使用。
