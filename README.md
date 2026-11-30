# Focus-Line · 晾衣绳专注便签

一条只挂三件事的温柔晾衣绳。它把「今天最重要的事」变成三张可以摸到的和纸便签，用一根弯曲的麻绳、三枚木质夹子和一点真实的重力感，替人类与 AI 智能体守住同一个边界：

> 晾衣绳最多同时挂 3 张专注便签。满了，就不要再加新待办，先完成眼前的事。

## 你会看到什么

- **顶部边缘触发**：鼠标在屏幕顶部中央停留 95ms，晾衣绳会从边缘轻轻放下；离开后延迟 420ms 收起。屏幕四角与窗口按钮附近不会误触发。
- **只挂三张**：第 4 张会被 `409 CLOTHESLINE_FULL` 拒绝，并返回完整的语音/智能体提醒。
- **手写便签**：空位可以直接写字，`Enter` 挂上，`Esc` 收起。
- **完成与取下**：`✓ 完成` 会播放 420ms 的解夹飘落动画；`×` 安静地取下。
- **系统托盘**：查看数量、拉下晾衣绳、固定展开、显示/隐藏顶部提示线、打开浏览器预览、复制 API 地址、退出。
- **与智能体协作**：Anti-Gravity 通过 MCP 接入，Moss 等语音智能体通过本地 HTTP API 接入。接入方法见 [INTEGRATION.md](./INTEGRATION.md)。
- **浏览器预览工作室**：无需 Electron 也能完整看到并测试这套界面。

## 设计气质

**Sunlit Washi Stationery / Warm Linen Atelier**

- 弯曲的手编麻绳：暖麻底色、虚线编织高光、极轻的环境阴影与黄铜壁环。
- 三枚手绘木质夹子：山毛榉渐变、木纹、内倒角、哑光枪灰弹簧，正好夹在纸的受力点上。
- 三张暖色和纸：奶油、鼠尾草、杏子三种纸色，带纸纹、夹口阴影、体积投影与微微翘起的下角。
- 真实物理感：绳子的下垂由弹簧驱动（便签越多，垂得越深）；每张便签有阻尼摆动、各自不同的静止倾角，以及 ±0.4° 的窗户微风。
- 安静到接近不存在的交互：静止时只有纸和木；鼠标靠近才浮出 `✓ 完成` 与 `×`。
- 满额时不是刺眼的报错，而是一颗赤陶色圆点、一条磨砂亚麻提醒，以及三张纸一起轻轻晃动的默契。
- 无外部图片、无 CDN 字体、无运行时 UI 框架。托盘图标也是用纯 JS + `zlib` 画出来的 32×32 PNG。

## 快速开始

环境：Node.js 20+，Windows 10/11（Electron 35）。

```powershell
npm install
npm start
```

或者直接双击：

- `start.bat`：带控制台启动，便于看日志。
- `start-silent.vbs`：无控制台静默启动，适合双击或放进 `shell:startup`。

窗口是透明的、无边框、置顶、点击穿透的。启动后桌面顶部会出现一条极细的亚麻色提示线（可在托盘关闭）。把鼠标移到屏幕顶部中央停留一下，晾衣绳就会放下。

## 浏览器预览

启动桌面应用或单独启动 API 后访问：

```text
http://127.0.0.1:17373/preview
```

预览页会自动铺上暖阳工作室桌面，并显示底部 **Preview Studio Bar**：

- `收起 / 放下晾衣绳`
- `模拟 Moss 添加便签`
- `模拟 Anti-Gravity 添加便签`
- `测试满额拦截 (第 4 张)`：真实调用 API，展示 `spokenText` / `agentMessage` 与完整 JSON。
- `刷新状态`

在普通浏览器里打开 `/` 也会进入相同的预览模式；只有 Electron 内才会是 100% 透明、点击穿透的桌面浮层。

## 快捷键与小动作

