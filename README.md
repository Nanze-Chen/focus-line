# Focus-Line · 晾衣绳专注便签

一条只挂三件事的温柔晾衣绳。它把「今天最重要的事」变成三张可以摸到的和纸便签，用一根弯曲的麻绳、三枚木质夹子和一点真实的重力感，替人类与 AI 智能体守住同一个边界：

> 晾衣绳最多同时挂 3 张专注便签。满了，就不要再加新待办，先完成眼前的事。

## 你会看到什么

- **顶部边缘触发**：鼠标在屏幕顶部中央停留 95ms，晾衣绳会从边缘轻轻放下；离开后延迟 420ms 收起。屏幕四角与窗口按钮附近不会误触发。
- **只挂三张**：第 4 张会被 `409 CLOTHESLINE_FULL` 拒绝，并返回完整的语音/智能体提醒。
- **手写便签**：空位可以直接写字，`Enter` 挂上，`Esc` 收起。
- **完成与取下**：`✓ 完成` 会播放 420ms 的解夹飘落动画；`×` 安静地取下。
- **木匣归袋**　点「＋ 牌袋」后，原有便签仍在本列「主脉 · 未入袋」。拖住标题移入同列牌袋，或点「袋」选择位置。拖回未入袋区即可移出。绳上便签保留原夹位。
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

环境：Node.js 22.12+，Windows 10/11 或 macOS（Electron 45）。

```powershell
npm install
npm start
```

或者直接双击：

- Windows：`start.bat`（带控制台）或 `start-silent.vbs`（无控制台静默启动，可放 `shell:startup`）。
- macOS：`chmod +x start-mac.command && ./start-mac.command`（后台静默常驻顶部菜单栏）。

窗口是透明的、无边框、置顶、点击穿透的。启动后桌面顶部会出现一条极细的亚麻色提示线（可在托盘关闭）。把鼠标移到屏幕顶部中央停留一下，晾衣绳就会放下。

## 可选的后台拆分

「拆细」默认就能手写，每行一个小步骤。不需要安装 AI 工具、注册账号或配置同步。浏览器预览也能手写。

- **已有 Codex**　桌面版打开「拆细」时会在已知安装位置检查命令行选项和登录状态。兼容且已登录才显示「让 Agent 帮我拆」。检查不会发送任务。更换客户端或登录后重新打开「拆细」即可。
- **发送与收起**　目标栏初始为空。只填写去敏目标，点「预览并发送」，在系统弹窗中再次确认。调用会使用现有模型额度。可以点「先收起」继续其他工作，原签会显示「拆分中」，有结果后点「查看建议」。不自动打开聊天窗口，也不自动改写原签。
- **保存与取消**　建议只在当前晾衣绳进程的界面内存中保留 30 分钟，重载或退出会丢失。点「采用建议」后可编辑，点「裁开」才写入。处理时点「取消拆分」会停止等待，已发出的请求可能已产生用量。
- **其他 Agent**　能调用 MCP 工具的客户端可参阅 [接入说明](INTEGRATION.md) 中的 focus_note_slice 和 focus_project_slice。它们是由 Agent 主动执行的写入操作，须先核对步骤和目标便签。仅接上 MCP 不会开启桌面端的模型调用。

后台使用支持临时运行的 Codex CLI，通过标准输入接收确认过的目标和固定要求。缺少临时运行或隔离参数时不降级到普通会话。系统不会自动安装软件、登录或申请权限。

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
| `FOCUS_LINE_SYNC_REMOTE` | `""` | 可选覆盖跨设备私有同步 Git 仓库 URL |
| `FOCUS_LINE_SYNC_INTERVAL_MS` | `60000` | 后台定时轮询同步间隔（毫秒） |
| `FOCUS_LINE_SYNC_DEBOUNCE_MS` | `2500` | 本地改动防抖自动同步延迟（毫秒） |

## 跨设备离线可用与私有 Git 自动同步（Windows ↔ MacBook）

Focus-Line 采用**代码仓与个人数据仓彻底隔离**的设计：`data/` 目录被公开代码仓严格忽略，内部独立初始化私有 Git 数据仓库（如 `<你的账号>/focus-line-sync-data`），并在代码层硬性拦截指向 `focus-line` 代码仓或任何公开仓库的同步请求。

- **离线优先**：断网时两端各自正常增删改便签、木匣、主线、日课与完成历史，无任何报错弹窗阻塞。
- **零冲突标记结构化合并**：不依赖文本行级 `git merge`，直接在内存做三方（`base / local / remote`）字段级与条目级结构化 JSON 合并——**完成态胜出**、`history` 按任务/条目 ID 去重、严格守住 **3 张专注上限**（双端合并后若超 3 张，保留最新 3 张在绳上，多出的自动温柔收进木匣顶部，绝不丢任务）。
- **全自动触发**：本地变更 2.5 秒防抖自动推送、60 秒定时轮询、断网重连 / 睡眠唤醒自动恢复同步，合并后通过 SSE 自动刷新在线桌面端 UI。

```bash
# 初始化并接入私有同步数据仓（若未传 --remote，将通过 gh 检查或自动创建私有仓 focus-line-sync-data）
node bin/focus-line.mjs sync init

# 查看同步状态 / 手动立即同步
node bin/focus-line.mjs sync status
node bin/focus-line.mjs sync
```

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
│  ├─ sync.mjs           # 隔离私有 Git 同步引擎与三方结构化 JSON 合并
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
