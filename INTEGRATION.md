# Focus-Line 接入指南

本指南面向两类协作者：

1. **Anti-Gravity Agent**：通过 MCP Server 使用 `focus_*` 工具。
2. **Moss / Personal Voice Agent**：通过本地 HTTP REST API 挂便签、检查容量、直接播报满额提醒。

默认地址是 `http://127.0.0.1:17373`。如果修改了 `FOCUS_LINE_PORT`，Electron、CLI、MCP 与所有调用方必须使用同一个端口。

---

## 0. 先让晾衣绳在场

```powershell
cd "D:\Projects\迷你项目\focus-line"
npm install
npm start
```

或者双击 `start-silent.vbs` 静默启动。桌面应用会同时启动本地 API。只想联调接口时，也可以单独运行：

```powershell
npm run api
```

健康检查：

```powershell
curl.exe http://127.0.0.1:17373/api/health
```

```json
{
  "ok": true,
  "service": "focus-line",
  "version": "1.0.0",
  "maxSlots": 3,
  "port": 17373
}
```

---

## 1. Anti-Gravity Agent 接入

### 1.1 MCP 配置

Focus-Line 的 MCP Server 是一个 **stdio JSON-RPC** 进程，入口为 `src/mcp/server.mjs`。在 Anti-Gravity 的 MCP 配置（通常是 `mcpServers`，也可能是项目根目录的 `.mcp.json`）中加入：

```json
{
  "mcpServers": {
    "focus-line": {
      "type": "stdio",
      "command": "node",
      "args": [
        "D:\\Projects\\迷你项目\\focus-line\\src\\mcp\\server.mjs"
      ],
      "env": {
        "FOCUS_LINE_PORT": "17373",
        "FOCUS_LINE_DATA_DIR": "D:\\Projects\\迷你项目\\focus-line\\data"
      }
    }
  }
}
```

保存后重启 Anti-Gravity 的 MCP 连接。可以先用 MCP inspector 或直接发一条 `tools/list` 验证：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"anti-gravity","version":"1.0.0"}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
```

### 1.2 六个工具

| 工具 | 用途 |
| --- | --- |
| `focus_list_notes` | 列出当前 0–3 张便签 |
| `focus_add_note` | 挂一张新便签；第 4 张会被拒绝 |
| `focus_check_capacity` | 检查是否还有空位，满时返回完整 reminder |
| `focus_complete_note` | 按 id 或 slot 完成一张便签 |
| `focus_remove_note` | 按 id 或 slot 取下便签（不写入完成历史） |
| `focus_peek_clothesline` | 让桌面晾衣绳短暂展示（需要本地 API/桌面应用） |

`focus_add_note` 参数：

```json
{
  "title": "完成项目提案",
  "detail": "先写完第一版，不追求完美",
  "source": "antigravity",
  "color": "cream",
  "slot": 1
}
```

`title` 必填（1–80 字），`detail` 可选（0–200 字），`color` 为 `cream | sage | apricot`，`slot` 为 `1 | 2 | 3`。槽位被占用时会自动选择最小空位。

### 1.3 CLI 用法

MCP 与 CLI 使用同一套存储和提醒契约。手动联调时：

```powershell
node .\bin\focus-line.mjs add "完成项目提案" --detail "先写完第一版" --source antigravity
node .\bin\focus-line.mjs list
node .\bin\focus-line.mjs check
node .\bin\focus-line.mjs done 1
node .\bin\focus-line.mjs remove 2
node .\bin\focus-line.mjs peek
```

退出码：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 参数错误、连接失败或便签不存在 |
| `2` | 晾衣绳已满（`CLOTHESLINE_FULL`） |

### 1.4 满 3 张时的行为约定

这是产品规则，不是建议：

1. 第 4 张添加请求必须被拒绝，工具返回 `CLOTHESLINE_FULL`，状态不变。
2. Anti-Gravity 必须**明确告诉用户**：不要再添加更多项目、任务或待办，也不要换一种说法绕过限制。
3. 不要自动重试、换标题重试、拆成子任务再添加，或调用 `PATCH` 偷换内容。
4. 引导用户从当前 3 件里挑一件完成；完成或取下之后才会有空位。
5. 直接使用工具结果中的 `reminder.agentMessage` / `reminder.spokenText`，不要自行发明更严厉或更冗长的训诫。

建议在 Agent 的系统提示中固定写入：

```text
当 Focus-Line 返回 CLOTHESLINE_FULL 时：
- 不要再尝试添加第 4 张便签，也不要用改写标题、拆任务或换工具的方式绕过。
- 用温和但坚定的语气告诉用户：晾衣绳已经满了，先完成眼前的一件。
- 向用户复述当前三件便签，并邀请其选择一件开始。
- 只有当用户完成或移除一张，或 GET /api/guard 显示 canAdd=true 后，才可以继续添加。
```

---

## 2. Moss / Personal Voice Agent 接入

### 2.1 REST 端点

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/api/notes` | 添加便签；满 3 张返回 409 |
| `GET` | `/api/notes` | 当前便签 |
| `GET` | `/api/guard` | 是否还能添加；满时带完整 reminder |
| `GET` | `/api/schema` | 机器可读的接口清单与 409 契约 |
| `POST` | `/api/notes/:idOrSlot/complete` | 完成一张 |
| `DELETE` | `/api/notes/:idOrSlot` | 取下但不算完成 |
| `GET` | `/api/events` | SSE：`init`、`note_added`、`note_completed`、`note_removed`、`note_updated`、`note_parked`、`drawer_updated`、`daily_updated`、`projects_updated`、`limit_rejected`、`project_limit_rejected`、`ui_peek` |
| `POST` | `/api/ui/peek` | 广播一次短暂展示 |