| 操作 | 行为 |
| --- | --- |
| 顶部中央停留 95ms | 放下晾衣绳 |
| 按住展开的麻绳拖到另一块屏幕，松开鼠标 | 晾衣绳贴到该屏幕顶部中央，重启后仍在这里。拔掉该屏幕时暂用主屏幕。 |
| 鼠标离开可交互区域 420ms | 收起（固定/输入中除外） |
| 点击空位 | 打开手写便签 |
| `Enter` | 挂上便签 |
| `Esc` | 收起手写便签 |
| 托盘左键 | 放下 / 收起 |
| 第二实例启动 | 让已存在的窗口短暂展示，不会开第二个窗口 |

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FOCUS_LINE_PORT` | `17373` | 本地 HTTP + SSE 端口；Electron、CLI、MCP 共用 |
| `FOCUS_LINE_DATA_DIR` | `<项目>/data` | 便签与完成历史的存放目录 |

## 数据与 API

数据文件：

```text
data/notes.json     # 当前最多 3 张便签
data/history.json   # 最近 100 条完成记录
```

常用接口：

```text
GET    /api/notes
POST   /api/notes
PATCH  /api/notes/:idOrSlot
POST   /api/notes/:idOrSlot/complete
DELETE /api/notes/:idOrSlot
GET    /api/guard
GET    /api/schema
GET    /api/events              # SSE
POST   /api/ui/peek             # 触发展示
GET    /preview
GET    /renderer/*
```

`POST /api/notes` 在满 3 张时返回 HTTP `409`，错误码为 `CLOTHESLINE_FULL`，响应内包含 `reminder.agentMessage`、`reminder.spokenText` 和 `reminder.uiToast`，供文本智能体与语音智能体直接使用。完整的调用示例、MCP 配置与 409 契约见 [INTEGRATION.md](./INTEGRATION.md)。

## 架构

```text
src/
├─ core/
│  ├─ store.mjs          # FocusStore、3 张上限、持久化与并发互斥
│  └─ messages.mjs       # 统一的温柔提醒文案（agent / voice / UI）
├─ server/
│  ├─ api.mjs            # 无依赖 HTTP + SSE + 静态渲染页
│  └─ start-api.mjs      # 独立启动 API
├─ electron/
│  ├─ main.cjs           # 透明置顶窗、边缘触发、托盘、自动 peek、清理
│  └─ preload.cjs        # contextBridge 白名单桥
├─ renderer/
│  ├─ index.html         # 同一份页面，服务 /、/preview、overlay
│  ├─ styles.css         # 和纸、麻绳、木夹、工作室预览
│  └─ app.js             # 弹簧/阻尼物理、SVG 绳与夹子、SSE、手写便签
├─ mcp/
│  └─ server.mjs         # JSON-RPC over stdio 的 6 个 Focus-Line 工具
bin/
└─ focus-line.mjs        # 命令行工具（在线优先，离线回退）
```

Electron 主进程通过动态 `import()` 载入 Pass 1 的 ESM 核心与 API，不改动核心的 14 项测试契约。

### 进程与边界

- `FocusStore` 用内部 Promise 链串行化所有变更，并发添加也不会超过 3 张。
- Electron 在端口被占用时会打印清晰警告，并直接连接已有的 `http://127.0.0.1:17373` 服务，不终止 UI。
- 透明窗默认 click-through；只有鼠标经过便签、空位、手写输入或顶部提示线时，渲染进程才通过 IPC 打开交互。输入时才调用 `win.focus()`。
- 主进程与渲染进程都会监听事件：主进程订阅 `store` 的 `note_added` / `limit_rejected` / `note_completed`，渲染进程通过 SSE 接收同一事件并在必要时补发 `overlay:peek`，避免端口由外部服务占有时漏掉展示。
- 关闭时清理轮询器、展示计时、SSE、`requestAnimationFrame`、托盘与本地 API。

## 开发与测试

```powershell
npm test        # Pass 1 的 store / HTTP / SSE / CLI / MCP 测试
npm run api     # 仅启动 API
npm run cli -- list
npm run mcp     # stdio MCP server
```

## License

MIT
