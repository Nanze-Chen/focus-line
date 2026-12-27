/**
 * Focus-Line local HTTP + SSE API.
 *
 * The API is deliberately dependency-free so the Electron overlay, the CLI,
 * the MCP server and browser previews can all talk to the same tiny service.
 */

import http from "node:http";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_PROJECT_BAYS,
  MAX_SLOTS,
  SNAPSHOT_SCHEMA,
  formatSnapshotMarkdown,
} from "../core/store.mjs";
import { FocusSyncManager } from "../core/sync.mjs";
import {
  buildFullReminder,
  buildProjectBaysFullReminder,
} from "../core/messages.mjs";

export const DEFAULT_PORT = 17373;

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const STORE_EVENTS = [
  "note_added",
  "note_completed",
  "note_removed",
  "note_updated",
  "limit_rejected",
  "drawer_updated",
  "drawer_completed",
  "drawer_uncompleted",
  "note_parked",
  "daily_updated",
  "projects_updated",
  "project_limit_rejected",
  "sync_applied",
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function setCors(res) {
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    res.setHeader(name, value);
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
  });
  res.end(body);
}

function methodNotAllowed(res, allow) {
  res.setHeader("Allow", allow);
  sendJson(res, 405, {
    ok: false,
    code: "METHOD_NOT_ALLOWED",
    error: `该方法不被支持，请使用：${allow}`,
  });
}

function notFound(res, message = "接口不存在") {
  sendJson(res, 404, {
    ok: false,
    code: "NOT_FOUND",
    error: message,
  });
}

function mimeFor(file) {
  return (
    MIME_TYPES[path.extname(file).toLowerCase()] ||
    "application/octet-stream"
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (tooLarge) {
        reject(
          new HttpError(
            413,
            "PAYLOAD_TOO_LARGE",
            `请求体不能超过 ${MAX_BODY_BYTES} 字节`,
          ),
        );
        return;
      }

      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }

      try {
        const parsed = JSON.parse(raw);
        resolve(
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {},
        );
      } catch (error) {
        reject(
          new HttpError(
            400,
            "INVALID_JSON",
            `请求体不是合法的 JSON：${error.message}`,
          ),
        );
      }
    });

    req.on("error", (error) => reject(error));
  });
}