所有接口允许 CORS，本地语音服务可直接调用。

### 2.2 添加便签：curl

```bash
curl -sS -X POST http://127.0.0.1:17373/api/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"完成项目提案","detail":"先写完第一版","source":"moss"}'
```

Windows PowerShell 7：

```powershell
$body = @{
  title  = "完成项目提案"
  detail = "先写完第一版"
  source = "moss"
} | ConvertTo-Json

$response = Invoke-RestMethod `
  -Uri "http://127.0.0.1:17373/api/notes" `
  -Method Post `
  -ContentType "application/json; charset=utf-8" `
  -Body ([Text.Encoding]::UTF8.GetBytes($body)) `
  -SkipHttpErrorCheck `
  -StatusCodeVariable status

if ($status -eq 409 -and $response.code -eq "CLOTHESLINE_FULL") {
  Write-Host $response.reminder.spokenText
} elseif ($status -eq 201) {
  Write-Host $response.spokenText
} else {
  Write-Host ($response | ConvertTo-Json -Depth 8)
}
```

Windows PowerShell 5.1（`Invoke-RestMethod` 遇到 409 会抛异常）：

```powershell
$payload = @{ title = "完成项目提案"; source = "moss" } | ConvertTo-Json
try {
  $ok = Invoke-RestMethod -Uri "http://127.0.0.1:17373/api/notes" `
    -Method Post -ContentType "application/json" -Body $payload
  Write-Host $ok.spokenText
} catch {
  $reader = New-Object System.IO.StreamReader(
    $_.Exception.Response.GetResponseStream()
  )
  $raw = $reader.ReadToEnd()
  $body = $raw | ConvertFrom-Json
  if ($body.code -eq "CLOTHESLINE_FULL") {
    Write-Host $body.reminder.spokenText
  } else {
    Write-Host $body.error
  }
}
```

### 2.3 添加成功（HTTP 201）

```json
{
  "ok": true,
  "status": 201,
  "code": "NOTE_ADDED",
  "note": {
    "id": "note_8a1b2c3d",
    "slot": 1,
    "title": "完成项目提案",
    "detail": "先写完第一版",
    "color": "cream",
    "source": "moss",
    "createdAt": "2025-01-01T09:00:00.000Z"
  },
  "count": 1,
  "maxSlots": 3,
  "remainingSlots": 2,
  "isFull": false,
  "canAdd": true,
  "agentMessage": "已把「完成项目提案」挂到 1 号位。当前晾衣绳 1/3，还剩 2 个空位。请围绕这张便签推进，不要同时开启更多任务；空位不是必须填满的。",
  "spokenText": "好，已经把完成项目提案挂到第1号位了。现在晾衣绳上有1件，还剩2个空位，先专心做这一件，不用急着加更多。"
}
```

### 2.4 检查容量：GET /api/guard

```bash
curl -sS http://127.0.0.1:17373/api/guard
```

未满时：

```json
{
  "ok": true,
  "canAdd": true,
  "isFull": false,
  "count": 2,
  "maxSlots": 3,
  "remainingSlots": 1,
  "currentNotes": [
    {
      "id": "note_8a1b2c3d",
      "slot": 1,
      "title": "完成项目提案",
      "detail": "",
      "color": "cream",
      "source": "manual",
      "createdAt": "2025-01-01T09:00:00.000Z"
    },
    {
      "id": "note_4e5f6a7b",
      "slot": 2,
      "title": "回复重要邮件",
      "detail": "",
      "color": "sage",
      "source": "moss",
      "createdAt": "2025-01-01T09:01:00.000Z"
    }
  ],
  "shouldRemindUser": false,
  "reminder": null
}
```

满时：

```json
{
  "ok": true,
  "canAdd": false,
  "isFull": true,
  "count": 3,
  "maxSlots": 3,
  "remainingSlots": 0,
  "shouldRemindUser": true,
  "reminder": {
    "headline": "晾衣绳已经挂满 3 张便签了，别再加新任务了。",
    "agentMessage": "……",
    "spokenText": "……",
    "uiToast": "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事",
    "tone": "warm-firm-focus-coach"
  }
}
```

### 2.5 第 4 张：完整 409 响应

请求：

```bash
curl -sS -X POST http://127.0.0.1:17373/api/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"再开一个新项目","source":"moss"}'
```

响应（HTTP `409`）：

```json
{
  "ok": false,
  "status": 409,
  "code": "CLOTHESLINE_FULL",
  "reason": "MAX_FOCUS_LIMIT_REACHED",
  "canAdd": false,
  "count": 3,
  "maxSlots": 3,
  "remainingSlots": 0,
  "isFull": true,
  "attemptedTask": "再开一个新项目",
  "currentNotes": [
    {
      "id": "note_8a1b2c3d",
      "slot": 1,
      "title": "完成项目提案",
      "detail": "先写完第一版，不追求完美",
      "color": "cream",
      "source": "manual",
      "createdAt": "2025-01-01T09:00:00.000Z"
    },
    {
      "id": "note_4e5f6a7b",
      "slot": 2,
      "title": "回复重要邮件",
      "detail": "只处理最必要的一封",
      "color": "sage",
      "source": "antigravity",
      "createdAt": "2025-01-01T09:01:00.000Z"
    },
    {
      "id": "note_9c8d7e6f",
      "slot": 3,
      "title": "整理本周计划",
      "detail": "写完三件最重要的事就停",
      "color": "apricot",
      "source": "moss",
      "createdAt": "2025-01-01T09:02:00.000Z"
    }
  ],
  "shouldRemindUser": true,
  "reminder": {
    "headline": "晾衣绳已经挂满 3 张便签了，别再加新任务了。",
    "agentMessage": "【Focus-Line 拦截】「再开一个新项目」没有加入晾衣绳：3 个专注位已经全部占满。请明确告诉用户，不要再添加更多项目、任务或待办，也不要换一种说法绕过 3 张便签的限制；其实没有那么多非做不可的事，先集中精力完成已经挂着的这 3 件中的一件。当前晾衣绳：1 号位「完成项目提案」；2 号位「回复重要邮件」；3 号位「整理本周计划」。请用温和但坚定的语气，引导用户从这 3 件里挑一件开始做；完成或移除其中一件之后，才会有空位考虑新任务。",
    "spokenText": "晾衣绳上已经挂满三张便签了，“再开一个新项目”这个新任务我们暂时不挂。先别急着给自己加更多事情，其实没有那么多非做不可的事。现在眼前有这三件：第1件是完成项目提案，第2件是回复重要邮件，第3件是整理本周计划。先挑一件开始做，做完一件或者取下一件，晾衣绳上就有空位了。",
    "uiToast": "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事",
    "tone": "warm-firm-focus-coach"
  }
}
```

**语音智能体的正确做法**：收到 409 时，直接播报 `reminder.spokenText`。它已经是自然中文口播稿，不含 Markdown、列表符号或需要二次解释的占位符。不要播报整段 JSON，不要继续尝试添加，不要用“帮你换个名字再挂一次”之类的话术绕过。

### 2.6 语音智能体参考实现（Python）

```python
import requests

