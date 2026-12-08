#!/usr/bin/env node
/**
 * Focus-Line MCP server (JSON-RPC 2.0 over newline-delimited JSON on stdio).
 *
 * stdout is reserved exclusively for JSON-RPC messages. Anything fatal goes
 * to stderr. Tool calls try the live desktop API first (600 ms) so the
 * clothesline animates, then fall back to the local FocusStore.
 */

import readline from "node:readline";

import { FocusStore } from "../core/store.mjs";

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
      "挂一张新的专注便签。晾衣绳最多 3 张；满 3 张时会被拒绝并返回 CLOTHESLINE_FULL 提醒，智能体必须转告用户先完成眼前的事，不要再增加任务。Hang one new focus note (max 3). A fourth note is rejected with a full reminder payload.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description:
            "便签标题，必填，最多 80 字。Required note title, up to 80 characters.",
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
          description: "便签颜色。Note color.",
        },
        slot: {
          type: "integer",
          enum: [1, 2, 3],
          description:
            "希望使用的空位；已占用或省略时自动选择最小空位。Preferred free slot.",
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
      "完成一张便签：从晾衣绳取下并写入完成历史，释放一个空位。Complete a note by id or slot, freeing a slot and recording history.",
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
];

function buildToolText(result) {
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
      return withFallback(
        () =>
          requestApi(
            `/api/notes/${encodeURIComponent(String(args.target))}/complete`,
            { method: "POST" },
          ),
        () => getStore().completeNote(args.target),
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
