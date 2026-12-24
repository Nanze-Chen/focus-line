#!/usr/bin/env node
/**
 * Focus-Line MCP server (JSON-RPC 2.0 over newline-delimited JSON on stdio).
 *
 * stdout is reserved exclusively for JSON-RPC messages. Anything fatal goes
 * to stderr. Tool calls try the live desktop API first (600 ms) so the
 * clothesline animates, then fall back to the local FocusStore.
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { FocusStore, formatSnapshotMarkdown } from "../core/store.mjs";

const MCP_PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const DEFAULT_LIVE_DATA_DIR = path.resolve(MCP_PROJECT_ROOT, "data");

const DEFAULT_PORT = 17373;
const API_TIMEOUT_MS = 600;

const parsedPort = Number.parseInt(process.env.FOCUS_LINE_PORT ?? "", 10);
const API_PORT =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
    ? parsedPort
    : DEFAULT_PORT;
const API_BASE = `http://127.0.0.1:${API_PORT}`;

let localStore = null;

function getStore() {
  if (!localStore) {
    localStore = new FocusStore();
  }
  return localStore;
}

async function requestApi(pathname, { method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  const text = await response.text();
  if (!text.trim()) return {};
  return JSON.parse(text);
}

async function withFallback(httpCall, localCall) {
  try {
    return await httpCall();
  } catch {
    return await localCall();
  }
}

const TOOLS = [
  {
    name: "focus_list_notes",
    description:
      "列出晾衣绳上当前的专注便签（最多 3 张）。List the current focus notes on the clothesline (0-3 notes), sorted by slot 1/2/3.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_add_note",
    description:
      "只把真正细粒度、15-45 分钟就能推进的可执行微步骤挂到晾衣绳上；晾衣绳最多 3 张，满 3 张时会被拒绝并返回 CLOTHESLINE_FULL 提醒。若用户说的是宽泛/vague 的项目或长期目标（例如「做小红书运营」「准备一次旅行」），不要直接挂整件事，请先调用 focus_project_slice 把它拆成 1..12 个微步骤，再让第一步上绳。Hang only a fine-grained actionable micro-step (15-45 min). For broad or vague projects, call focus_project_slice first instead of hanging the whole project. Max 3 notes; a fourth note is rejected with a full reminder payload.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description:
            "便签标题，必填，最多 80 字；应当是 15-45 分钟可推进的微步骤。Required micro-step title, up to 80 characters.",
        },
        detail: {
          type: "string",
          maxLength: 200,
          default: "",
          description:
            "可选的补充说明，最多 200 字。Optional detail, up to 200 characters.",
        },
        source: {
          type: "string",
          default: "antigravity",
          description:
            "便签来源，例如 antigravity、moss、manual。Origin of the note.",
        },
        color: {
          type: "string",
          enum: ["cream", "sage", "apricot"],
          description: "便签颜色；省略时若指定 projectId 会自动继承主线纸色。Note color; inherits the project paper color when projectId is set.",
        },
        slot: {
          type: "integer",
          enum: [1, 2, 3],
          description:
            "希望使用的空位；已占用或省略时自动选择最小空位。Preferred free slot.",
        },
        projectId: {
          type: "string",
          minLength: 1,
          description:
            "可选：归入某条长期主线隔板的 id（proj_xxxxxxxx），颜色会自动继承该主线。Optional project divider id to attach provenance.",
        },
        pocketId: {
          type: "string",
          minLength: 1,
          description:
            "可选：归入某条主线下的并行牌袋 id（pock_xxxxxxxx）。Optional pocket id inside the project divider.",
        },
        pocketTitle: {
          type: "string",
          maxLength: 36,
          description:
            "可选：按标题归入/自动创建并行牌袋（同一主线内不区分大小写复用）。Optional pocket title; auto-created inside the project.",
        },
        resonance: {
          type: "object",
          properties: {
            token: { type: "string", minLength: 1, maxLength: 16 },
            role: { type: "string", enum: ["feeds", "awaits"] },
          },
          required: ["token"],
          additionalProperties: false,
          description:
            "可选：悬停共鸣信物。feeds 完成时解锁同 token 的 awaits 联动步骤。Optional paired resonance token.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_check_capacity",
    description:
      "检查晾衣绳是否还能再挂一张便签。满 3 张时返回 shouldRemindUser 和完整 reminder（agentMessage / spokenText / uiToast）。Check whether another note can be added; when full, returns the complete reminder payload.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_complete_note",
    description:
      "完成一张便签：从晾衣绳取下并写入完成历史，释放一个空位。可选 autoPull 控制补位方式（off 留空自己挑 / same-project 仅续同主线 / any 自动补位）。Complete a note by id or slot, freeing a slot and recording history.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          anyOf: [{ type: "string", minLength: 1 }, { type: "integer", enum: [1, 2, 3] }],
          description:
            "便签 id（如 note_ab12cd34）或空位号 1/2/3。Note id or slot number.",
        },
        autoPull: {
          anyOf: [
            { type: "boolean" },
            { type: "string", enum: ["off", "same-project", "any"] },
          ],
          description:
            "可选补位策略：false/\"off\" 留空并返回 suggestions；\"same-project\" 仅续同主线非阻塞项；true/\"any\" 自动拉取非阻塞项。",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_remove_note",
    description:
      "移除一张便签但不写入完成历史，释放一个空位。Remove a note by id or slot without adding it to completion history.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          anyOf: [{ type: "string", minLength: 1 }, { type: "integer", enum: [1, 2, 3] }],
          description:
            "便签 id（如 note_ab12cd34）或空位号 1/2/3。Note id or slot number.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_drawer_list",
    description:
      "列出暂存抽屉（Holding Tank）里的所有事项，FIFO 顺序：第一项是下一次自动补位的便签。List every item in the Holding Tank drawer; index 0 is the next one to be pulled onto the clothesline.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_drawer_add",
    description:
      "把以后要做、现在先不做的事放进暂存抽屉，不占用 3 个专注位。Add a future/queued task to the Holding Tank drawer without occupying one of the 3 clothesline slots.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "事项标题，必填，最多 80 字。Required title, up to 80 characters.",
        },
        detail: {
          type: "string",
          maxLength: 200,
          default: "",
          description: "可选说明，最多 200 字。Optional detail, up to 200 characters.",
        },
        color: {
          type: "string",
          enum: ["cream", "sage", "apricot"],
          description: "便签颜色。Note color.",
        },
        source: {
          type: "string",
          default: "antigravity",
          description: "来源，例如 antigravity、moss、manual。Origin of the item.",
        },
        reason: {
          type: "string",
          maxLength: 120,
          description: "为什么先暂存，最多 120 字。Optional reason, up to 120 characters.",
        },
        projectId: {
          type: "string",
          minLength: 1,
          description:
            "可选：归入某条长期主线隔板的 id（proj_xxxxxxxx），颜色会自动继承该主线。Optional project divider id.",
        },
        pocketId: {
          type: "string",
          minLength: 1,
          description:
            "可选：归入某条主线下的并行牌袋 id（pock_xxxxxxxx）。Optional pocket id inside the project divider.",
        },
        pocketTitle: {
          type: "string",
          maxLength: 36,
          description:
            "可选：按标题归入/自动创建并行牌袋（同一主线内不区分大小写复用）。Optional pocket title.",
        },
        resonance: {
          type: "object",
          properties: {
            token: { type: "string", minLength: 1, maxLength: 16 },
            role: { type: "string", enum: ["feeds", "awaits"] },
          },
          required: ["token"],
          additionalProperties: false,
          description:
            "可选：悬停共鸣信物。feeds 完成时解锁同 token 的 awaits 联动步骤。Optional paired resonance token.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_park_note",
    description:
      "把卡住、阻塞或等待中的便签从晾衣绳取下，放进暂存抽屉（Holding Tank），释放专注位但不写入完成历史。Move a blocked/stuck active note from the clothesline into the Holding Tank drawer, freeing its slot without recording completion history.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          anyOf: [{ type: "string", minLength: 1 }, { type: "integer", enum: [1, 2, 3] }],
          description: "便签 id（如 note_ab12cd34）或空位号 1/2/3。Note id or slot number.",
        },
        reason: {
          type: "string",
          maxLength: 120,
          description: "暂存原因，最多 120 字。Optional reason, up to 120 characters.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_drawer_pull",
    description:
      "把暂存抽屉里的便签挂到晾衣绳；id 省略时取最前面一项（索引 0）。晾衣绳已满 3 张时返回 CLOTHESLINE_FULL 完整提醒且不改变任何状态。Pull an item from the Holding Tank onto the clothesline; omit id to pull the front item. Returns the full CLOTHESLINE_FULL reminder when all 3 slots are occupied.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "可选：暂存便签 id；省略时取最前面一项。Optional drawer item id; defaults to the front item.",
        },
        slot: {
          type: "integer",
          enum: [1, 2, 3],
          description: "希望挂到的空位；已占用或省略时自动选择最小空位。Preferred free slot.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_drawer_complete",
    description:
      "在木匣（暂存抽屉）内直接标记某事项完成（action=complete，默认）或撤销刚才的直接完成（action=undo）：直接写入/撤回完成历史并更新合符解锁，不占用晾衣绳 3 个位置、不触发自动补位。Directly complete an item inside the drawer without hanging it on the clothesline, or undo a recent direct completion.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "暂存抽屉事项 id（如 drawer_ab12cd34）。Drawer item id.",
        },
        action: {
          type: "string",
          enum: ["complete", "undo"],
          default: "complete",
          description: "complete 直接完成（默认）| undo 撤销回木匣原位。",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_peek_clothesline",
    description:
      "让桌面晾衣绳短暂展示一下（需要本地 API / 桌面应用在运行）。Ask the desktop clothesline overlay to peek briefly; requires the local API or desktop app.",
    inputSchema: {
      type: "object",
      properties: {
        durationMs: {
          type: "integer",
          minimum: 500,
          maximum: 30000,
          default: 4000,
          description:
            "展示时长（毫秒），默认 4000。Peek duration in milliseconds.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_daily_list",
    description:
      "列出今日日课（每日固定任务）的完成进度、连续天数和最近 7 天状态。04:00 本地时间翻篇，00:00~03:59 仍算前一天。List today's daily rituals with completion progress, streaks and the 7-day status dots; the logical day rolls over at 04:00 local time.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_daily_add",
    description:
      "添加一项每日固定任务（日课）。日课每天自动重置，不累积昨天的欠账。Add a fixed daily ritual template; missing yesterday never piles up debt today.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "日课标题，必填，最多 80 字。Required daily ritual title, up to 80 characters.",
        },
        detail: {
          type: "string",
          maxLength: 200,
          default: "",
          description: "可选说明，最多 200 字。Optional detail, up to 200 characters.",
        },
        source: {
          type: "string",
          default: "antigravity",
          description: "来源，例如 antigravity、moss、manual。Origin of the ritual.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_daily_check",
    description:
      "把今天的某一项日课标记为 done（完成）、skip（今天跳过，不算欠账）或 undo（撤销）。省略 status 时默认 done。Mark a daily ritual done, skipped for today, or undo today's status. Defaults to done.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "日课 id（如 daily_ab12cd34）。Daily ritual id.",
        },
        status: {
          type: "string",
          enum: ["done", "skip", "undo"],
          default: "done",
          description: "done | skip | undo，默认 done。Defaults to done.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_daily_hang",
    description:
      "把一项未完成的日课临时挂到晾衣绳空位，进行深度专注。晾衣绳仍严格限制最多 3 张；满 3 张时返回完整 CLOTHESLINE_FULL 提醒。Temporarily hang a daily ritual onto a free clothesline slot for deep focus; still capped at 3 notes and returns the full reminder when full.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "日课 id（如 daily_ab12cd34）。Daily ritual id.",
        },
        slot: {
          type: "integer",
          enum: [1, 2, 3],
          description: "希望使用的空位；已占用或省略时自动选择最小空位。Preferred free slot.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_daily_remove",
    description:
      "删除一项日课模板。Delete a daily ritual template.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "日课 id（如 daily_ab12cd34）。Daily ritual id.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_project_list",
    description:
      "列出 Holding Tank（项目纸匣）里的长期主线隔板：每条的标题、纸色、绳上便签数、纸匣里排队的微步骤数、activeSlots，以及 needsNextStep（空匣续弦：这条活跃主线现在绳上 0 张、纸匣 0 件，需要补下一个微步骤）。Portfolio WIP 上限是 4 条 active 长期主线（散笺不占格位），返回 activeCount / maxProjectBays / remainingBays / isBaysFull / canAddProject。List project dividers; the Portfolio WIP limit is 4 active project bays (loose 散笺 slips do not occupy a bay).",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "focus_project_slice",
    description:
      "Agent 陪拆：创建或复用一条长期主线隔板（projectTitle 必填），并把 1..12 个 15-45 分钟的细粒度微步骤（steps）放进项目纸匣。hangFirst 默认 true：有空位时第一步直接挂上晾衣绳，其余入匣；绳满时不报错，全部安全入匣。Portfolio WIP 上限是 4 条 active 长期主线：已有 4 条时新建第 5 条返回 409 PROJECT_BAYS_FULL 完整提醒且不改动任何状态；复用已有 active 主线仍然成功。Create/reuse a long-term project divider; the Portfolio WIP limit is 4 active project bays, so a 5th concurrent active project is rejected with PROJECT_BAYS_FULL, while reusing an existing active project always succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        projectTitle: {
          type: "string",
          minLength: 1,
          maxLength: 60,
          description:
            "主线隔板标题（会按不区分大小写复用同名 active 项目），必填，最多 60 字。Required project divider title.",
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: { type: "string", minLength: 1, maxLength: 80 },
          description:
            "1..12 个微步骤，每个都是一条 15-45 分钟可推进的动作，最多 80 字。1..12 micro-steps, each up to 80 characters.",
        },
        color: {
          type: "string",
          enum: ["cream", "sage", "apricot"],
          description: "可选：纸匣颜色；省略时自动轮换或沿用已有项目颜色。Optional paper color.",
        },
        hangFirst: {
          type: "boolean",
          default: true,
          description:
            "默认 true：有空位时把第一步挂上晾衣绳；false 时所有步骤都进纸匣。Whether to hang the first step when a slot is free.",
        },
        pocketTitle: {
          type: "string",
          maxLength: 36,
          description:
            "可选：把所有步骤归入同一个并行牌袋（不存在时自动创建）。Optional pocket title applied to every step.",
        },
      },
      required: ["projectTitle", "steps"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_note_slice",
    description:
      "裁纸拆细：把晾衣绳上当前那张过粗的便签（target 传 id 或 slot 1/2/3）拆成一条长期主线隔板 + 1..12 个微步骤。第一步会原地替换这张便签，其余按顺序进入该项目纸匣。Tear & slice a coarse active note into a project divider plus micro-steps.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          anyOf: [{ type: "string", minLength: 1 }, { type: "integer", enum: [1, 2, 3] }],
          description: "便签 id（如 note_ab12cd34）或空位号 1/2/3。Note id or slot number.",
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: { type: "string", minLength: 1, maxLength: 80 },
          description:
            "1..12 个微步骤，每个都是一条 15-45 分钟可推进的动作，最多 80 字。1..12 micro-steps, each up to 80 characters.",
        },
        projectTitle: {
          type: "string",
          maxLength: 60,
          description:
            "可选：项目隔板标题；省略时沿用原便签标题。Optional project divider title; defaults to the original note title.",
        },
        color: {
          type: "string",
          enum: ["cream", "sage", "apricot"],
          description: "可选：主线纸色。Optional paper color.",
        },
        pocketTitle: {
          type: "string",
          maxLength: 36,
          description:
            "可选：把所有拆出的步骤归入同一个并行牌袋（不存在时自动创建）。Optional pocket title applied to every step.",
        },
      },
      required: ["target", "steps"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_project_archive",
    description:
      "归档一条完成或暂停的长期主线隔板（id 必填）。归档后不再出现在活跃项目与空匣续弦提醒里，但保留项目来源。Archive a completed or paused project divider by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "项目隔板 id（如 proj_ab12cd34）。Project divider id.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_project_pocket",
    description:
      "在一条长期主线隔板下管理并行牌袋（sub-branch card pockets）：action=add 新增、rename 重命名、remove 删除。每条主线最多 12 个牌袋；同名（不区分大小写）会幂等复用。Manage parallel pocket branches inside a project divider; max 12 pockets per project.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "rename", "remove"],
          description: "add | rename | remove。Pocket operation.",
        },
        projectId: {
          type: "string",
          minLength: 1,
          description:
            "项目隔板 id（如 proj_ab12cd34）。Project divider id.",
        },
        pocketId: {
          type: "string",
          minLength: 1,
          description:
            "牌袋 id（如 pock_ab12cd34）；rename / remove 时必填。Pocket id; required for rename/remove.",
        },
        title: {
          type: "string",
          maxLength: 36,
          description:
            "牌袋标题（最多 36 字）；add / rename 时必填。Pocket title; required for add/rename.",
        },
      },
      required: ["action", "projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_snapshot",
    description:
      "导出或还原 Focus-Line 诊断状态快照（用于提 Bug 单与从 Bug 单一键复现）。action=export 会收集程序版本、Git commit、实时桌面/渲染器 UI 状态与全量数据（projects/notes/drawer/daily/history），并返回可直接贴入 Linear / GitHub Bug 单的 markdown 折叠快照块；action=restore 可直接解析快照 JSON 或整篇 Bug 单 Markdown，并把数据还原到指定的隔离目录 targetDataDir（拒绝覆盖默认真实 data/ 目录）。Export a diagnostic state snapshot for bug tickets or restore a snapshot / bug ticket Markdown into an isolated reproduction directory.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["export", "restore"],
          default: "export",
          description:
            "export 导出当前快照（默认）；restore 从快照 JSON 或 Bug 单 Markdown 还原到隔离目录。Operation: export | restore.",
        },
        note: {
          type: "string",
          maxLength: 500,
          description:
            "可选（export）：现场现象备注，会一并写入快照头。Optional bug observation note.",
        },
        historyLimit: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          default: 20,
          description:
            "可选（export）：附带最近多少条完成历史，默认 20。Recent history items to include.",
        },
        collapsible: {
          type: "boolean",
          default: true,
          description:
            "可选（export）：markdown 是否包在 Linear +++ 折叠块中，默认 true。Wrap markdown JSON in Linear +++ collapsible block.",
        },
        snapshot: {
          anyOf: [{ type: "string", minLength: 1 }, { type: "object" }],
          description:
            "restore 时必填：快照对象、JSON 字符串，或直接传入包含快照代码块的整篇 Linear / GitHub Bug 单 Markdown。Snapshot object, JSON string, or full bug ticket Markdown.",
        },
        targetDataDir: {
          type: "string",
          minLength: 1,
          description:
            "restore 时必填：用于复现的隔离数据目录路径（禁止指向默认真实 data/ 目录）。Isolated directory to restore snapshot files into.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
];

function buildToolText(result) {
  if (result && result.code === "PROJECT_BAYS_FULL") {
    const reminder = result.reminder || {};
    return [
      "【Focus-Line 主线木格已满 4/4】不要再开辟第 5 条并行主线！",
      "",
      "请立即用温和但坚定的语气提醒用户：主线木匣的 4 个格位已经占满，不要再同时铺开第 5 个战场；先推进或结项归档其中一条主线，腾出一个格位后再考虑新的主线。",
      "",
      reminder.agentMessage ? `给智能体的指令：${reminder.agentMessage}` : "",
      reminder.spokenText ? `对用户直接说：${reminder.spokenText}` : "",
      reminder.uiToast ? `桌面提示：${reminder.uiToast}` : "",
      "",
      "结构化结果：",
      JSON.stringify(result, null, 2),
    ]
      .filter((line) => line !== undefined)
      .join("\n");
  }

  if (result && result.code === "CLOTHESLINE_FULL") {
    const reminder = result.reminder || {};
    return [
      "【Focus-Line 晾衣绳已满 3/3】不要再添加新任务！",
      "",
      "请立即用温和但坚定的语气提醒用户，不要再为更多项目或待办操心，其实没有那么多非做不可的事；先集中精力完成现有的 3 件事之一。",
      "",
      reminder.agentMessage ? `给智能体的指令：${reminder.agentMessage}` : "",
      reminder.spokenText ? `对用户直接说：${reminder.spokenText}` : "",
      reminder.uiToast ? `桌面提示：${reminder.uiToast}` : "",
      "",
      "结构化结果：",
      JSON.stringify(result, null, 2),
    ]
      .filter((line) => line !== undefined)
      .join("\n");
  }

  return JSON.stringify(result ?? null, null, 2);
}

function isToolError(result) {
  return Boolean(
    result &&
      result.ok === false &&
      ["API_UNAVAILABLE", "INTERNAL_ERROR", "INVALID_INPUT"].includes(
        result.code,
      ),
  );
}

function toolContent(result) {
  return {
    content: [{ type: "text", text: buildToolText(result) }],
    isError: isToolError(result),
  };
}

async function executeTool(name, args) {
  switch (name) {
    case "focus_list_notes":
      return withFallback(
        () => requestApi("/api/notes"),
        () => getStore().listNotes(),
      );

    case "focus_add_note": {
      const payload = {
        title: args.title,
        detail: args.detail,
        source: args.source === undefined ? "antigravity" : args.source,
        color: args.color,
        slot: args.slot,
        projectId: args.projectId,
        pocketId: args.pocketId,
        pocketTitle: args.pocketTitle,
        resonance: args.resonance,
      };
      return withFallback(
        () =>
          requestApi("/api/notes", {
            method: "POST",
            body: payload,
          }),
        () => getStore().addNote(payload),
      );
    }

    case "focus_check_capacity":
      return withFallback(
        () => requestApi("/api/guard"),
        () => getStore().checkCapacity(),
      );

    case "focus_complete_note": {
      if (args.target === undefined || args.target === null || args.target === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "target 必填：便签 id 或 slot 1/2/3",
        };
      }
      const body =
        args.autoPull === undefined ? undefined : { autoPull: args.autoPull };
      return withFallback(
        () =>
          requestApi(
            `/api/notes/${encodeURIComponent(String(args.target))}/complete`,
            { method: "POST", body },
          ),
        () =>
          getStore().completeNote(
            args.target,
            args.autoPull === undefined ? {} : { autoPull: args.autoPull },
          ),
      );
    }

    case "focus_remove_note": {
      if (args.target === undefined || args.target === null || args.target === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "target 必填：便签 id 或 slot 1/2/3",
        };
      }
      return withFallback(
        () =>
          requestApi(
            `/api/notes/${encodeURIComponent(String(args.target))}`,
            { method: "DELETE" },
          ),
        () => getStore().removeNote(args.target),
      );
    }

    case "focus_drawer_list":
      return withFallback(
        () => requestApi("/api/drawer"),
        () => getStore().listDrawer(),
      );

    case "focus_drawer_add": {
      const payload = {
        title: args.title,
        detail: args.detail,
        source: args.source === undefined ? "antigravity" : args.source,
        color: args.color,
        reason: args.reason,
        projectId: args.projectId,
        pocketId: args.pocketId,
        pocketTitle: args.pocketTitle,
        resonance: args.resonance,
      };
      return withFallback(
        () => requestApi("/api/drawer", { method: "POST", body: payload }),
        () => getStore().addToDrawer(payload),
      );
    }

    case "focus_park_note": {
      if (args.target === undefined || args.target === null || args.target === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "target 必填：便签 id 或 slot 1/2/3",
        };
      }
      const payload = { reason: args.reason };
      return withFallback(
        () =>
          requestApi(
            `/api/notes/${encodeURIComponent(String(args.target))}/park`,
            { method: "POST", body: payload },
          ),
        () => getStore().parkNote(args.target, payload),
      );
    }

    case "focus_drawer_pull": {
      const id =
        args.id === undefined || args.id === null || String(args.id).trim() === ""
          ? null
          : args.id;
      const payload = args.slot === undefined ? {} : { slot: args.slot };
      const pathname = id
        ? `/api/drawer/${encodeURIComponent(String(id))}/pull`
        : "/api/drawer/pull";
      return withFallback(
        () => requestApi(pathname, { method: "POST", body: payload }),
        () => getStore().pullFromDrawer(id, payload),
      );
    }

    case "focus_drawer_complete": {
      if (args.id === undefined || args.id === null || String(args.id).trim() === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "id 必填：木匣事项 id",
        };
      }
      const action = args.action === undefined ? "complete" : args.action;
      if (!["complete", "undo"].includes(action)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "action 必须是 complete 或 undo",
        };
      }
      const cleanId = String(args.id).trim();
      if (action === "undo") {
        return withFallback(
          () =>
            requestApi(
              `/api/drawer/${encodeURIComponent(cleanId)}/uncomplete`,
              { method: "POST" },
            ),
          () => getStore().uncompleteDrawerItem(cleanId),
        );
      }
      return withFallback(
        () =>
          requestApi(`/api/drawer/${encodeURIComponent(cleanId)}/complete`, {
            method: "POST",
          }),
        () => getStore().completeDrawerItem(cleanId),
      );
    }

    case "focus_daily_list":
      return withFallback(
        () => requestApi("/api/daily"),
        () => getStore().listDaily(),
      );

    case "focus_daily_add": {
      const payload = {
        title: args.title,
        detail: args.detail,
        source: args.source === undefined ? "antigravity" : args.source,
      };
      return withFallback(
        () => requestApi("/api/daily", { method: "POST", body: payload }),
        () => getStore().addDaily(payload),
      );
    }

    case "focus_daily_check": {
      if (args.id === undefined || args.id === null || args.id === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "id 必填：日课 id",
        };
      }
      const status = args.status === undefined ? "done" : args.status;
      return withFallback(
        () =>
          requestApi(`/api/daily/${encodeURIComponent(String(args.id))}/check`, {
            method: "POST",
            body: { status },
          }),
        () => getStore().checkDaily(args.id, { status }),
      );
    }

    case "focus_daily_hang": {
      if (args.id === undefined || args.id === null || args.id === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "id 必填：日课 id",
        };
      }
      const payload = args.slot === undefined ? {} : { slot: args.slot };
      return withFallback(
        () =>
          requestApi(`/api/daily/${encodeURIComponent(String(args.id))}/hang`, {
            method: "POST",
            body: payload,
          }),
        () => getStore().hangDaily(args.id, payload),
      );
    }

    case "focus_daily_remove": {
      if (args.id === undefined || args.id === null || args.id === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "id 必填：日课 id",
        };
      }
      return withFallback(
        () =>
          requestApi(`/api/daily/${encodeURIComponent(String(args.id))}`, {
            method: "DELETE",
          }),
        () => getStore().removeDaily(args.id),
      );
    }

    case "focus_project_list":
      return withFallback(
        () => requestApi("/api/projects"),
        () => getStore().listProjects(),
      );

    case "focus_project_slice": {
      if (
        args.projectTitle === undefined ||
        args.projectTitle === null ||
        args.projectTitle === ""
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "projectTitle 必填：长期主线隔板标题",
        };
      }
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "steps 必填：1..12 个微步骤字符串",
        };
      }
      const payload = {
        projectTitle: args.projectTitle,
        steps: args.steps,
        color: args.color,
        pocketTitle: args.pocketTitle,
        hangFirst: args.hangFirst === undefined ? true : args.hangFirst,
      };
      return withFallback(
        () =>
          requestApi("/api/projects/slice", {
            method: "POST",
            body: payload,
          }),
        () => getStore().sliceProject(payload),
      );
    }

    case "focus_note_slice": {
      if (
        args.target === undefined ||
        args.target === null ||
        args.target === ""
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "target 必填：便签 id 或 slot 1/2/3",
        };
      }
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "steps 必填：1..12 个微步骤字符串",
        };
      }
      const payload = {
        steps: args.steps,
        projectTitle: args.projectTitle,
        color: args.color,
        pocketTitle: args.pocketTitle,
      };
      return withFallback(
        () =>
          requestApi(
            `/api/notes/${encodeURIComponent(String(args.target))}/slice`,
            { method: "POST", body: payload },
          ),
        () => getStore().sliceNote(args.target, payload),
      );
    }

    case "focus_project_archive": {
      if (args.id === undefined || args.id === null || args.id === "") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "id 必填：项目隔板 id",
        };
      }
      return withFallback(
        () =>
          requestApi(
            `/api/projects/${encodeURIComponent(String(args.id))}/archive`,
            { method: "POST" },
          ),
        () => getStore().archiveProject(args.id),
      );
    }

    case "focus_project_pocket": {
      const action = args.action;
      if (!["add", "rename", "remove"].includes(action)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "action 必填：add / rename / remove",
        };
      }
      if (
        args.projectId === undefined ||
        args.projectId === null ||
        args.projectId === ""
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "projectId 必填：项目隔板 id",
        };
      }
      const projectId = String(args.projectId);
      const pocketId =
        args.pocketId === undefined ||
        args.pocketId === null ||
        String(args.pocketId).trim() === ""
          ? null
          : String(args.pocketId);
      const title =
        args.title === undefined || args.title === null
          ? ""
          : String(args.title).trim();

      if (action === "add" || action === "rename") {
        if (!title) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_INPUT",
            error: "title 必填：牌袋标题",
          };
        }
      }
      if ((action === "rename" || action === "remove") && !pocketId) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "pocketId 必填：牌袋 id",
        };
      }

      const basePath = `/api/projects/${encodeURIComponent(projectId)}/pockets`;
      if (action === "add") {
        return withFallback(
          () =>
            requestApi(basePath, {
              method: "POST",
              body: { title },
            }),
          () => getStore().addPocket(projectId, { title }),
        );
      }
      if (action === "rename") {
        return withFallback(
          () =>
            requestApi(
              `${basePath}/${encodeURIComponent(pocketId)}`,
              { method: "PATCH", body: { title } },
            ),
          () => getStore().updatePocket(projectId, pocketId, { title }),
        );
      }
      return withFallback(
        () =>
          requestApi(`${basePath}/${encodeURIComponent(pocketId)}`, {
            method: "DELETE",
          }),
        () => getStore().removePocket(projectId, pocketId),
      );
    }

    case "focus_peek_clothesline": {
      const numeric = Number(args.durationMs);
      const durationMs =
        Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 4000;
      try {
        return await requestApi("/api/ui/peek", {
          method: "POST",
          body: { durationMs, reason: "mcp_peek" },
        });
      } catch {
        return {
          ok: false,
          status: 503,
          code: "API_UNAVAILABLE",
          error:
            "Focus-Line 桌面 API 未运行；peek 需要本地 API 或桌面应用启动后才能触发展示。",
        };
      }
    }

    case "focus_snapshot": {
      const action = args.action === undefined ? "export" : args.action;
      if (!["export", "restore"].includes(action)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "action 必须是 export 或 restore",
        };
      }

      if (action === "export") {
        const note = typeof args.note === "string" ? args.note : "";
        const parsedLimit =
          args.historyLimit === undefined
            ? 20
            : Number.parseInt(args.historyLimit, 10);
        const historyLimit =
          Number.isFinite(parsedLimit) && parsedLimit >= 0
            ? Math.min(parsedLimit, 100)
            : 20;
        const collapsible = args.collapsible !== false;
        const query = new URLSearchParams({
          historyLimit: String(historyLimit),
          collapsible: collapsible ? "1" : "0",
        });
        if (note) query.set("note", note);

        const exportLocal = async () => {
          const res = await getStore().exportSnapshot({ note, historyLimit });
          if (res.ok && !collapsible) {
            res.markdown = formatSnapshotMarkdown(res.snapshot, {
              collapsible: false,
            });
          }
          return res;
        };

        try {
          const apiRes = await requestApi(`/api/snapshot?${query.toString()}`);
          if (apiRes && apiRes.code !== "NOT_FOUND") {
            return apiRes;
          }
          return await exportLocal();
        } catch {
          return await exportLocal();
        }
      }

      if (
        args.snapshot === undefined ||
        args.snapshot === null ||
        args.snapshot === ""
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error:
            "restore 需要传入 snapshot（快照对象、JSON 字符串或整篇 Bug 单 Markdown）",
        };
      }
      if (
        typeof args.targetDataDir !== "string" ||
        args.targetDataDir.trim().length === 0
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_INPUT",
          error: "restore 需要传入 targetDataDir（隔离复现目录路径）",
        };
      }

      const resolvedTarget = path.resolve(args.targetDataDir.trim());
      const sameAsLive =
        process.platform === "win32"
          ? resolvedTarget.toLowerCase() === DEFAULT_LIVE_DATA_DIR.toLowerCase()
          : resolvedTarget === DEFAULT_LIVE_DATA_DIR;
      if (sameAsLive) {
        return {
          ok: false,
          status: 400,
          code: "LIVE_DATA_PROTECTED",
          error: `拒绝覆盖默认真实数据目录 ${DEFAULT_LIVE_DATA_DIR}；请传入独立的临时复现目录 targetDataDir。`,
        };
      }

      const targetStore = new FocusStore({ dataDir: resolvedTarget });
      const restored = await targetStore.importSnapshot(args.snapshot);
      if (!restored.ok) return restored;
      return {
        ...restored,
        targetDataDir: resolvedTarget,
      };
    }

    default:
      return null;
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: "2.0", id, error });
}

function chooseProtocolVersion(requested) {
  return requested === "2024-11-05" || requested === "2025-03-26"
    ? requested
    : "2024-11-05";
}

async function handleMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = hasId ? message.id : null;
  const method = message.method;

  if (typeof method !== "string") {
    if (hasId) sendError(id, -32600, "Invalid Request: method must be a string");
    return;
  }

  // JSON-RPC notifications never receive a response.
  if (method.startsWith("notifications/")) {
    return;
  }

  if (!hasId) {
    // Unknown notifications are ignored rather than answered.
    return;
  }

  const params = message.params;

  switch (method) {
    case "initialize": {
      const requested = params && params.protocolVersion;
      sendResult(id, {
        protocolVersion: chooseProtocolVersion(requested),
        capabilities: { tools: {} },
        serverInfo: { name: "focus-line", version: "1.0.0" },
      });
      return;
    }

    case "ping":
      sendResult(id, {});
      return;

    case "tools/list":
      sendResult(id, { tools: TOOLS });
      return;

    case "tools/call": {
      const name = params && params.name;
      if (typeof name !== "string" || name.length === 0) {
        sendError(id, -32602, "Invalid params: tools/call requires a tool name");
        return;
      }

      const known = TOOLS.some((tool) => tool.name === name);
      if (!known) {
        sendResult(id, {
          content: [
            {
              type: "text",
              text: `Unknown Focus-Line tool: ${name}. Available tools: ${TOOLS.map((tool) => tool.name).join(", ")}`,
            },
          ],
          isError: true,
        });
        return;
      }

      const args =
        params.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? params.arguments
          : {};

      try {
        const result = await executeTool(name, args);
        sendResult(id, toolContent(result));
      } catch (error) {
        sendResult(id, {
          content: [
            {
              type: "text",
              text: `Focus-Line tool error: ${error.message}`,
            },
          ],
          isError: true,
        });
      }
      return;
    }

    default:
      sendError(id, -32601, `Method not found: ${method}`);
  }
}

let pending = 0;
let stdinClosed = false;
let exiting = false;

async function flushAndExit() {
  if (exiting) return;
  exiting = true;
  await new Promise((resolve) => {
    process.stdout.write("", resolve);
  });
  process.exit(0);
}

function maybeFinish() {
  if (stdinClosed && pending === 0) {
    void flushAndExit();
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  pending += 1;

  void (async () => {
    try {
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        sendError(null, -32700, "Parse error");
        return;
      }
      await handleMessage(message);
    } catch (error) {
      process.stderr.write(`Focus-Line MCP error: ${error.stack || error}\n`);
    } finally {
      pending -= 1;
      maybeFinish();
    }
  })();
});

rl.on("close", () => {
  stdinClosed = true;
  maybeFinish();
});

process.on("uncaughtException", (error) => {
  process.stderr.write(`Focus-Line MCP fatal error: ${error.stack || error}\n`);
  process.exit(1);
});

process.on("unhandledRejection", (error) => {
  process.stderr.write(`Focus-Line MCP fatal rejection: ${error.stack || error}\n`);
  process.exit(1);
});