BASE = "http://127.0.0.1:17373"

def speak(text: str) -> None:
    # 接入你自己的 TTS
    print(f"[Moss] {text}")

def hang_note(title: str, detail: str = "") -> bool:
    response = requests.post(
        f"{BASE}/api/notes",
        json={"title": title, "detail": detail, "source": "moss"},
        timeout=5,
    )
    body = response.json()

    if response.status_code == 409 and body.get("code") == "CLOTHESLINE_FULL":
        speak(body["reminder"]["spokenText"])
        return False

    response.raise_for_status()
    speak(body["spokenText"])
    return True

def guard() -> bool:
    body = requests.get(f"{BASE}/api/guard", timeout=5).json()
    if not body["canAdd"]:
        speak(body["reminder"]["spokenText"])
    return body["canAdd"]
```

### 2.7 接口自发现：GET /api/schema

```bash
curl -sS http://127.0.0.1:17373/api/schema
```

重点字段：

- `endpoints`：全部路径、请求体、状态码。
- `contracts.CLOTHESLINE_FULL.exampleResponse`：可直接用于生成类型/测试的 409 完整示例。
- `models.reminder.spokenText`：语音字段说明。
- `sseEvents`：可订阅的事件名。

### 2.8 SSE：让语音端实时感知完成

```javascript
const events = new EventSource("http://127.0.0.1:17373/api/events");

events.addEventListener("init", (event) => {
  const state = JSON.parse(event.data);
  console.log(`当前 ${state.count}/${state.maxSlots}`);
});

events.addEventListener("limit_rejected", (event) => {
  const data = JSON.parse(event.data);
  // 可选：与桌面 UI 同步播报
  console.log(data.reminder.spokenText);
});

events.addEventListener("note_completed", (event) => {
  const data = JSON.parse(event.data);
  console.log(`空出一个位置：${data.state.remainingSlots}`);
});
```

浏览器端 `EventSource` 会自动重连；如果使用 Node.js 或语音框架自行实现 SSE 客户端，请在断线后以 1–8 秒退避重连，并在重连成功后等待 `init` 再恢复操作。

---

## 3. 每日日课（Daily Rituals）

日课是「每天固定要做的小事」模板：每天本地时间 **04:00** 翻页，00:00–03:59 仍算前一天；昨天没做完不会累加成今天的欠账。每项日课有 `todayStatus`（`pending | done | skipped`）、`streak` 连续天数与 `recent7` 最近 7 天节奏点。

### 3.1 REST 端点

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/daily` | 今日日课快照（含进度、连续天数、7 天微点） |
| `POST` | `/api/daily` | 立一项日课模板（`{ title, detail?, source? }`，成功 `201 DAILY_ADDED`） |
| `DELETE` | `/api/daily/:id` | 删除日课模板（`200 DAILY_REMOVED`） |
| `POST` | `/api/daily/:id/check` | `{ status?: "done" \| "skip" \| "undo" }`；省略 `status` 时自动切换完成/撤销（`200 DAILY_CHECKED`） |
| `POST` | `/api/daily/:id/hang` | `{ slot? }` 把日课临时挂上晾衣绳（`201 DAILY_HUNG`；满 3 张返回 `409 CLOTHESLINE_FULL`；已挂着返回 `409 DAILY_ALREADY_HUNG`） |