function isLoopback(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

// Local command-line clients have no Origin. Browser requests must match
// both our actual listener and the origin of the page opening the connection.
function localExchangeRequest(req) {
  if (!isLoopback(req.socket.remoteAddress) || !isLoopback(req.socket.localAddress)) return false;
  const { host, origin, referer } = req.headers;
  const port = req.socket.localPort;
  if (!["127.0.0.1", "localhost", "[::1]"].some((name) => host === name + ":" + port)) return false;
  if (!req.url.startsWith("/") || req.url.startsWith("//")) return false;
  const expected = "http://" + host;
  if (origin !== undefined && origin !== expected) return false;
  if (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") return false;
  if (referer !== undefined && URL.parse(referer)?.origin !== expected) return false;
  return true;
}

function buildSchema({ host, port, hasExchange = false }) {
  const sampleNotes = [
    {
      id: "note_8a1b2c3d",
      slot: 1,
      title: "完成项目提案",
      detail: "先写完第一版，不追求完美",
      color: "cream",
      source: "manual",
      createdAt: "2025-01-01T09:00:00.000Z",
    },
    {
      id: "note_4e5f6a7b",
      slot: 2,
      title: "回复重要邮件",
      detail: "只处理最必要的一封",
      color: "sage",
      source: "antigravity",
      createdAt: "2025-01-01T09:01:00.000Z",
    },
    {
      id: "note_9c8d7e6f",
      slot: 3,
      title: "整理本周计划",
      detail: "写完三件最重要的事就停",
      color: "apricot",
      source: "moss",
      createdAt: "2025-01-01T09:02:00.000Z",
    },
  ];

  const reminder = buildFullReminder({
    attemptedTask: "再开一个新项目",
    currentNotes: sampleNotes,
  });

  const sampleDrawer = [
    {
      id: "drawer_1a2b3c4d",
      title: "整理下季度资料",
      detail: "等这周忙完再开始",
      color: "sage",
      source: "manual",
      parkedAt: "2025-01-01T09:05:00.000Z",
      reason: "暂时卡住，先腾出专注位",
    },
  ];

  const sampleDaily = {
    id: "daily_1a2b3c4d",
    title: "晨间冥想",
    detail: "十分钟，做完就收工",
    source: "manual",
    createdAt: "2025-01-01T09:00:00.000Z",
    completedDates: [],
    skippedDates: [],
    todayStatus: "pending",
    hungNote: null,
    hungSlot: null,
    streak: 0,
    recent7: [
      { dateKey: "2024-12-27", isToday: false, status: "missed" },
      { dateKey: "2024-12-28", isToday: false, status: "missed" },
      { dateKey: "2024-12-29", isToday: false, status: "missed" },
      { dateKey: "2024-12-30", isToday: false, status: "missed" },
      { dateKey: "2024-12-31", isToday: false, status: "missed" },
      { dateKey: "2025-01-01", isToday: false, status: "missed" },
      { dateKey: "2025-01-02", isToday: true, status: "pending" },
    ],
  };

  const limitRejection = {
    ok: false,
    status: 409,
    code: "CLOTHESLINE_FULL",
    reason: "MAX_FOCUS_LIMIT_REACHED",
    canAdd: false,
    count: 3,
    maxSlots: 3,
    remainingSlots: 0,
    isFull: true,
    attemptedTask: "再开一个新项目",
    currentNotes: sampleNotes,
    shouldRemindUser: true,
    reminder,
  };

  const sampleProjects = [
    {
      id: "proj_1a2b3c4d",
      title: "小红书外发方案设计",
      color: "sage",
      status: "active",
      createdAt: "2025-01-01T09:00:00.000Z",
      archivedAt: null,
      drawerCount: 2,
      activeNoteCount: 1,
      activeSlots: [2],
      needsNextStep: false,
    },
    {
      id: "proj_2b3c4d5e",
      title: "奥德赛计划",
      color: "apricot",
      status: "active",
      createdAt: "2025-01-01T09:01:00.000Z",
      archivedAt: null,
      drawerCount: 0,
      activeNoteCount: 0,
      activeSlots: [],
      needsNextStep: true,
    },
    {
      id: "proj_3c4d5e6f",
      title: "个人作品集整理",
      color: "cream",
      status: "active",
      createdAt: "2025-01-01T09:02:00.000Z",
      archivedAt: null,
      drawerCount: 1,
      activeNoteCount: 0,
      activeSlots: [],
      needsNextStep: false,
    },
    {
      id: "proj_4d5e6f7a",
      title: "搬家准备",
      color: "sage",
      status: "active",
      createdAt: "2025-01-01T09:03:00.000Z",
      archivedAt: null,
      drawerCount: 0,
      activeNoteCount: 0,
      activeSlots: [],
      needsNextStep: true,
    },
  ];

  const projectBaysReminder = buildProjectBaysFullReminder({
    attemptedProjectTitle: "再开第五条并行主线",
    activeProjects: sampleProjects,
    maxProjectBays: MAX_PROJECT_BAYS,
  });

  const projectBaysRejection = {
    ok: false,
    status: 409,
    code: "PROJECT_BAYS_FULL",
    reason: "MAX_ACTIVE_PROJECTS_REACHED",
    canAddProject: false,
    activeCount: 4,
    maxProjectBays: MAX_PROJECT_BAYS,
    remainingBays: 0,
    isBaysFull: true,
    attemptedProjectTitle: "再开第五条并行主线",
    activeProjects: sampleProjects,
    shouldRemindUser: true,
    reminder: projectBaysReminder,
  };

  return {
    ok: true,
    service: "focus-line",
    version: "1.0.0",
    protocol: "http+sse",
    baseUrl: `http://${host}:${port}`,
    maxSlots: MAX_SLOTS,
    maxProjectBays: MAX_PROJECT_BAYS,
    philosophy:
      "晾衣绳最多同时挂 3 张专注便签；主线木匣最多同时有 4 条 active 长期主线（散笺不占格位）。超过上限时必须拒绝，并提醒用户先完成或结项归档，不要再增加新的并行战场。",
    cors: CORS_HEADERS,
    endpoints: [
      ...(hasExchange ? [
        {
          method: "GET",
          path: "/api/exchange",
          description: "仅限本机同源读取任务动态。可传 refresh=1 请求刷新。",
        },
        {
          method: "POST",
          path: "/api/exchange/refresh",
          description: "仅限本机同源手动刷新任务动态。",
        },
      ] : []),
      {
        method: "GET",
        path: "/api/health",
        description: "服务健康检查与版本信息。",
        response: {
          ok: true,
          service: "focus-line",
          version: "1.0.0",
          maxSlots: 3,
          port,
        },
      },
      {
        method: "GET",
        path: "/api/notes",
        description: "列出当前 0..3 张专注便签，按 slot 升序。",
        response: {
          ok: true,
          notes: [sampleNotes[0]],
          count: 1,
          maxSlots: 3,
          remainingSlots: 2,
          isFull: false,
          canAdd: true,
          statusMessage: "晾衣绳上还有 2 个空位，保持专注。",
        },
      },
      {
        method: "POST",
        path: "/api/notes",
        description:
          "添加一张专注便签。满 3 张时返回 409 CLOTHESLINE_FULL 且不修改状态。",
        request: {
          contentType: "application/json",
          body: {
            title: "完成项目提案",
            detail: "先写完第一版",
            source: "manual",
            color: "cream",
            slot: 1,
            projectId: "proj_xxxxxxxx",
            pocketId: "pock_xxxxxxxx",
            pocketTitle: "改简历找公司",
            resonance: { token: "甲", role: "feeds" },
          },
          required: ["title"],
        },
        statuses: {
          201: "NOTE_ADDED",
          400: "INVALID_INPUT",
          409: "CLOTHESLINE_FULL",
        },
        response: {
          ok: true,
          status: 201,
          code: "NOTE_ADDED",
          note: sampleNotes[0],
          count: 1,
          maxSlots: 3,
          remainingSlots: 2,
          isFull: false,
          canAdd: true,
          agentMessage: "已把「完成项目提案」挂到 1 号位。",
          spokenText: "好，已经把完成项目提案挂到第1号位了。",
        },
      },
      {
        method: "GET",
        path: "/api/guard",
        description: "检查是否还能添加便签；满时返回 reminder。",
        response: {
          ok: true,
          canAdd: false,
          isFull: true,
          count: 3,
          maxSlots: 3,
          remainingSlots: 0,
          currentNotes: sampleNotes,
          shouldRemindUser: true,
          reminder,
        },
      },
      {
        method: "GET",
        path: "/api/can-add",
        description: "GET /api/guard 的别名。",
      },
      {
        method: "PATCH",
        path: "/api/notes/:idOrSlot",
        description: "按便签 id 或 slot（1/2/3）更新 title、detail、color。传 nextTaskId 预选纸匣任务的 taskId，传 null 取消。可传 expectedUpdatedAt 防止覆盖较新的编辑。",
        request: {
          contentType: "application/json",
          body: { title: "新的标题", detail: "新的说明", color: "sage" },
        },
        statuses: {
          200: "NOTE_UPDATED",
          400: "INVALID_INPUT",
          404: "NOTE_NOT_FOUND",
          409: "NEXT_RESERVED | NEXT_UNAVAILABLE | STALE_NOTE",
        },
      },
      {
        method: "POST",
        path: "/api/notes/:idOrSlot/complete",
        description:
          "完成便签：从晾衣绳取下并写入完成历史。预选任务优先于 autoPull，在原夹位接上，失效则留空。无预选时 autoPull 支持 boolean 或 \"off\" | \"same-project\" | \"any\"（默认 \"any\"，桌面端默认传 \"off\" 留空并在 suggestions 返回最多 3 张非阻塞智能推荐候选签）。",
        request: {
          contentType: "application/json",
          body: { autoPull: "off" },
        },
        statuses: {
          200: "NOTE_COMPLETED",
          400: "INVALID_INPUT",
          404: "NOTE_NOT_FOUND",
        },
      },
      {
        method: "DELETE",
        path: "/api/notes/:idOrSlot",
        description: "移除便签，但不写入完成历史。",
        statuses: { 200: "NOTE_REMOVED", 404: "NOTE_NOT_FOUND" },
      },
      {
        method: "GET",
        path: "/api/history",
        description: "最近的完成历史，支持 ?limit=20（最多 100）。",
        query: { limit: { type: "integer", default: 20, minimum: 1, maximum: 100 } },
      },
      {
        method: "GET",
        path: "/api/drawer",
        description:
          "列出暂存抽屉里的待办，FIFO 顺序：索引 0 是下一次自动补位的便签。",
        response: { ok: true, items: sampleDrawer, count: 1 },
      },
      {
        method: "POST",
        path: "/api/drawer",
        description:
          "把暂时不做、但以后要做的事放进暂存抽屉；不占用 3 个专注位。",
        request: {
          contentType: "application/json",
          body: {
            title: "整理下季度资料",
            detail: "等这周忙完再开始",
            color: "sage",
            source: "manual",
            reason: "暂时卡住",
          },
          required: ["title"],
        },
        statuses: { 201: "DRAWER_ADDED", 400: "INVALID_INPUT" },
        response: {
          ok: true,
          status: 201,
          code: "DRAWER_ADDED",
          item: sampleDrawer[0],
          drawerCount: 1,
        },
      },
      {
        method: "PATCH",
        path: "/api/drawer/:id",
        description: "更新暂存抽屉里的 title、detail、color。传 pocketId 在同一主线归袋，传 null 移出牌袋。可传 expectedUpdatedAt 防止覆盖新编辑。布尔值 deferToday、waitingForAgent 可分别开启或解除今日暂缓、等待 Agent。",
        request: {
          contentType: "application/json",
          body: { title: "新的标题", detail: "新的说明", color: "apricot" },
        },
        statuses: {
          200: "DRAWER_UPDATED",
          409: "STALE_NOTE",
          400: "INVALID_INPUT",
          404: "DRAWER_ITEM_NOT_FOUND",
        },
      },
      {
        method: "DELETE",
        path: "/api/drawer/:id",
        description: "从暂存抽屉移除一件事。",
        statuses: { 200: "DRAWER_REMOVED", 404: "DRAWER_ITEM_NOT_FOUND" },
      },
      {
        method: "POST",
        path: "/api/drawer/:id/complete",
        description:
          "在木匣内直接标记某事项已完成：移出暂存抽屉、记入完成历史、解锁关联的合符信物步骤，且不占用晾衣绳 3 个位置、不触发自动补位。",
        statuses: { 200: "DRAWER_COMPLETED", 404: "DRAWER_ITEM_NOT_FOUND" },
      },
      {
        method: "POST",
        path: "/api/drawer/:id/uncomplete",
        description:
          "撤销木匣内刚才的直接完成操作：从完成历史撤回并放回木匣原来的位置。",
        statuses: { 200: "DRAWER_UNCOMPLETED", 404: "DRAWER_UNDO_NOT_FOUND" },
      },
      {
        method: "GET",
        path: "/api/suggestions",
        description:
          "返回最多 limit（默认 3）张空夹位顺手推荐候选签（自动过滤已预选、暂缓和等待项，优先刚解锁信物、同主线同牌袋、其他未上绳主线首步、最新散笺）。",
        query: {
          projectId: { type: "string" },
          pocketId: { type: "string" },
          limit: { type: "integer", default: 3, minimum: 1, maximum: 12 },
        },
      },
      {
        method: "POST",
        path: "/api/drawer/:id/pull",
        description:
          "将指定便签挂回绳上并解除暂缓和等待。已被预选的便签请先取消预选。",
        request: {
          contentType: "application/json",
          body: { slot: 1 },
        },
        statuses: {
          200: "DRAWER_PULLED",
          404: "DRAWER_ITEM_NOT_FOUND",
          409: "CLOTHESLINE_FULL | NEXT_RESERVED",
        },
      },
      {
        method: "POST",
        path: "/api/drawer/pull",
        description:
          "挂上纸匣里首个可执行的便签，跳过已预选、暂缓和等待中的便签。",
        statuses: {
          200: "DRAWER_PULLED",
          404: "DRAWER_EMPTY",
          409: "CLOTHESLINE_FULL | NO_READY_ITEM",
        },
      },
      {
        method: "POST",
        path: "/api/notes/:idOrSlot/park",
        description:
          "把卡住/等待中的便签从晾衣绳取下来，放进暂存抽屉，释放专注位但不写入完成历史。普通便签可传 deferToday 或 waitingForAgent 为 true。可传 expectedUpdatedAt 校验版本。",
        request: {
          contentType: "application/json",
          body: { reason: "暂时卡住，先腾出专注位" },
        },
        statuses: { 200: "NOTE_PARKED", 400: "INVALID_INPUT", 404: "NOTE_NOT_FOUND", 409: "STALE_NOTE" },
      },
      {
        method: "POST",
        path: "/api/ui/peek",
        description: "广播 ui_peek SSE 事件，让桌面晾衣绳短暂展示。",
        request: {
          contentType: "application/json",
          body: { durationMs: 4000, reason: "manual_peek" },
        },
        response: { ok: true, code: "PEEK_TRIGGERED" },
      },
      {
        method: "GET",
        path: "/api/daily",
        description:
          "列出今日日课（每日固定任务），包含 todayStatus、streak、recent7 七日渐微点与 04:00 逻辑日。",
        response: {
          ok: true,
          dateKey: "2025-01-02",
          rolloverHour: 4,
          items: [sampleDaily],
          totalCount: 1,
          doneCount: 0,
          skippedCount: 0,
          settledCount: 0,
          pendingCount: 1,
          allSettled: false,
          summaryText: "2025-01-02 共有 1 项日课……",
          spokenText: "今天有1项日课……",
        },
      },
      {
        method: "POST",
        path: "/api/daily",
        description:
          "新增一项每日固定任务。日课每天自动重置，不累积昨天的欠账。",
        request: {
          contentType: "application/json",
          body: {
            title: "晨间冥想",
            detail: "十分钟",
            source: "manual",
          },
          required: ["title"],
        },
        statuses: { 201: "DAILY_ADDED", 400: "INVALID_INPUT" },
      },
      {
        method: "PATCH",
        path: "/api/daily/:id",
        description:
          "更新日课的 title / detail；若该日课正挂在晾衣绳上，会同步更新对应便签。",
        request: {
          contentType: "application/json",
          body: { title: "新的标题", detail: "新的说明" },
        },
        statuses: {
          200: "DAILY_UPDATED",
          400: "INVALID_INPUT",
          404: "DAILY_NOT_FOUND",
        },
      },
      {
        method: "DELETE",
        path: "/api/daily/:id",
        description:
          "删除日课模板；已挂在晾衣绳上的对应便签会保留，但解除日课联动。",
        statuses: { 200: "DAILY_REMOVED", 404: "DAILY_NOT_FOUND" },
      },
      {
        method: "POST",
        path: "/api/daily/:id/check",
        description:
          "标记日课为 done / skip / undo（省略 status 时自动切换）。日课完成或跳过时，会同步取下挂在晾衣绳上的联动便签；done 时若抽屉非空还会自动补位。",
        request: {
          contentType: "application/json",
          body: { status: "done" },
          status: { enum: ["done", "skip", "undo"] },
        },
        statuses: {
          200: "DAILY_CHECKED",
          400: "INVALID_INPUT",
          404: "DAILY_NOT_FOUND",
        },
      },
      {
        method: "POST",
        path: "/api/daily/:id/hang",
        description:
          "把未完成的日课临时挂到晾衣绳的空位；仍严格限制最多 3 张便签。",
        request: {
          contentType: "application/json",
          body: { slot: 1 },
        },
        statuses: {
          201: "DAILY_HUNG",
          404: "DAILY_NOT_FOUND",
          409: "DAILY_ALREADY_HUNG | CLOTHESLINE_FULL",
        },
      },
      {
        method: "GET",
        path: "/api/projects",
        description:
          "列出长期主线隔板（项目纸匣）。默认只返回 status=active 的项目；?includeArchived=1 时连归档项目一起返回。每个项目带 drawerCount、activeNoteCount、activeSlots 与 needsNextStep（空匣续弦）。同时返回 4 格主线木匣的 maxProjectBays / remainingBays / isBaysFull / canAddProject。",
        query: {
          includeArchived: {
            type: "boolean",
            default: false,
            description: "传 1 / true 时包含已归档项目。",
          },
        },
        response: {
          ok: true,
          projects: [
            {
              id: "proj_1a2b3c4d",
              title: "小红书外发方案设计",
              color: "sage",
              status: "active",
              createdAt: "2025-01-01T09:00:00.000Z",
              archivedAt: null,
              drawerCount: 2,
              activeNoteCount: 1,
              activeSlots: [2],
              needsNextStep: false,
            },
          ],
          activeCount: 1,
          maxProjectBays: 4,
          remainingBays: 3,
          isBaysFull: false,
          canAddProject: true,
          needsNextStepCount: 0,
        },
      },
      {
        method: "POST",
        path: "/api/projects",
        description:
          "新建长期主线隔板；title 必填（1..60 字），color 省略时按 sage/apricot/cream 轮换。同名 active 项目会幂等复用并返回 200 PROJECT_EXISTS，即使 4/4 已满也允许复用。已有 4 条 active 主线时新建第 5 条返回 409 PROJECT_BAYS_FULL，且状态保持不变。",
        request: {
          contentType: "application/json",
          body: { title: "小红书外发方案设计", color: "sage" },
          required: ["title"],
        },
        statuses: {
          200: "PROJECT_EXISTS",
          201: "PROJECT_ADDED",
          400: "INVALID_INPUT",
          409: "PROJECT_BAYS_FULL",
        },
      },
      {
        method: "POST",
        path: "/api/projects/slice",
        description:
          "Agent 陪拆：创建/复用主线隔板并批量放入 1..12 个微步骤；hangFirst !== false 且有空位时第一步直接挂绳，其余进项目纸匣；绳满时不报 409，而是全部安全入匣。但主线木匣本身受 4 条 active Portfolio WIP 限制：已有 4 条时新建第 5 条返回 409 PROJECT_BAYS_FULL，且不改动 notes/drawer/projects；复用已有 active 主线或按 projectId 复用仍然成功。",
        request: {
          contentType: "application/json",
          body: {
            projectTitle: "小红书外发方案设计",
            steps: ["定选题", "写大纲", "出初稿"],
            color: "sage",
            hangFirst: true,
          },
          required: ["projectTitle", "steps"],
        },
        statuses: {
          201: "PROJECT_SLICED",
          400: "INVALID_INPUT",
          409: "PROJECT_BAYS_FULL",
        },
      },
      {
        method: "POST",
        path: "/api/projects/:id/pockets",
        description:
          "在一条主线项目下新增并行牌袋（sub-branch card pocket）。title 必填（1..36 字）；同一项目内按不区分大小写幂等复用，已存在时返回 200 POCKET_EXISTS。每条主线最多 12 个牌袋，超出返回 409 PROJECT_POCKETS_FULL。",
        request: {
          contentType: "application/json",
          body: { title: "改简历找公司" },
          required: ["title"],
        },
        statuses: {
          200: "POCKET_EXISTS",
          201: "POCKET_ADDED",
          400: "INVALID_INPUT",
          404: "PROJECT_NOT_FOUND",
          409: "PROJECT_POCKETS_FULL",
        },
      },
      {
        method: "PATCH",
        path: "/api/projects/:id/pockets/:pocketId",
        description:
          "重命名一个并行牌袋；title 必填（1..36 字），同项目内不允许与其他牌袋重名（不区分大小写）。",
        request: {
          contentType: "application/json",
          body: { title: "室内多智能体" },
          required: ["title"],
        },
        statuses: {
          200: "POCKET_UPDATED",
          400: "INVALID_INPUT",
          404: "PROJECT_NOT_FOUND | POCKET_NOT_FOUND",
        },
      },
      {
        method: "DELETE",
        path: "/api/projects/:id/pockets/:pocketId",
        description:
          "删除一个并行牌袋；原本归入该牌袋的便签与纸匣条目会解除 pocketId 归属，但任务本身仍保留在主线里（视为未分配的主脉）。",
        statuses: {
          200: "POCKET_REMOVED",
          404: "PROJECT_NOT_FOUND | POCKET_NOT_FOUND",
        },
      },
      {
        method: "PATCH",
        path: "/api/projects/:id",
        description:
          "更新项目隔板的 title / color / status。改 color 时会同步更新属于该项目的活动便签与纸匣条目。把 archived 项目恢复为 active 时若已有 4 条 active 主线，返回 409 PROJECT_BAYS_FULL。",
        request: {
          contentType: "application/json",
          body: { title: "新的主线名", color: "apricot", status: "active" },
        },
        statuses: {
          200: "PROJECT_UPDATED",
          400: "INVALID_INPUT",
          404: "PROJECT_NOT_FOUND",
          409: "PROJECT_BAYS_FULL",
        },
      },
      {
        method: "POST",
        path: "/api/projects/:id/archive",
        description:
          "归档一个完成或暂停的主线隔板：status 变为 archived、写入 archivedAt，从活跃项目标签页与空匣续弦提醒中移除，但保留项目来源。",
        statuses: { 200: "PROJECT_ARCHIVED", 404: "PROJECT_NOT_FOUND" },
      },
      {
        method: "DELETE",
        path: "/api/projects/:id",
        description:
          "删除项目隔板，并把引用它的活动便签与纸匣条目的 projectId 清空（保留任务本身）。",
        statuses: { 200: "PROJECT_REMOVED", 404: "PROJECT_NOT_FOUND" },
      },
      {
        method: "POST",
        path: "/api/notes/:idOrSlot/slice",
        description:
          "裁纸拆细：可传 expectedUpdatedAt 校验版本，避免覆盖修改。把晾衣绳上的粗便签拆成一条主线隔板 + 1..12 个微步骤。第一步原地替换该便签，其余按顺序进入项目纸匣。复用已有 active 主线永远成功；若需要新建第 5 条 active 主线则返回 409 PROJECT_BAYS_FULL 且不改动便签。",
        request: {
          contentType: "application/json",
          body: {
            projectTitle: "小红书外发方案设计",
            steps: ["定选题", "写大纲", "出初稿"],
            color: "sage",
          },
          required: ["steps"],
        },
        statuses: {
          200: "NOTE_SLICED",
          400: "INVALID_INPUT",
          404: "NOTE_NOT_FOUND",
          409: "PROJECT_BAYS_FULL | STALE_NOTE",
        },
      },
      {
        method: "GET",
        path: "/api/events",
        description:
          "SSE 事件流。连接后先收到 event: init（包含 notes、drawer、daily 与 projects），之后接收 note_added、note_completed、note_removed、note_updated、limit_rejected、drawer_updated、note_parked、daily_updated、projects_updated、project_limit_rejected、ui_peek。",
        contentType: "text/event-stream; charset=utf-8",
      },
      {
        method: "GET",
        path: "/api/snapshot",
        description:
          "导出程序版本、Git 元信息、桌面/渲染器实时 UI 状态与当前全量数据（projects/notes/drawer/daily/history）的自包含诊断快照（含可直接贴入 Linear / GitHub Bug 单的 Markdown 折叠块）。",
        query: {
          note: { type: "string", description: "可选现场备注（最多 500 字）" },
          historyLimit: {
            type: "integer",
            default: 20,
            minimum: 0,
            maximum: 100,
          },
          collapsible: {
            type: "boolean",
            default: true,
            description: "是否输出 Linear +++ 折叠块（传 0/false 输出平铺代码块）",
          },
        },
        statuses: { 200: "SNAPSHOT_EXPORTED", 400: "INVALID_INPUT" },
      },
      {
        method: "GET",
        path: "/api/schema",
        description: "本清单：供 Moss 等智能体自动发现接口与 409 提醒契约。",
      },
    ],
    models: {
      note: {
        id: "string (note_xxxxxxxx)",
        taskId: "string (stable task id)",
        updatedAt: "ISO-8601 string",
        nextTaskId: "optional stable task id",
        slot: "integer 1|2|3",
        title: "string, 1..80 chars after trim",
        detail: "string, 0..200 chars after trim",
        color: "cream|sage|apricot",
        source: "string (manual|antigravity|moss|...)",
        dailyId: "string (daily_xxxxxxxx) | null",
        projectId: "string (proj_xxxxxxxx) | null",
        pocketId: "string (pock_xxxxxxxx) | null",
        pocketTitle: "string, 1..36 chars (only when the pocket exists)",
        resonance: "Resonance | null",
        resonanceStatus: "waiting|unlocked|feeding|ready (only when resonance is set)",
        resonanceKey: "string (only when resonance is set)",
        createdAt: "ISO-8601 string",
      },
      resonance: {
        token: "string, 1..16 chars after stripping #/〔〕/[] wrappers",
        role: "feeds|awaits",
      },
      pocket: {
        id: "string (pock_xxxxxxxx)",
        title: "string, 1..36 chars after trim",
        createdAt: "ISO-8601 string",
        drawerCount: "integer: drawer items in this pocket",
        activeNoteCount: "integer: active clothesline notes in this pocket",
        activeSlots: "integer[]: slots where this pocket currently hangs",
        needsNextStep:
          "boolean: active project && pocket drawerCount === 0 && activeNoteCount === 0",
      },
      reminder: {
        headline: "string",
        agentMessage: "string: directive for text/chat agents",
        spokenText: "string: natural spoken Chinese for voice agents",
        uiToast: "string: short desktop toast",
        tone: "warm-firm-focus-coach",
      },
      drawerItem: {
        id: "string (drawer_xxxxxxxx)",
        taskId: "string (stable task id)",
        deferredUntil: "optional ISO-8601 string",
        waitingForAgent: "optional boolean",
        nextTaskId: "optional stable task id",
        title: "string, 1..80 chars after trim",
        detail: "string, 0..200 chars after trim",
        color: "cream|sage|apricot|null",
        projectId: "string (proj_xxxxxxxx) | null",
        pocketId: "string (pock_xxxxxxxx) | null",
        pocketTitle: "string, 1..36 chars (only when the pocket exists)",
        resonance: "Resonance | null",
        resonanceStatus: "waiting|unlocked|feeding|ready (only when resonance is set)",
        resonanceKey: "string (only when resonance is set)",
        source: "string (manual|antigravity|moss|...)",
        parkedAt: "ISO-8601 string",
        reason: "string, 0..120 chars after trim",
      },
      project: {
        id: "string (proj_xxxxxxxx)",
        title: "string, 1..60 chars after trim",
        color: "cream|sage|apricot",
        status: "active|archived",
        createdAt: "ISO-8601 string",
        archivedAt: "ISO-8601 string|null",
        pockets: "Pocket[]: parallel sub-branch card pockets under this project bay",
        pocketCount: "integer: 0..12",
        unassignedDrawerCount:
          "integer: drawer items in this project without a valid pocket",
        drawerCount: "integer: drawer items belonging to this project",
        activeNoteCount: "integer: active clothesline notes belonging to this project",
        activeSlots: "integer[]: slots where this project currently hangs",
        needsNextStep:
          "boolean: active && drawerCount === 0 && activeNoteCount === 0 (空匣续弦)",
      },
      dailyItem: {
        id: "string (daily_xxxxxxxx)",
        title: "string, 1..80 chars after trim",
        detail: "string, 0..200 chars after trim",
        source: "string (manual|antigravity|moss|...)",
        createdAt: "ISO-8601 string",
        completedDates: "string[] local YYYY-MM-DD, capped to the latest 60",
        skippedDates: "string[] local YYYY-MM-DD, capped to the latest 60",
        todayStatus: "pending|done|skipped",
        hungNote: "active note or null",
        hungSlot: "1|2|3|null",
        streak: "integer: consecutive done days, skipped days bridge without adding",
        recent7:
          "Array<{ dateKey, isToday, status: done|skipped|pending|missed }> (oldest -> today)",
      },
    },
    contracts: {
      CLOTHESLINE_FULL: {
        httpStatus: 409,
        code: "CLOTHESLINE_FULL",
        reason: "MAX_FOCUS_LIMIT_REACHED",
        description:
          "当晾衣绳已有 3 张便签时，任何添加请求都必须被拒绝，状态保持不变，并返回完整提醒。",
        reminderFields: {
          agentMessage: "给 Anti-Gravity 等文本智能体的明确指令",
          spokenText: "给 Moss 等语音智能体的自然中文口播，无 Markdown",
          uiToast: "桌面 UI Toast 文案",
        },
        exampleResponse: limitRejection,
      },
      PROJECT_BAYS_FULL: {
        httpStatus: 409,
        code: "PROJECT_BAYS_FULL",
        reason: "MAX_ACTIVE_PROJECTS_REACHED",
        maxProjectBays: MAX_PROJECT_BAYS,
        description:
          "主线木匣最多同时有 4 条 active 长期主线（散笺不占格位）。已有 4 条时，新建第 5 条 active 主线、把 archived 项目恢复为 active、或 sliceNote/updateNote 需要新建 active 主线，都会返回 409 PROJECT_BAYS_FULL，状态保持不变并返回完整提醒。复用已有 active 主线永远成功；archiveProject/removeProject 会释放一个格位。",
        reminderFields: {
          agentMessage: "给 Anti-Gravity 等文本智能体的明确指令",
          spokenText: "给 Moss 等语音智能体的自然中文口播，无 Markdown",
          uiToast: "桌面 UI Toast 文案",
        },
        exampleResponse: projectBaysRejection,
      },
    },
    errors: {
      INVALID_JSON: {
        httpStatus: 400,
        code: "INVALID_JSON",
        description: "请求体不是合法 JSON。",
      },
      INVALID_INPUT: {
        httpStatus: 400,
        code: "INVALID_INPUT",
        description: "title/detail/color 等字段不合法。",
      },
      NOTE_NOT_FOUND: {
        httpStatus: 404,
        code: "NOTE_NOT_FOUND",
        description: "找不到对应 id 或 slot 的便签。",
      },
      DRAWER_ITEM_NOT_FOUND: {
        httpStatus: 404,
        code: "DRAWER_ITEM_NOT_FOUND",
        description: "找不到对应 id 的暂存抽屉便签。",
      },
      DRAWER_EMPTY: {
        httpStatus: 404,
        code: "DRAWER_EMPTY",
        description: "暂存抽屉为空，无法 pull。",
      },
      DAILY_NOT_FOUND: {
        httpStatus: 404,
        code: "DAILY_NOT_FOUND",
        description: "找不到对应 id 的日课。",
      },
      DAILY_ALREADY_HUNG: {
        httpStatus: 409,
        code: "DAILY_ALREADY_HUNG",
        description: "这项日课已经挂在晾衣绳上了，不能重复挂。",
      },
      PROJECT_NOT_FOUND: {
        httpStatus: 404,
        code: "PROJECT_NOT_FOUND",
        description: "找不到对应 id 的项目隔板。",
      },
      POCKET_NOT_FOUND: {
        httpStatus: 404,
        code: "POCKET_NOT_FOUND",
        description: "找不到对应 id 的并行牌袋。",
      },
      PROJECT_POCKETS_FULL: {
        httpStatus: 409,
        code: "PROJECT_POCKETS_FULL",
        description:
          "单个主线木格最多容纳 12 个并行牌袋；请先合并或拆去不再使用的牌袋。",
      },
      CLOTHESLINE_FULL: {
        httpStatus: 409,
        code: "CLOTHESLINE_FULL",
        reason: "MAX_FOCUS_LIMIT_REACHED",
      },
      PROJECT_BAYS_FULL: {
        httpStatus: 409,
        code: "PROJECT_BAYS_FULL",
        reason: "MAX_ACTIVE_PROJECTS_REACHED",
        description:
          "主线木匣的 4 个 active 格位已满；先推进或结项归档一条主线，不要再开第 5 条并行主线。",
      },
    },
    sseEvents: [
      ...(hasExchange ? ["exchange_updated"] : []),
      "init",
      "note_added",
      "note_completed",
      "note_removed",
      "note_updated",
      "limit_rejected",
      "drawer_updated",
      "note_parked",
      "daily_updated",
      "projects_updated",
      "project_limit_rejected",
      "sync_applied",
      "sync_status",
      "ui_peek",
    ],
  };
}

/**
 * @param {{ store: import("../core/store.mjs").FocusStore, syncManager?: import("../core/sync.mjs").FocusSyncManager | null, exchangeFeed?: object | null, rendererDir?: string, host?: string, port?: number, onReload?: (() => any) | null, onRelaunch?: (() => any) | null, onGetDiagnostics?: (() => any) | null }} options
 */
export function createApiServer({
  store,
  syncManager = null,
  exchangeFeed = null,
  rendererDir,
  host = "127.0.0.1",
  port = DEFAULT_PORT,
  onReload = null,
  onRelaunch = null,
  onGetDiagnostics = null,
} = {}) {
  if (!store) {
    throw new Error("createApiServer requires a FocusStore instance");
  }

  const sync = syncManager || new FocusSyncManager({ store });

  const rendererRoot = path.resolve(
    rendererDir || path.join(PROJECT_ROOT, "renderer"),
  );

  const requestedPort = typeof port === "number" ? port : Number.parseInt(port, 10);
  let serverPort =
    Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
      ? requestedPort
      : DEFAULT_PORT;
  let stopping = false;

  /** @type {Map<import("node:http").ServerResponse, NodeJS.Timeout>} */
  const sseClients = new Map();
  const exchangeClients = new WeakSet();
  let exchangeReady = false;
  let exchangeAttached = false;
  const onExchange = (payload) => broadcast("exchange_updated", payload);

  async function startExchange() {
    if (!exchangeFeed || stopping || exchangeAttached || !isLoopback(server.address()?.address)) return;
    exchangeFeed.on("updated", onExchange);
    exchangeAttached = true;
    try {
      await exchangeFeed.start();
      exchangeReady = !stopping;
    } catch {
      await stopExchange();
      console.warn("Task feed unavailable. Local notes remain available.");
    }
  }

  async function stopExchange() {
    if (!exchangeAttached) return;
    exchangeAttached = false;
    exchangeReady = false;
    exchangeFeed.off("updated", onExchange);
    try {
      await exchangeFeed.stop();
    } catch {
      console.warn("Task feed shutdown failed.");
    }
  }

  const storeListeners = new Map();

  function broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload ?? null)}\n\n`;
    for (const [res, timer] of sseClients) {
      if (event === "exchange_updated" && !exchangeClients.has(res)) continue;
      if (res.writableEnded || res.destroyed) {
        clearInterval(timer);
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        clearInterval(timer);
        sseClients.delete(res);
      }
    }
  }

  for (const eventName of STORE_EVENTS) {
    const handler = (payload) => broadcast(eventName, payload);
    store.on(eventName, handler);
    storeListeners.set(eventName, handler);
  }

  const onSyncStatus = (payload) => broadcast("sync_status", payload);
  sync.on("status", onSyncStatus);

  async function openSse(req, res) {
    if (exchangeReady && localExchangeRequest(req)) {
      exchangeClients.add(res);
      for (const name of Object.keys(CORS_HEADERS)) res.removeHeader(name);
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    if (typeof res.flushHeaders === "function") res.flushHeaders();

    const timer = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        // The close handler will clean this client up.
      }
    }, 20_000);
    if (typeof timer.unref === "function") timer.unref();

    sseClients.set(res, timer);

    const cleanup = () => {
      const activeTimer = sseClients.get(res);
      if (activeTimer) {
        clearInterval(activeTimer);
        sseClients.delete(res);
      }
    };

    res.on("close", cleanup);
    res.on("error", cleanup);
    req.on("aborted", cleanup);

    try {
      const [initial, drawer, daily, projects] = await Promise.all([
        store.listNotes(),
        store.listDrawer(),
        store.listDaily(),
        store.listProjects(),
      ]);
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          `event: init\ndata: ${JSON.stringify({ ...initial, drawer, daily, projects })}\n\n`,
        );
      }
    } catch (error) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            ok: false,
            code: "INIT_FAILED",
            error: error.message,
          })}\n\n`,
        );
      }
    }
  }

  async function servePreview(res) {
    const indexFile = path.join(rendererRoot, "index.html");
    try {
      const data = await fs.readFile(indexFile);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": data.length,
      });
      res.end(data);
    } catch {
      sendJson(res, 200, {
        ok: true,
        service: "focus-line",
        message:
          "Focus-Line API 正在运行。桌面预览尚未构建，可以直接使用下面的接口。",
        health: "/api/health",
        schema: "/api/schema",
        notes: "/api/notes",
        preview: "/preview",
      });
    }
  }

  async function serveRendererFile(res, relativePath) {
    if (relativePath.includes("\0")) {
      sendJson(res, 400, {
        ok: false,
        code: "INVALID_PATH",
        error: "路径不合法",
      });
      return;
    }

    const caseInsensitive = process.platform === "win32";
    const rootForCompare = caseInsensitive
      ? rendererRoot.toLowerCase()
      : rendererRoot;
    const rootWithSeparator = `${rootForCompare}${path.sep}`;

    let resolved = path.resolve(rendererRoot, relativePath || "index.html");
    let resolvedForCompare = caseInsensitive
      ? resolved.toLowerCase()
      : resolved;

    if (
      resolvedForCompare !== rootForCompare &&
      !resolvedForCompare.startsWith(rootWithSeparator)
    ) {
      sendJson(res, 403, {
        ok: false,
        code: "FORBIDDEN",
        error: "禁止访问 renderer 目录之外的文件",
      });
      return;
    }

    try {
      let stat = await fs.stat(resolved);
      if (stat.isDirectory()) {
        resolved = path.join(resolved, "index.html");
        resolvedForCompare = caseInsensitive
          ? resolved.toLowerCase()
          : resolved;
        if (!resolvedForCompare.startsWith(rootWithSeparator)) {
          sendJson(res, 403, {
            ok: false,
            code: "FORBIDDEN",
            error: "禁止访问 renderer 目录之外的文件",
          });
          return;
        }
        stat = await fs.stat(resolved);
      }

      if (!stat.isFile()) {
        notFound(res, "静态文件不存在");
        return;
      }

      const data = await fs.readFile(resolved);
      res.writeHead(200, {
        "Content-Type": mimeFor(resolved),
        "Content-Length": data.length,
        "Cache-Control": "no-cache",
      });
      res.end(data);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        notFound(res, "静态文件不存在");
        return;
      }
      throw error;
    }
  }

  async function handleRequest(req, res) {
    const method = (req.method || "GET").toUpperCase();

    const url = new URL(req.url || "/", "http://localhost");

    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, "INVALID_PATH", "请求路径编码不合法");
    }

    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.replace(/\/+$/, "") || "/";
    }

    if (pathname === "/api/exchange" || pathname === "/api/exchange/refresh") {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      if (!exchangeReady) return notFound(res);
      if (!localExchangeRequest(req)) {
        return sendJson(res, 403, { ok: false, code: "LOCAL_ONLY" });
      }
      const refresh = pathname === "/api/exchange/refresh";
      const allowed = refresh ? "POST" : "GET";
      if (method !== allowed) return methodNotAllowed(res, allowed);
      try {
        const forceRefresh = /^(1|true|yes)$/i.test(url.searchParams.get("refresh") || "");
        const result = refresh
          ? await exchangeFeed.refresh({ reason: "manual" })
          : await exchangeFeed.getFeed({ forceRefresh });
        sendJson(res, 200, result ?? await exchangeFeed.getFeed({ forceRefresh: false }));
      } catch {
        sendJson(res, 503, { ok: false, code: "EXCHANGE_UNAVAILABLE" });
      }
      return;
    }

    setCors(res);
    if (method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (pathname === "/api/health") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(res, 200, {
        ok: true,
        service: "focus-line",
        version: "1.0.0",
        maxSlots: MAX_SLOTS,
        port: server.address()?.port ?? serverPort,
      });
      return;
    }

    if (pathname === "/api/projects") {
      if (method === "GET") {
        const raw = (url.searchParams.get("includeArchived") || "").toLowerCase();
        const includeArchived = ["1", "true", "yes"].includes(raw);
        sendJson(res, 200, await store.listProjects({ includeArchived }));
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const result = await store.addProject(body);
        sendJson(res, result.status || (result.ok ? 201 : 400), result);
        return;
      }
      return methodNotAllowed(res, "GET, POST");
    }

    if (pathname === "/api/projects/slice") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.sliceProject(body);
      sendJson(res, result.status || (result.ok ? 201 : 400), result);
      return;
    }

    const projectArchiveMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/archive$/,
    );
    if (projectArchiveMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const result = await store.archiveProject(projectArchiveMatch[1]);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const projectPocketItemMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/pockets\/([^/]+)$/,
    );
    if (projectPocketItemMatch) {
      const projectId = projectPocketItemMatch[1];
      const pocketId = projectPocketItemMatch[2];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = await store.updatePocket(projectId, pocketId, body);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      if (method === "DELETE") {
        const result = await store.removePocket(projectId, pocketId);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(res, "PATCH, DELETE");
    }

    const projectPocketsMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/pockets$/,
    );
    if (projectPocketsMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.addPocket(projectPocketsMatch[1], body);
      sendJson(res, result.status || (result.ok ? 201 : 400), result);
      return;
    }

    const projectItemMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projectItemMatch) {
      const target = projectItemMatch[1];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = await store.updateProject(target, body);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      if (method === "DELETE") {
        const result = await store.removeProject(target);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(res, "PATCH, DELETE");
    }

    if (pathname === "/api/notes") {
      if (method === "GET") {
        sendJson(res, 200, await store.listNotes());
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const result = await store.addNote(body);
        sendJson(res, result.status || (result.ok ? 201 : 400), result);
        return;
      }
      return methodNotAllowed(res, "GET, POST");
    }

    if (pathname === "/api/guard" || pathname === "/api/can-add") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(res, 200, await store.checkCapacity());
      return;
    }

    if (pathname === "/api/history") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const rawLimit = url.searchParams.get("limit");
      const parsedLimit = rawLimit === null ? 20 : Number.parseInt(rawLimit, 10);
      const limit =
        Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 100)
          : 20;
      sendJson(res, 200, await store.getHistory(limit));
      return;
    }

    if (pathname === "/api/sync/status") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(res, 200, await sync.getStatus());
      return;
    }

    if (pathname === "/api/sync" || pathname === "/api/sync/trigger") {
      if (method === "GET" && pathname === "/api/sync") {
        sendJson(res, 200, await sync.getStatus());
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const reason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim()
            : "api";
        const result = await sync.syncNow({ reason });
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(
        res,
        pathname === "/api/sync" ? "GET, POST" : "POST",
      );
    }

    if (pathname === "/api/sync/init") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await sync.initSync(body);
      if (result.ok && server.listening) {
        await sync.start();
      }
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    if (pathname === "/api/sync/toggle") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await sync.setEnabled(Boolean(body.enabled));
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    if (pathname === "/api/snapshot") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const note = url.searchParams.get("note") ?? "";
      const rawLimit = url.searchParams.get("historyLimit");
      const historyLimit =
        rawLimit === null ? 20 : Number.parseInt(rawLimit, 10);
      const rawCollapsible = (
        url.searchParams.get("collapsible") ?? "1"
      ).toLowerCase();
      const collapsible = !["0", "false", "no"].includes(rawCollapsible);

      const [git, uiState] = await Promise.all([
        collectGitMeta(PROJECT_ROOT),
        (async () => {
          if (typeof onGetDiagnostics !== "function") return null;
          try {
            return await onGetDiagnostics();
          } catch {
            return null;
          }
        })(),
      ]);

      const result = await store.exportSnapshot({
        note,
        historyLimit,
        app: {
          schema: SNAPSHOT_SCHEMA,
          port: server.address()?.port ?? serverPort,
          git,
        },
        uiState,
      });
      if (result.ok && !collapsible) {
        result.markdown = formatSnapshotMarkdown(result.snapshot, {
          collapsible: false,
        });
      }
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    if (pathname === "/api/ui/peek") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const numericDuration = Number(body.durationMs);
      const durationMs =
        Number.isFinite(numericDuration) && numericDuration > 0
          ? Math.floor(numericDuration)
          : 4000;
      const reason =
        typeof body.reason === "string" && body.reason.trim().length > 0
          ? body.reason.trim()
          : "manual_peek";

      broadcast("ui_peek", { durationMs, reason });
      sendJson(res, 200, { ok: true, code: "PEEK_TRIGGERED" });
      return;
    }

    if (pathname === "/api/ui/reload") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      broadcast("ui_reload", { timestamp: new Date().toISOString() });
      if (typeof onReload === "function") {
        await onReload();
      }
      sendJson(res, 200, { ok: true, code: "RELOAD_TRIGGERED" });
      return;
    }

    if (pathname === "/api/ui/relaunch") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      if (typeof onRelaunch !== "function") {
        sendJson(res, 501, {
          ok: false,
          code: "RELAUNCH_UNSUPPORTED",
          error: "当前仅独立 API 模式运行，不支持桌面端自重启。",
        });
        return;
      }
      sendJson(res, 200, { ok: true, code: "RELAUNCH_TRIGGERED" });
      setTimeout(() => {
        try {
          onRelaunch();
        } catch {
          // Relaunch failures must not take down the serving process.
        }
      }, 120);
      return;
    }

    if (pathname === "/api/events") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      await openSse(req, res);
      return;
    }

    if (pathname === "/api/schema") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(
        res,
        200,
        buildSchema({
          host,
          hasExchange: exchangeReady && localExchangeRequest(req),
          port: server.address()?.port ?? serverPort,
        }),
      );
      return;
    }

    if (pathname === "/api/daily") {
      if (method === "GET") {
        sendJson(res, 200, await store.listDaily());
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const result = await store.addDaily(body);
        sendJson(res, result.status || (result.ok ? 201 : 400), result);
        return;
      }
      return methodNotAllowed(res, "GET, POST");
    }

    const dailyCheckMatch = pathname.match(/^\/api\/daily\/([^/]+)\/check$/);
    if (dailyCheckMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.checkDaily(dailyCheckMatch[1], body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const dailyHangMatch = pathname.match(/^\/api\/daily\/([^/]+)\/hang$/);
    if (dailyHangMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.hangDaily(dailyHangMatch[1], body);
      sendJson(res, result.status || (result.ok ? 201 : 400), result);
      return;
    }

    const dailyItemMatch = pathname.match(/^\/api\/daily\/([^/]+)$/);
    if (dailyItemMatch) {
      const target = dailyItemMatch[1];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = await store.updateDaily(target, body);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      if (method === "DELETE") {
        const result = await store.removeDaily(target);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(res, "PATCH, DELETE");
    }

    if (pathname === "/api/drawer") {
      if (method === "GET") {
        sendJson(res, 200, await store.listDrawer());
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const result = await store.addToDrawer(body);
        sendJson(res, result.status || (result.ok ? 201 : 400), result);
        return;
      }
      return methodNotAllowed(res, "GET, POST");
    }

    if (pathname === "/api/drawer/pull") {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.pullFromDrawer(null, body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    if (pathname === "/api/suggestions") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const projectId = url.searchParams.get("projectId") || null;
      const pocketId = url.searchParams.get("pocketId") || null;
      const rawUnlocked = url.searchParams.get("unlockedIds") || "";
      const unlockedIds = rawUnlocked
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 3 : Number.parseInt(rawLimit, 10);
      sendJson(
        res,
        200,
        await store.suggestNext({ projectId, pocketId, unlockedIds, limit }),
      );
      return;
    }

    const drawerCompleteMatch = pathname.match(
      /^\/api\/drawer\/([^/]+)\/complete$/,
    );
    if (drawerCompleteMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      await readJsonBody(req);
      const result = await store.completeDrawerItem(drawerCompleteMatch[1]);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const drawerUncompleteMatch = pathname.match(
      /^\/api\/drawer\/([^/]+)\/uncomplete$/,
    );
    if (drawerUncompleteMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      await readJsonBody(req);
      const result = await store.uncompleteDrawerItem(drawerUncompleteMatch[1]);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const drawerPullMatch = pathname.match(/^\/api\/drawer\/([^/]+)\/pull$/);
    if (drawerPullMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.pullFromDrawer(drawerPullMatch[1], body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const drawerItemMatch = pathname.match(/^\/api\/drawer\/([^/]+)$/);
    if (drawerItemMatch) {
      const target = drawerItemMatch[1];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = await store.updateDrawerItem(target, body);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      if (method === "DELETE") {
        const result = await store.removeDrawerItem(target);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(res, "PATCH, DELETE");
    }

    const parkMatch = pathname.match(/^\/api\/notes\/([^/]+)\/park$/);
    if (parkMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.parkNote(parkMatch[1], body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const sliceMatch = pathname.match(/^\/api\/notes\/([^/]+)\/slice$/);
    if (sliceMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const body = await readJsonBody(req);
      const result = await store.sliceNote(sliceMatch[1], body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const completeMatch = pathname.match(/^\/api\/notes\/([^/]+)\/complete$/);
    if (completeMatch) {
      if (method !== "POST") return methodNotAllowed(res, "POST");
      const target = completeMatch[1];
      const body = await readJsonBody(req);
      const result = await store.completeNote(target, body);
      sendJson(res, result.status || (result.ok ? 200 : 400), result);
      return;
    }

    const noteMatch = pathname.match(/^\/api\/notes\/([^/]+)$/);
    if (noteMatch) {
      const target = noteMatch[1];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = await store.updateNote(target, body);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      if (method === "DELETE") {
        const result = await store.removeNote(target);
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
        return;
      }
      return methodNotAllowed(res, "PATCH, DELETE");
    }

    if (pathname === "/" || pathname === "/preview") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      await servePreview(res);
      return;
    }

    if (pathname === "/renderer" || pathname.startsWith("/renderer/")) {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const relativePath =
        pathname === "/renderer"
          ? "index.html"
          : pathname.slice("/renderer/".length);
      await serveRendererFile(res, relativePath);
      return;
    }

    notFound(res);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // Connection already gone.
        }
        return;
      }

      if (error instanceof HttpError) {
        sendJson(res, error.status, {
          ok: false,
          code: error.code,
          error: error.message,
        });
        return;
      }

      sendJson(res, 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        error: error.message,
      });
    });
  });

  server.on("clientError", (error, socket) => {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    }
  });

  const api = {
    server,
    syncManager: sync,

    async start() {
      if (server.listening) {
        serverPort = server.address().port;
        await sync.start();
        await startExchange();
        return api;
      }

      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          serverPort = server.address().port;
          resolve();
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(serverPort, host);
      });

      await sync.start();
      await startExchange();
      return api;
    },

    async stop() {
      if (stopping) return;
      stopping = true;

      await stopExchange();
      sync.off("status", onSyncStatus);
      await sync.stop();

      for (const [res, timer] of sseClients) {
        clearInterval(timer);
        try {
          res.end();
        } catch {
          // Already closed.
        }
      }
      sseClients.clear();

      for (const [eventName, handler] of storeListeners) {
        store.off(eventName, handler);
      }
      storeListeners.clear();

      await new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }

        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
    },

    broadcast,

    getPort() {
      return server.listening ? server.address().port : serverPort;
    },
  };

  return api;
}

function execGit(projectRoot, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd: projectRoot, timeout: 600, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(String(stdout || "").trim());
      },
    );
  });
}

async function collectGitMeta(projectRoot) {
  const [commit, shortCommit, branch, porcelain] = await Promise.all([
    execGit(projectRoot, ["rev-parse", "HEAD"]),
    execGit(projectRoot, ["rev-parse", "--short", "HEAD"]),
    execGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
    execGit(projectRoot, ["status", "--porcelain"]),
  ]);
  if (!commit && !shortCommit) return null;
  return {
    commit: commit || null,
    shortCommit: shortCommit || null,
    branch: branch || null,
    dirty: typeof porcelain === "string" ? porcelain.length > 0 : null,
  };
}