`GET /api/daily` 快照：

```json
{
  "ok": true,
  "dateKey": "2026-02-14",
  "rolloverHour": 4,
  "items": [
    {
      "id": "daily_1a2b3c4d",
      "title": "晨间冥想",
      "detail": "十分钟，只数呼吸",
      "source": "manual",
      "todayStatus": "pending",
      "streak": 3,
      "recent7": [
        { "dateKey": "2026-02-08", "isToday": false, "status": "done" },
        { "dateKey": "2026-02-14", "isToday": true, "status": "pending" }
      ],
      "hungSlot": null
    }
  ],
  "totalCount": 1,
  "doneCount": 0,
  "skippedCount": 0,
  "settledCount": 0,
  "pendingCount": 1,
  "allSettled": false,
  "summaryText": "今日日课 0/1 已落定",
  "spokenText": "今天还有一项日课没落定：晨间冥想。"
}
```

SSE `event: init` 的 payload 现在同时包含 `daily` 快照；任何日课变更还会广播 `event: daily_updated`，内容与 `GET /api/daily` 相同。标记 `done` / `skip` 会顺带取下该日课挂着的便签；`done` 时若暂存纸匣有候补，会自动补位（响应中的 `autoPulledNote`）。

### 3.2 CLI

```powershell
node .\bin\focus-line.mjs daily
node .\bin\focus-line.mjs daily add "晨间冥想" --detail "十分钟，只数呼吸"
node .\bin\focus-line.mjs daily done daily_1a2b3c4d
node .\bin\focus-line.mjs daily skip daily_1a2b3c4d
node .\bin\focus-line.mjs daily undo daily_1a2b3c4d
node .\bin\focus-line.mjs daily hang daily_1a2b3c4d --slot 1
node .\bin\focus-line.mjs daily remove daily_1a2b3c4d
```

### 3.3 MCP 工具（Anti-Gravity / Moss）

| 工具 | 用途 |
| --- | --- |
| `focus_daily_list` | 今日日课进度、连续天数、最近 7 天状态 |
| `focus_daily_add` | 立一项每日固定日课 |
| `focus_daily_check` | 标记 `done` / `skip` / `undo`（省略时默认 `done`） |
| `focus_daily_hang` | 把未完成的日课临时挂到晾衣绳空位 |
| `focus_daily_remove` | 删除日课模板 |

调用 `focus_daily_hang` 时同样受 3 张上限约束：满额会返回完整 `CLOTHESLINE_FULL` 提醒，请直接播报 `reminder.spokenText`，不要重试或绕过。

---

## 4. 主线木匣（5 格牌堆盘）与陪拆接口（Project Dividers & Tear-Slice）

产品哲学是「主线住进木匣隔板，晾衣绳 3 夹平权只挂最细下一步」：长期目标不再占据绳上位置，而是收进 **五格主线木匣** 的实木凹槽里；晾衣绳永远只挂 1–3 个 15–45 分钟能动手的微步骤。

### 4.0 四格 Portfolio WIP 上限与 5 格牌堆盘架构

主线木匣是 **4 个固定主线格 + 1 个散笺格** 的横向牌堆盘，任何时刻都同时显示全部活跃主线当前的最前两步，没有标签页、没有隐藏格：

- **MAX_PROJECT_BAYS = 4**：最多同时存在 4 条 `active` 长期主线。散笺（`projectId: null`）不占主线格位；归档（archive）或删除（remove）一条主线才会释放格位。
- **409 PROJECT_BAYS_FULL**：已有 4 条 active 主线时，新建第 5 条（`POST /api/projects`、`POST /api/projects/slice`、新建主线的 `PATCH /api/notes/:id` 等）会被拒绝，返回完整 `reminder`，且 `notes` / `drawer` / `projects` 状态保持不变。同名 active 主线仍会幂等复用并返回 `PROJECT_EXISTS`，即使已经 4/4。
- **SSE `project_limit_rejected`**：每次格位拒绝都会广播该事件，payload 与 409 响应一致，桌面端与语音端应同时展示 `reminder.uiToast` / `reminder.spokenText`。
- **牌堆可视化**：每格首卡（`01 · 首步`）完全可读，次卡只露一行 `02 次步 · 标题`，第 3 张起只用 1–2 层纸张边缘表示厚度，并显示 `底叠 N 张 · 翻看`。翻开后是在格内滚动的整叠列表，可逐张挂上或移除。
- **空格就是空格**：未满 4 条时，空格显示 `空主线格 03/04 · + 开辟主线`；已满 4 条时物理上不存在第 5 个主线格，只能归档/删除后腾格。

### 4.1 REST 端点

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/projects` | 列出活跃主线隔板；`?includeArchived=1` 时含归档项。每条带 `drawerCount`、`activeNoteCount`、`activeSlots`、`needsNextStep`；整体带 `activeCount`、`maxProjectBays`、`remainingBays`、`isBaysFull`、`canAddProject` |
| `POST` | `/api/projects` | 新建隔板 `{ title, color? }`；同名活跃主线幂等复用。已有 4 条 active 时新建第 5 条返回 `409 PROJECT_BAYS_FULL` |
| `POST` | `/api/projects/slice` | Agent 陪拆：创建/复用主线并放入 1–12 个微步骤 `{ projectTitle, steps, color?, hangFirst?, source? }`；需要新建第 5 条 active 主线时返回 `409 PROJECT_BAYS_FULL` |
| `POST` | `/api/projects/:id/pockets` | 在一条主线内新增并行牌袋 `{ title }`；同名（不区分大小写）幂等复用，每条主线最多 12 个，超出返回 `409 PROJECT_POCKETS_FULL` |
| `PATCH` | `/api/projects/:id/pockets/:pocketId` | 重命名并行牌袋 `{ title }`；同项目内不允许重名 |
| `DELETE` | `/api/projects/:id/pockets/:pocketId` | 删除牌袋；原属于它的便签/纸匣条目保留在主线里并解除 `pocketId` 归属 |
| `PATCH` | `/api/projects/:id` | 更新 `{ title?, color?, status? }`；改色会同步该主线的便签与纸匣条目 |
| `POST` | `/api/projects/:id/archive` | 结项归档；从主线木匣格位与空匣续弦提醒中移除，保留来源，并释放一个 WIP 格位 |
| `DELETE` | `/api/projects/:id` | 删除隔板，引用它的便签/纸匣条目回归为「散笺」 |
| `POST` | `/api/notes/:idOrSlot/slice` | 裁纸拆细：把绳上粗便签拆成一条主线 + 1–12 个微步骤 |

`GET /api/projects` 快照：

```json
{
  "ok": true,
  "projects": [
    {
      "id": "proj_1a2b3c4d",
      "title": "奥德赛计划",
      "color": "sage",
      "status": "active",
      "createdAt": "2025-01-01T09:00:00.000Z",
      "archivedAt": null,
      "pockets": [
        {
          "id": "pock_1a2b3c4d",
          "title": "改简历·找公司",
          "createdAt": "2025-01-01T09:00:00.000Z",
          "drawerCount": 1,
          "activeNoteCount": 1,
          "activeSlots": [2],
          "needsNextStep": false
        }
      ],
      "pocketCount": 1,
      "unassignedDrawerCount": 1,
      "drawerCount": 2,
      "activeNoteCount": 1,
      "activeSlots": [2],
      "needsNextStep": false
    }
  ],
  "activeCount": 1,
  "maxProjectBays": 4,
  "remainingBays": 3,
  "isBaysFull": false,
  "canAddProject": true,
  "needsNextStepCount": 0
}
```

`needsNextStep === true` 表示这条活跃主线绳上 0 张、纸匣 0 件（空匣续弦）：Agent 应主动陪用户写下下一个最小问题，而不是催办或归档。

新建隔板：

```bash
curl -sS -X POST http://127.0.0.1:17373/api/projects \
  -H "Content-Type: application/json" \
  -d '{"title":"奥德赛计划","color":"sage"}'
```

```json
{
  "ok": true,
  "status": 201,
  "code": "PROJECT_ADDED",
  "project": {
    "id": "proj_1a2b3c4d",
    "title": "奥德赛计划",
    "color": "sage",
    "status": "active",
    "drawerCount": 0,
    "activeNoteCount": 0,
    "activeSlots": [],
    "needsNextStep": true
  }
}
```

同名活跃主线会返回 `200 PROJECT_EXISTS` 并复用现有 `project.id`。

已有 4 条 active 主线时，新建第 5 条返回 `409 PROJECT_BAYS_FULL`：

```json
{
  "ok": false,
  "status": 409,
  "code": "PROJECT_BAYS_FULL",
  "reason": "MAX_ACTIVE_PROJECTS_REACHED",
  "canAddProject": false,
  "activeCount": 4,
  "maxProjectBays": 4,
  "remainingBays": 0,
  "isBaysFull": true,
  "attemptedProjectTitle": "第 5 个战场",
  "shouldRemindUser": true,
  "reminder": {
    "headline": "主线木匣的四个格位已经满了。",
    "agentMessage": "……",
    "spokenText": "……",
    "uiToast": "4 个主线木格已满 · 先推进或结项一条主线，别再开第 5 个战场",
    "tone": "warm-firm-focus-coach"
  }
}
```

语音端收到该 409 时应直接播报 `reminder.spokenText`；不要重试、拆名或换 `PATCH` 绕过。散笺不占主线格，仍可正常写入。

Agent 陪拆（推荐入口）：

```bash
curl -sS -X POST http://127.0.0.1:17373/api/projects/slice \
  -H "Content-Type: application/json" \
  -d '{
    "projectTitle": "奥德赛计划",
    "color": "sage",
    "steps": [
      "列出未来三年三个版本的身份关键词",
      "给版本 A 找两位现实参考人物",
      "写下本周能验证的一个 30 分钟微实验"
    ],
    "source": "antigravity"
  }'
```

响应 `201 PROJECT_SLICED`，包含 `project`、`hungNote`（有空位时的第一步，否则 `null`）、`queuedItems`、`clotheslineFull`。`hangFirst` 默认 `true`；**晾衣绳满时不会返回 409**，所有步骤安全进纸匣。

裁纸拆细已有便签：

```bash
curl -sS -X POST http://127.0.0.1:17373/api/notes/2/slice \
  -H "Content-Type: application/json" \
  -d '{
    "projectTitle": "奥德赛计划",
    "color": "sage",
    "steps": ["先写下三个版本的名字", "为版本 A 找一位参考人物", "安排一个 30 分钟验证"]
  }'
```

响应 `200 NOTE_SLICED`：`project`、`activeNote`（第一步原地替换原便签）、`queuedItems`（其余步骤进纸匣）、`drawerCount`。`projectTitle` 省略时沿用原便签标题。

归档：

```bash
curl -sS -X POST http://127.0.0.1:17373/api/projects/proj_1a2b3c4d/archive
```

响应 `200 PROJECT_ARCHIVED`。归档不会删除任务；需要彻底删除隔板时用 `DELETE /api/projects/:id`。

### 4.2 CLI

```powershell
node .\bin\focus-line.mjs project
node .\bin\focus-line.mjs project add "奥德赛计划" --color sage
node .\bin\focus-line.mjs project slice "奥德赛计划" "列出三个版本的身份关键词" "给版本 A 找两位参考人物" "安排一个 30 分钟微实验" --color sage
node .\bin\focus-line.mjs project slice "奥德赛计划" "先写下三个版本的名字" --no-hang
node .\bin\focus-line.mjs project archive proj_1a2b3c4d
node .\bin\focus-line.mjs project remove proj_1a2b3c4d
node .\bin\focus-line.mjs project pocket add proj_1a2b3c4d "改简历·找公司"
node .\bin\focus-line.mjs project pocket rename proj_1a2b3c4d pock_1a2b3c4d "改简历·找公司"
node .\bin\focus-line.mjs project pocket remove proj_1a2b3c4d pock_1a2b3c4d
node .\bin\focus-line.mjs add "改一版两页简历" --project "奥德赛计划" --pocket "改简历·找公司"
node .\bin\focus-line.mjs slice 2 "先写下三个版本的名字" "为版本 A 找一位参考人物" --project "奥德赛计划" --pocket "改简历·找公司" --color sage
node .\bin\focus-line.mjs slice 2 "先写下三个版本的名字" "为版本 A 找一位参考人物" --project "奥德赛计划" --color sage
```

`project slice` 的 `--no-hang` 让所有步骤都留在纸匣；`slice` 的 `--project` 指定归入或新建的主线标题。

### 4.3 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `focus_project_list` | 列出主线隔板、纸色、绳上/纸匣数量、`activeSlots` 与 `needsNextStep` |
| `focus_project_slice` | Agent 陪拆：创建/复用主线并批量放入 1–12 个 15–45 分钟微步骤 |
| `focus_note_slice` | 把绳上过粗的便签拆成一条主线 + 微步骤（第一步原地保留） |
| `focus_project_archive` | 归档完成或暂停的主线隔板，保留来源 |
| `focus_project_pocket` | 管理主线下的并行牌袋：`action=add / rename / remove`，每条主线最多 12 个 |

`focus_project_slice` 参数：

```json
{
  "projectTitle": "奥德赛计划",
  "steps": [
    "列出未来三年三个版本的身份关键词",
    "给版本 A 找两位现实参考人物",
    "写下本周能验证的一个 30 分钟微实验"
  ],
  "color": "sage",
  "hangFirst": true
}
```

`focus_note_slice` 参数：`target`（便签 id 或 slot 1/2/3）、`steps`（1–12 条）、可选 `projectTitle` / `color`。

`focus_project_pocket` 参数：

```json
{
  "projectId": "proj_1a2b3c4d",
  "action": "add",
  "title": "改简历·找公司",
  "pocketId": "pock_1a2b3c4d"
}
```

`action=add` 时 `title` 必填；`action=rename` 时 `pocketId` 与 `title` 必填；`action=remove` 时只填 `pocketId`。同名牌袋会幂等复用。`focus_add_note` / `focus_project_slice` / `focus_note_slice` 均支持 `pocketId` 或 `pocketTitle` 归入牌袋。

### 4.4 从模糊项目到具体微步骤的陪拆话术

当用户说「我要做小红书」「准备一次旅行」「搞一下个人品牌」这类宽泛目标时：

1. **不要**把整件事挂上晾衣绳，也不要连续挂多张「研究一下」「规划一下」。
2. 先调用 `focus_project_slice`，用 1–3 个问题把目标收成一个主线名（例如「奥德赛计划」）。
3. 每条 step 必须满足：**15–45 分钟能开始、能结束、有一个可见产出**。避免「研究」「思考」「推进」这类没有边界的动词。
4. 优先拆出「第一个最小动作」，例如「列出三个版本的名字」而不是「确定人生方向」。
5. 第一步上绳，其余进隔板；用户完成一步后，再陪他从隔板里取下一步，而不是一次把 12 步全倒出来。
6. 当 `needsNextStep === true` 时，主动问：「这条主线眼下没有下一步了，要不要趁热写一个 30 分钟能验证的小问题？还是先结项归档？」
7. 只有用户明确说这条主线完成或暂停时，才调用 `focus_project_archive`。

### 4.5 SSE

`event: init` 现在除 `notes`、`drawer`、`daily` 外还包含 `projects: <listProjects snapshot>`（含 `maxProjectBays` / `remainingBays` / `isBaysFull` / `canAddProject`）；任何主线变更会额外广播 `event: projects_updated`（payload 与 `GET /api/projects` 相同）。主线格位拒绝还会广播 `event: project_limit_rejected`（payload 与 `409 PROJECT_BAYS_FULL` 相同，含完整 `reminder`）。桌面端与语音端应同时消费 `projects_updated` 与 `project_limit_rejected`，这样空匣续弦、四格上限与 5 格牌堆盘才能实时同步。

### 4.6 五格牌堆盘的交互契约

- 4 个主线格始终按 `activeProjects()` 顺序占据第 1–4 格；第 5 格永远是散笺格，底色略暖，不参与 WIP 计数。
- 每格只显示最前两步：第一张完整可读，第二张只露一行 `02 次步 · 标题`；第 3 张起只画纸张边缘，点击 `底叠 N 张 · 翻看` 在格内展开整叠列表，`↑ 收拢牌堆` 收回。
- 空格点击 `+ 开辟主线` 后可在格内填写主线名、可选第一步与纸色；提交时先 `POST /api/projects`，若填了第一步再 `POST /api/drawer` 立即入格。
- 结项/归档会立刻腾出一个主线格；4 格占满时不再显示任何 `+ 开辟主线` 入口。
- 在任意格输入到一半时把鼠标移出木匣、木匣自动缩回，再移回顶部边缘，输入内容与光标位置必须原样保留并重新聚焦。

### 4.7 并行牌袋（Sub-Branch Card Pockets）与成对信物（Paired Resonance Tokens）

**并行牌袋**是主线格里的「日式阶梯插袋」：一条主线可以在同一条主脉下并排放 1–12 个支线牌袋，每个牌袋只把最前一张「首步卡」露在牛皮纸袋口外，更深步骤收在 `叠 N` 里，点击才在袋内展开。没有牌袋的主线保持原来的单牌堆视图；1–3 个牌袋可同屏并排，4 个以上只在 `.bay-pockets-rail` 内顺滑滚动，主线标题保持钉住。

REST 数据契约：

- 牌袋对象挂在 `GET /api/projects` 的每个 `project.pockets[]` 上，字段为 `id`、`title`、`createdAt`、`drawerCount`、`activeNoteCount`、`activeSlots`、`needsNextStep`；同时返回 `pocketCount`、`unassignedDrawerCount`。
- 便签与纸匣条目都可带 `pocketId`（`pock_xxxxxxxx` 或 `null`）与只读的 `pocketTitle`。`POST /api/notes`、`PATCH /api/notes/:id`、`POST /api/drawer`、`PATCH /api/drawer/:id`、`POST /api/projects/slice`、`POST /api/notes/:idOrSlot/slice` 均接受 `pocketId` 或 `pocketTitle`；传 `pocketTitle` 时不存在会自动创建（受 12 个上限约束），传 `pocketId: null` 则回到「主脉 · 未入袋」。
- 新建 / 重命名 / 删除牌袋分别用 `POST /api/projects/:id/pockets`、`PATCH /api/projects/:id/pockets/:pocketId`、`DELETE /api/projects/:id/pockets/:pocketId`。删除牌袋不会删除任务，只会把其中的便签与纸匣条目解除归属。

```bash
curl -sS -X POST http://127.0.0.1:17373/api/projects/proj_1a2b3c4d/pockets \
  -H "Content-Type: application/json" \
  -d '{"title":"改简历·找公司"}'
```

**成对信物**用 1–8 个字符的短印把「产出」与「等待」两步扣在一起，不画任何依赖连线：

```json
{
  "resonance": { "token": "甲", "role": "feeds" }
}
```

- `role: "feeds"`（`产出 ▸ 甲`）表示这一步会把信物交出去；`role: "awaits"`（`待〔甲〕`）表示这一步在等同一枚信物。
- 服务端会回填只读的 `resonanceStatus` 与 `resonanceKey`。`awaits` 的伙伴仍在绳上或纸匣时状态是 `waiting`（雾气羊皮纸虚线圈）；伙伴被完成后变成 `unlocked`（`✦〔甲〕已备` 金缮印章）；`feeds` 的伙伴还在时是 `feeding`，否则 `ready`。
- 单字短印（`甲/乙/丙/丁` 等）按 `projectId` 作用域成对；自定义多字短印走 `global:` 作用域。完成一张带 `feeds` 的便签时，响应会带 `unlockedItems: DrawerItem[]`，其中的 `awaits` 条目已解锁；UI 用金缮色提醒并高亮这一步。
- 落印 / 改印 / 抹去都用 `PATCH /api/drawer/:id` 或 `PATCH /api/notes/:id`：`{ "resonance": { "token": "甲", "role": "awaits" } }` 或 `{ "resonance": null }`。
- 桌面端悬停任意带 `data-resonance-key` 的便签、纸匣卡或信物印时，只切换 CSS 类（`.is-resonating-stage` / `.is-resonating` / `.has-hidden-resonance`），不会在 `pointerover` / `pointerout` 时重建 DOM，因此按钮点击不会被吞掉；匹配的绳上 `绳上 02` 徽章与被折在 `叠 N` 里的深层步骤也会透出暖金呼吸光。

### 4.8 诊断快照与 Bug 单一键复现（Diagnostic State Snapshot）

当桌面端出现难以口头描述的现场状态问题时，可以把「程序版本 + Git commit + 桌面悬浮窗与渲染器实时 UI 状态 + 全量数据（`projects` / `notes` / `drawer` / `daily` / `history`）」一键导出成自包含快照（`focus-line.snapshot/v1`）直接塞进 Linear / GitHub Bug 单；修 Bug 时无需触碰用户真实 `data/`，直接喂入整篇 Bug 单 Markdown 即可在隔离目录还原并拉起预览页复现：

- **托盘一键复制**：右键系统托盘图标 -> **「复制诊断快照（用于提 Bug 单）」**，剪贴板即刻获得带概览头与 Linear `+++` 折叠块的完整 Markdown。
- **HTTP API**：`GET /api/snapshot?note=...&historyLimit=20&collapsible=1` 返回 `{ ok: true, code: "SNAPSHOT_EXPORTED", snapshot, markdown }`。
- **CLI 导出 / 还原 / 一键拉起复现预览**：
  ```bash
  # 1) 导出可直接贴入 Linear Bug 单的 Markdown 快照
  node bin/focus-line.mjs snapshot --markdown --note "点击 + 牌袋无响应" --out bug-snapshot.md

  # 2) 从整篇 Bug 单 Markdown（或快照 JSON）直接提取并还原到隔离目录（默认保护真实 data/ 不被覆盖）
  node bin/focus-line.mjs snapshot restore bug-snapshot.md --into ./tmp-repro

  # 3) 一键从 Bug 单快照拉起隔离复现预览页（输出 http://127.0.0.1:<port>/preview）
  node bin/focus-line.mjs snapshot serve bug-snapshot.md
  ```
- **MCP 工具**：`focus_snapshot`（`action: "export"` 导出；`action: "restore"` 传 `snapshot` 与隔离目录 `targetDataDir` 一键还原）。

---

## 5. 联调检查表

- [ ] `GET /api/health` 返回 `maxSlots: 3`。
- [ ] 连续挂 3 张后，第 4 张返回 `409 CLOTHESLINE_FULL`。
- [ ] 第 4 张被拒绝后，`GET /api/notes` 仍然是同样的 3 张，没有被写入。
- [ ] 语音端只播报 `reminder.spokenText`，没有自行拼接 Markdown。
- [ ] Anti-Gravity 没有重试或拆任务绕过限制。
- [ ] 完成一张后，`GET /api/guard` 的 `canAdd` 变回 `true`。
- [ ] 桌面晾衣绳在 `note_added`、`limit_rejected`、`note_completed` 时会自动短暂展示。
- [ ] `POST /api/projects/slice` 后，`GET /api/projects` 中该主线的 `drawerCount` / `activeSlots` 与纸匣一致。
- [ ] `POST /api/notes/:idOrSlot/slice` 后，第一步仍留在原夹位，其余步骤进入该项目隔板。
- [ ] 空匣续弦：`needsNextStep === true` 的主线在桌面格内显示暖琥珀色脉冲点与「写下一步 / 结项腾格」卡片。
- [ ] 4 条 active 主线占满后，第 5 条返回 `409 PROJECT_BAYS_FULL`，状态不变，SSE 收到 `project_limit_rejected`。
- [ ] 5 格牌堆盘始终同时显示 4 个主线格 + 1 个散笺格；归档一条主线后空格重新出现 `+ 开辟主线`。
- [ ] 在格内输入到一半时木匣缩回再展开，文字与光标位置保持不变。
- [ ] `POST /api/projects/:id/pockets` 可在同一条主线内新增并行牌袋，同名幂等复用；第 13 个返回 `409 PROJECT_POCKETS_FULL`。
- [ ] 带 `pocketTitle` / `pocketId` 的便签与纸匣条目能在 `GET /api/projects` 的 `project.pockets[].drawerCount` / `activeNoteCount` / `activeSlots` 中对上；`pocketId: null` 回到 `主脉 · 未入袋`。
- [ ] `POST /api/projects/slice` 的 steps 可用 `{ title, detail, pocketTitle, resonance }` 一次铺开多条并行牌袋，并保留 `hungNote` / `queuedItems`。
- [ ] 成对信物：`feeds` 显示 `产出 ▸ 甲`，未配对的 `awaits` 显示 `待〔甲〕`（`waiting`），伙伴完成后变成 `✦〔甲〕已备`（`unlocked`），且完成响应带 `unlockedItems`。
- [ ] 悬停带同一 `resonanceKey` 的便签 / 纸匣卡 / 信物印时，只有 CSS 类变化并高亮所有匹配项，点击落印、挂上、移袋按钮不会被重渲染吞掉。
- [ ] 如果端口被已有 Focus-Line 占用，Electron 仍能连接旧服务，且托盘数量会更新。

---

## 6. 一键 curl 验收

```bash
# 1) 查看当前状态
curl -sS http://127.0.0.1:17373/api/notes

# 2) 挂三张（可重复执行；已满时返回 409）
curl -sS -X POST http://127.0.0.1:17373/api/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"任务一","source":"moss"}'

# 3) 第 4 张应返回 409
curl -sS -i -X POST http://127.0.0.1:17373/api/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"第四个新项目","source":"moss"}'

# 4) 完成 1 号位，恢复一个空位
curl -sS -X POST http://127.0.0.1:17373/api/notes/1/complete

# 5) 让桌面晾衣绳展示 6 秒
curl -sS -X POST http://127.0.0.1:17373/api/ui/peek \
  -H "Content-Type: application/json" \
  -d '{"durationMs":6000,"reason":"integration_check"}'
```
