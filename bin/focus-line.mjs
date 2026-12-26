#!/usr/bin/env node
/**
 * Focus-Line CLI.
 *
 * Talks to the running local API first (so a desktop clothesline animates
 * live). If the API is offline, every command except `peek` transparently
 * falls back to the local FocusStore.
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FocusStore,
  MAX_SLOTS,
  VALID_COLORS,
  formatSnapshotMarkdown,
} from "../src/core/store.mjs";
import { FocusSyncManager } from "../src/core/sync.mjs";
import { createApiServer } from "../src/server/api.mjs";

const CLI_PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DEFAULT_LIVE_DATA_DIR = path.resolve(CLI_PROJECT_ROOT, "data");

const ENV_PORT = Number.parseInt(process.env.FOCUS_LINE_PORT ?? "", 10);
const DEFAULT_PORT =
  Number.isInteger(ENV_PORT) && ENV_PORT >= 1 && ENV_PORT <= 65535
    ? ENV_PORT
    : 17373;
const HTTP_TIMEOUT_MS = 700;

const USAGE = `Focus-Line 晾衣绳专注便签 CLI

用法:
  focus-line <command> [options]

命令:
  list                      查看当前专注便签（0..3 张）
  add <title>               添加一张便签
  check                     检查是否还有空位；满时打印提醒
  done <idOrSlot>           完成一张便签
  remove <idOrSlot>         移除一张便签（不写入完成历史）
  park <idOrSlot>           把卡住的便签取下，放进暂存抽屉
  drawer [list]             查看暂存抽屉（FIFO，索引 0 优先补位）
  drawer add <title>        往暂存抽屉添加一件以后要做的事
  drawer pull [id]          把抽屉最前面（或指定 id）的便签挂上晾衣绳
  drawer done <id>          在木匣内直接标记一件事完成（不上绳、不触发补位）
  drawer undo <id>          撤销木匣内刚才的直接完成，放回原位
  drawer remove <id>        从暂存抽屉移除一件事
  daily [list]              查看今日日课（04:00 翻篇）与完成进度
  daily add <title>         添加一项每日固定任务
  daily done <id>           把今天的日课标记为完成
  daily skip <id>           把今天的日课标记为跳过（不算欠账）
  daily undo <id>           撤销今天的状态
  daily hang <id>           把日课临时挂到晾衣绳空位
  daily remove <id>         删除日课模板
  project [list]            查看长期主线隔板（项目纸匣）
  project add <title>       新建一条长期主线隔板
  project pocket add <projectId> <title>
                            在主线里新增一个并行牌袋
  project pocket rename <projectId> <pocketId> <title>
                            重命名一个并行牌袋
  project pocket remove <projectId> <pocketId>
                            删除一个并行牌袋（任务保留，解除归属）
  project slice <title> <step1> [step2...]
                            创建/复用主线隔板并批量拆入微步骤
  project archive <id>      归档一条主线隔板
  project remove <id>       删除一条主线隔板
  slice <idOrSlot> <step1> [step2...]
                            裁纸拆细：把粗便签拆成主线 + 微步骤
  snapshot [export]         导出程序+当前全量数据快照（可直接贴入 Bug 单）
  snapshot restore <file> --into <dir>
                            从快照 JSON 或 Bug 单 Markdown 提取并还原数据到隔离目录
  snapshot serve <file>     一键从 Bug 单快照拉起隔离复现预览页（/preview）
  sync [now]                立即执行跨设备私有数据拉取、智能合并与推送
  sync status               查看跨设备私有同步状态（远端仓库、在线/离线、最近同步）
  sync init                 初始化或接入跨设备私有 Git 同步数据仓库
  sync pause | resume       暂停或恢复后台自动同步
  peek                      触发桌面晾衣绳预览
  history                   查看最近的完成历史
  help                      显示本帮助

add 选项:
  --detail <text>           便签说明（最多 200 字）
  --source <name>           来源（默认 manual）
  --color <color>           cream | sage | apricot
  --slot <1|2|3>            指定空位；已占用时自动选择最小空位
  --project <projectId>     归入某条长期主线隔板（颜色会自动继承）
  --pocket <idOrTitle>      归入并行牌袋（pock_ 开头按 id，否则按标题）
  --feeds <token>           挂上「发出」共鸣信物，例如 --feeds 甲
  --awaits <token>          挂上「等待」共鸣信物，例如 --awaits 甲

park 选项:
  --reason <text>           暂存原因（最多 120 字）

drawer add 选项:
  --detail <text>           说明（最多 200 字）
  --source <name>           来源（默认 manual）
  --color <color>           cream | sage | apricot
  --project <projectId>     归入某条长期主线隔板（颜色会自动继承）
  --pocket <idOrTitle>      归入并行牌袋（pock_ 开头按 id，否则按标题）
  --feeds <token>           挂上「发出」共鸣信物
  --awaits <token>          挂上「等待」共鸣信物

drawer pull 选项:
  --slot <1|2|3>            指定空位；已占用时自动选择最小空位

daily add 选项:
  --detail <text>           说明（最多 200 字）
  --source <name>           来源（默认 manual）

daily hang 选项:
  --slot <1|2|3>            指定空位；已占用时自动选择最小空位

project slice 选项:
  --no-hang                 不把第一个微步骤挂上晾衣绳，全部进纸匣
  --color <color>           cream | sage | apricot
  --pocket <pocketTitle>    把所有步骤归入同一个并行牌袋

slice 选项:
  --project <title>         归入/新建的主线隔板标题
  --color <color>           cream | sage | apricot
  --pocket <pocketTitle>    把所有步骤归入同一个并行牌袋

snapshot 选项:
  --note <text>             现场现象备注（最多 500 字）
  --markdown                直接输出可贴入 Linear / GitHub Bug 单的 Markdown 快照块
  --no-collapse             Markdown 不使用 +++ 折叠块
  --limit <num>             附带的最近完成历史条数（默认 20，0..100）
  --out <file>              同时落盘写入文件（.md 写 Markdown，其他写 JSON）
  --into <dir>              restore 目标隔离数据目录（默认拒绝覆盖主 data/）
  --force-live              显式允许 restore 覆盖默认 data/ 目录

sync init 选项:
  --remote <url>            指定私有 Git 数据仓库 URL（严禁传入公开代码仓）
  --repo <owner/name>       通过 gh 检查或自动新建私有数据仓（默认 <gh账号>/focus-line-sync-data）
  --branch <name>           同步分支名（默认 main）
  --device <name>           当前设备标识（默认系统主机名）
  --no-create               若远端私有仓库不存在，不自动创建

全局选项:
  --json                    输出结构化 JSON
  --port <num>              API 端口（默认 17373）
  --data-dir <path>         离线模式的数据目录

退出码:
  0  成功
  1  参数错误或便签未找到
  2  晾衣绳已满（CLOTHESLINE_FULL）或主线木匣已满（PROJECT_BAYS_FULL）
`;

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

function writeStream(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function writeStdout(text) {
  return writeStream(process.stdout, text);
}

function writeStderr(text) {
  return writeStream(process.stderr, text);
}

function parseGlobalArgs(argv) {
  const options = {
    json: false,
    port: DEFAULT_PORT,
    portExplicit: false,
    dataDir: null,
    command: null,
    args: [],
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--json") {
      options.json = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg === "--port" ? argv[++index] : arg.slice("--port=".length);
      if (value === undefined) {
        throw new CliError("--port 需要一个数字");
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new CliError(`无效端口：${value}`);
      }
      options.port = parsed;
      options.portExplicit = true;
      continue;
    }

    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const value =
        arg === "--data-dir" ? argv[++index] : arg.slice("--data-dir=".length);
      if (value === undefined || value.trim() === "") {
        throw new CliError("--data-dir 需要一个路径");
      }
      options.dataDir = path.resolve(value);
      continue;
    }

    if (!options.command) {
      options.command = arg;
    } else {
      options.args.push(arg);
    }
  }

  return options;
}

function readOptionValue(args, index, name) {
  const value = args[index];
  if (value === undefined) {
    throw new CliError(`${name} 需要一个值`);
  }
  return value;
}

function parseAddArgs(args) {
  const parsed = {
    detail: undefined,
    source: undefined,
    color: undefined,
    slot: undefined,
    project: undefined,
    pocket: undefined,
    feeds: undefined,
    awaits: undefined,
  };
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const equalsIndex = arg.indexOf("=");
    const key =
      arg.startsWith("--") && arg.length > 2
        ? arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex)
        : null;

    if (
      key &&
      [
        "detail",
        "source",
        "color",
        "slot",
        "project",
        "pocket",
        "feeds",
        "awaits",
      ].includes(key)
    ) {
      const value =
        equalsIndex === -1
          ? readOptionValue(args, ++index, `--${key}`)
          : arg.slice(equalsIndex + 1);
      parsed[key] = value;
      continue;
    }

    if (arg.startsWith("--")) {
      throw new CliError(`未知参数：${arg}`);
    }

    positionals.push(arg);
  }

  const title = positionals.join(" ").trim();
  if (!title) {
    throw new CliError("add 需要一个标题，例如：focus-line add \"完成项目提案\"");
  }

  if (parsed.slot !== undefined) {
    const slot = Number(parsed.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      throw new CliError("--slot 必须是 1、2 或 3");
    }
    parsed.slot = slot;
  }

  if (parsed.color !== undefined && !VALID_COLORS.includes(parsed.color)) {
    throw new CliError(`--color 必须是：${VALID_COLORS.join(" / ")}`);
  }

  return { title, ...parsed };
}

function parseKeyOptions(args, allowedKeys) {
  const parsed = {};
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const equalsIndex = arg.indexOf("=");
    const key =
      arg.startsWith("--") && arg.length > 2
        ? arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex)
        : null;

    if (key && allowedKeys.includes(key)) {
      parsed[key] =
        equalsIndex === -1
          ? readOptionValue(args, ++index, `--${key}`)
          : arg.slice(equalsIndex + 1);
      continue;
    }

    if (arg.startsWith("--")) {
      throw new CliError(`未知参数：${arg}`);
    }

    positionals.push(arg);
  }

  return { parsed, positionals };
}

function parseParkArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, ["reason"]);
  const target = positionals.join(" ").trim();

  if (!target) {
    throw new CliError(
      'park 需要一个便签 id 或 slot，例如：focus-line park 2 --reason "暂时卡住"',
    );
  }

  return {
    target,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : undefined,
  };
}

function parseDrawerAddArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, [
    "detail",
    "source",
    "color",
    "project",
    "pocket",
    "feeds",
    "awaits",
  ]);
  const title = positionals.join(" ").trim();

  if (!title) {
    throw new CliError(
      'drawer add 需要一个标题，例如：focus-line drawer add "整理下季度资料"',
    );
  }

  if (parsed.color !== undefined && !VALID_COLORS.includes(parsed.color)) {
    throw new CliError(`--color 必须是：${VALID_COLORS.join(" / ")}`);
  }

  return { title, ...parsed };
}

function parseProjectAddArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, ["color"]);
  const title = positionals.join(" ").trim();

  if (!title) {
    throw new CliError(
      'project add 需要一个标题，例如：focus-line project add "小红书外发方案设计"',
    );
  }

  if (parsed.color !== undefined && !VALID_COLORS.includes(parsed.color)) {
    throw new CliError(`--color 必须是：${VALID_COLORS.join(" / ")}`);
  }

  return { title, color: parsed.color };
}

function parseProjectSliceArgs(args) {
  const parsed = { color: undefined, pocket: undefined, noHang: false };
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--no-hang") {
      parsed.noHang = true;
      continue;
    }

    const equalsIndex = arg.indexOf("=");
    const key =
      arg.startsWith("--") && arg.length > 2
        ? arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex)
        : null;

    if (key === "color" || key === "pocket") {
      parsed[key] =
        equalsIndex === -1
          ? readOptionValue(args, ++index, `--${key}`)
          : arg.slice(equalsIndex + 1);
      continue;
    }

    if (arg.startsWith("--")) {
      throw new CliError(`未知参数：${arg}`);
    }

    positionals.push(arg);
  }

  const [projectTitle, ...steps] = positionals;
  if (!projectTitle) {
    throw new CliError(
      'project slice 需要一个主线标题，例如：focus-line project slice "小红书外发方案设计" "定选题" "写大纲"',
    );
  }
  if (steps.length === 0) {
    throw new CliError("project slice 至少需要一个微步骤");
  }
  if (parsed.color !== undefined && !VALID_COLORS.includes(parsed.color)) {
    throw new CliError(`--color 必须是：${VALID_COLORS.join(" / ")}`);
  }

  return {
    projectTitle,
    steps,
    color: parsed.color,
    pocketTitle: parsed.pocket,
    hangFirst: !parsed.noHang,
  };
}

function parseSliceArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, [
    "project",
    "color",
    "pocket",
  ]);
  const [target, ...steps] = positionals;

  if (!target) {
    throw new CliError(
      'slice 需要一个便签 id 或 slot，例如：focus-line slice 2 "定选题" "写大纲"',
    );
  }
  if (steps.length === 0) {
    throw new CliError("slice 至少需要一个微步骤");
  }
  if (parsed.color !== undefined && !VALID_COLORS.includes(parsed.color)) {
    throw new CliError(`--color 必须是：${VALID_COLORS.join(" / ")}`);
  }

  return {
    target,
    steps,
    projectTitle: parsed.project,
    color: parsed.color,
    pocketTitle: parsed.pocket,
  };
}


function applyPocketAndResonance(payload, parsed) {
  if (parsed.pocket !== undefined) {
    const pocket = String(parsed.pocket).trim();
    if (pocket.startsWith("pock_")) {
      payload.pocketId = pocket;
    } else {
      payload.pocketTitle = pocket;
    }
  }

  if (parsed.feeds !== undefined && parsed.awaits !== undefined) {
    throw new CliError("--feeds 和 --awaits 不能同时使用");
  }
  if (parsed.feeds !== undefined) {
    payload.resonance = { token: parsed.feeds, role: "feeds" };
  } else if (parsed.awaits !== undefined) {
    payload.resonance = { token: parsed.awaits, role: "awaits" };
  }

  return payload;
}

function parseDrawerPullArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, ["slot"]);

  if (positionals.length > 1) {
    throw new CliError("drawer pull 最多接受一个便签 id");
  }

  const id = positionals.length === 1 ? positionals[0] : null;

  if (parsed.slot !== undefined) {
    const slot = Number(parsed.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      throw new CliError("--slot 必须是 1、2 或 3");
    }
    parsed.slot = slot;
  }

  return { id, slot: parsed.slot };
}

function parseDailyAddArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, ["detail", "source"]);
  const title = positionals.join(" ").trim();

  if (!title) {
    throw new CliError(
      'daily add 需要一个标题，例如：focus-line daily add "晨间冥想"',
    );
  }

  return {
    title,
    detail: typeof parsed.detail === "string" ? parsed.detail : undefined,
    source: typeof parsed.source === "string" ? parsed.source : undefined,
  };
}

function parseDailyTargetArg(args, subcommand) {
  if (args.length !== 1) {
    throw new CliError(`daily ${subcommand} 需要一个日课 id`);
  }
  return args[0];
}

function parseDailyHangArgs(args) {
  const { parsed, positionals } = parseKeyOptions(args, ["slot"]);

  if (positionals.length !== 1) {
    throw new CliError("daily hang 需要一个日课 id");
  }

  if (parsed.slot !== undefined) {
    const slot = Number(parsed.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      throw new CliError("--slot 必须是 1、2 或 3");
    }
    parsed.slot = slot;
  }

  return { id: positionals[0], slot: parsed.slot };
}

function parseHistoryArgs(args) {
  let limit = 20;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      const value =
        arg === "--limit" ? readOptionValue(args, ++index, "--limit") : arg.slice("--limit=".length);
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliError(`无效的 --limit：${value}`);
      }
      limit = Math.min(parsed, 100);
      continue;
    }
    throw new CliError(`未知参数：${arg}`);
  }

  return { limit };
}

async function httpJson(
  port,
  pathname,
  { method = "GET", body, timeoutMs = HTTP_TIMEOUT_MS } = {},
) {
  const headers = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Focus-Line API 返回了非法 JSON（HTTP ${response.status}）`);
  }
}

function localStore(options) {
  return new FocusStore({ dataDir: options.dataDir || undefined });
}

async function callWithFallback(options, httpCall, localCall) {
  try {
    return await httpCall();
  } catch {
    return await localCall();
  }
}

function resultExitCode(result) {
  if (!result) return 1;
  if (result.code === "CLOTHESLINE_FULL") return 2;
  if (result.code === "PROJECT_BAYS_FULL") return 2;
  if (result.ok === false) return 1;
  return 0;
}

function errorText(result) {
  return `错误：${result.error || result.code || "未知错误"}\n`;
}

function formatList(result) {
  if (!result.ok) return errorText(result);
  const lines = [`晾衣绳上的专注便签（${result.count}/${result.maxSlots}）`];
  if (!result.notes || result.notes.length === 0) {
    lines.push("  （空的）");
  } else {
    for (const note of result.notes) {
      lines.push(`  [${note.slot}] ${note.title}  · ${note.color}`);
      if (note.detail) lines.push(`      ${note.detail}`);
    }
  }
  lines.push(
    `剩余空位：${result.remainingSlots}/${result.maxSlots}`,
    result.statusMessage || "",
  );
  return `${lines.filter(Boolean).join("\n")}\n`;
}

function formatFullReminder(reminder, attemptedTask) {
  if (!reminder) return "晾衣绳已满（3/3），先完成眼前的事。\n";
  return [
    reminder.headline,
    attemptedTask ? `被拒绝的新任务：${attemptedTask}` : "",
    "",
    `给 AI 智能体：${reminder.agentMessage}`,
    "",
    `语音播报：${reminder.spokenText}`,
    "",
    `桌面提示：${reminder.uiToast}`,
    "",
    "先完成或移除一张便签，再考虑新任务。",
  ]
    .filter((line) => line !== undefined)
    .join("\n")
    .concat("\n");
}

function formatCheck(result) {
  if (!result.ok) return errorText(result);
  if (!result.isFull) {
    return `可以添加。当前 ${result.count}/${result.maxSlots}，还剩 ${result.remainingSlots} 个空位。\n`;
  }
  return formatFullReminder(result.reminder);
}

function formatProjectBaysFull(result) {
  const reminder = result.reminder || {};
  return [
    reminder.headline || "主线木匣的 4 个格位已经占满了，先别再开新的并行主线了。",
    "",
    reminder.spokenText || "",
    "",
    "先推进或结项归档一条主线，腾出一个主线木格，再考虑新的主线。",
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n")
    .concat("\n");
}

function formatAdd(result) {
  if (!result.ok && result.code !== "CLOTHESLINE_FULL") {
    return errorText(result);
  }
  if (result.code === "CLOTHESLINE_FULL") {
    return formatFullReminder(result.reminder, result.attemptedTask);
  }
  return [
    result.agentMessage || "便签已添加。",
    "",
    `[${result.note.slot}] ${result.note.title}  · ${result.note.color}`,
    `当前 ${result.count}/${result.maxSlots}，剩余空位：${result.remainingSlots}`,
  ].join("\n").concat("\n");
}

function formatCompleted(result) {
  return [
    result.agentMessage || `已完成：${result.note.title}`,
    `当前 ${result.count}/${result.maxSlots}，剩余空位：${result.remainingSlots}`,
  ].join("\n").concat("\n");
}

function formatRemoved(result) {
  return [
    `已从晾衣绳取下面签 [${result.note.slot}] ${result.note.title}。`,
    `当前 ${result.count}/${result.maxSlots}，剩余空位：${result.remainingSlots}`,
  ].join("\n").concat("\n");
}

function formatHistory(result) {
  if (!result.ok) return errorText(result);
  if (!result.history || result.history.length === 0) {
    return "还没有完成记录。\n";
  }
  const lines = ["最近完成的便签："];
  for (const entry of result.history) {
    const slotLabel =
      entry.slot !== undefined && entry.slot !== null ? entry.slot : "木匣";
    lines.push(
      `  [${slotLabel}] ${entry.title}  · 完成于 ${entry.completedAt || "未知时间"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatDrawer(result) {
  if (!result.ok) return errorText(result);
  const lines = [`暂存抽屉（${result.count} 件）`];
  if (!result.items || result.items.length === 0) {
    lines.push("  （空的）");
  } else {
    for (const item of result.items) {
      lines.push(
        `  ${item.id} · ${item.title}  · ${item.color || "无颜色"}  · 来自 ${item.source}`,
      );
      if (item.detail) lines.push(`      ${item.detail}`);
      if (item.reason) lines.push(`      原因：${item.reason}`);
    }
    lines.push(
      "提示：完成晾衣绳上的便签时，抽屉最前面的一件会自动补到空出的位置。",
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatDrawerAdded(result) {
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已把「${result.item.title}」放进暂存抽屉。`,
    `抽屉里现在有 ${result.drawerCount} 件事。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatParked(result) {
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已把「${result.note.title}」放进暂存抽屉。`,
    `晾衣绳当前 ${result.count}/${result.maxSlots}，抽屉里 ${result.drawerCount} 件。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatDrawerPulled(result) {
  if (!result.ok && result.code !== "CLOTHESLINE_FULL") {
    return errorText(result);
  }
  if (result.code === "CLOTHESLINE_FULL") {
    return formatFullReminder(result.reminder, result.attemptedTask);
  }
  return [
    result.agentMessage || `已从暂存抽屉取出「${result.note.title}」。`,
    `[${result.note.slot}] ${result.note.title}  · ${result.note.color}`,
    `晾衣绳当前 ${result.count}/${result.maxSlots}，抽屉里还有 ${result.drawerCount} 件。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatDrawerRemoved(result) {
  if (!result.ok) return errorText(result);
  return [
    `已从暂存抽屉移除「${result.item.title}」。`,
    `抽屉里还有 ${result.drawerCount} 件事。`,
  ]
    .join("\n")
    .concat("\n");
}

function dailyStatusLabel(status) {
  if (status === "done") return "已完成";
  if (status === "skipped") return "今天跳过";
  return "待完成";
}

function dailyDot(status) {
  if (status === "done") return "●";
  if (status === "skipped") return "○";
  if (status === "pending") return "◐";
  return "·";
}

function formatDailyList(result) {
  if (!result.ok) return errorText(result);
  const lines = [
    `今日日课（${result.dateKey} · ${result.rolloverHour}:00 翻篇）`,
  ];

  if (!result.items || result.items.length === 0) {
    lines.push("  （还没有日课）");
  } else {
    for (const item of result.items) {
      const streak = item.streak > 0 ? ` · 连续 ${item.streak} 天` : "";
      const hung = item.hungSlot ? ` · 挂在 ${item.hungSlot} 号位` : "";
      lines.push(`  ${item.id}`);
      lines.push(
        `    ${item.title}  · ${dailyStatusLabel(item.todayStatus)}${streak}${hung}`,
      );
      if (item.detail) lines.push(`      ${item.detail}`);
      if (Array.isArray(item.recent7) && item.recent7.length > 0) {
        lines.push(
          `      最近 7 天：${item.recent7.map((day) => dailyDot(day.status)).join("")}`,
        );
      }
    }
  }

  lines.push(
    `进度：完成 ${result.doneCount}，跳过 ${result.skippedCount}，待完成 ${result.pendingCount} / 共 ${result.totalCount}`,
  );
  if (result.summaryText) lines.push(result.summaryText);
  return `${lines.join("\n")}\n`;
}

function formatDailyAdded(result) {
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已添加日课「${result.item.title}」。`,
    `今日日课共 ${result.daily.totalCount} 项。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatDailyChecked(result) {
  if (!result.ok) return errorText(result);
  const lines = [
    result.agentMessage || `日课「${result.item.title}」已更新。`,
  ];
  if (result.autoPulledNote) {
    lines.push(
      `活动便签已同步取下，抽屉里的「${result.autoPulledNote.title}」已补到 ${result.autoPulledNote.slot} 号位。`,
    );
  } else if (result.item.hungNote) {
    lines.push(`这张日课仍挂在 ${result.item.hungSlot} 号位。`);
  }
  return `${lines.join("\n")}\n`;
}

function formatDailyHung(result) {
  if (!result.ok && result.code !== "CLOTHESLINE_FULL") {
    return errorText(result);
  }
  if (result.code === "CLOTHESLINE_FULL") {
    return formatFullReminder(result.reminder, result.attemptedTask);
  }
  return [
    result.agentMessage || `已把日课「${result.item.title}」挂到晾衣绳上。`,
    `当前 ${result.count}/${result.maxSlots}，剩余空位：${result.remainingSlots}`,
  ]
    .join("\n")
    .concat("\n");
}

function formatDailyRemoved(result) {
  if (!result.ok) return errorText(result);
  return [
    `已删除日课模板「${result.item.title}」。`,
    `今日日课还剩 ${result.daily.totalCount} 项。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatProjectList(result) {
  if (!result.ok) return errorText(result);
  const lines = [
    `主线隔板（活跃 ${result.activeCount} · 空匣续弦 ${result.needsNextStepCount}）`,
  ];

  if (!result.projects || result.projects.length === 0) {
    lines.push("  （还没有主线隔板）");
  } else {
    for (const project of result.projects) {
      const tags = [];
      if (project.activeNoteCount > 0) {
        tags.push(`绳上 ${project.activeNoteCount}（${project.activeSlots.join("/")} 号位）`);
      }
      if (project.drawerCount > 0) tags.push(`纸匣 ${project.drawerCount}`);
      if (project.needsNextStep) tags.push("空匣续弦：需要下一步");
      if (project.status === "archived") tags.push("已归档");
      lines.push(
        `  ${project.id} · ${project.title} · ${project.color}${
          tags.length > 0 ? ` · ${tags.join(" · ")}` : ""
        }`,
      );
      if (Array.isArray(project.pockets) && project.pockets.length > 0) {
        const summary = project.pockets
          .map(
            (pocket) =>
              `${pocket.title}（绳${pocket.activeNoteCount || 0}/匣${pocket.drawerCount || 0}）`,
          )
          .join("、");
        lines.push(`      牌袋 ${project.pockets.length}：${summary}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function formatProjectAdded(result) {
  if (result.code === "PROJECT_BAYS_FULL") return formatProjectBaysFull(result);
  if (!result.ok) return errorText(result);
  return [
    result.code === "PROJECT_EXISTS"
      ? `主线隔板「${result.project.title}」已经存在，直接复用。`
      : `已新建主线隔板「${result.project.title}」（${result.project.color}）。`,
    `项目 id：${result.project.id}`,
  ]
    .join("\n")
    .concat("\n");
}

function formatProjectSliced(result) {
  if (result.code === "PROJECT_BAYS_FULL") return formatProjectBaysFull(result);
  if (!result.ok) return errorText(result);
  const lines = [result.agentMessage || `已拆细主线「${result.project.title}」。`];
  lines.push(`主线：${result.project.title}  · ${result.project.color}`);
  if (result.hungNote) {
    lines.push(`[${result.hungNote.slot}] ${result.hungNote.title}（已挂绳）`);
  } else if (result.clotheslineFull) {
    lines.push("晾衣绳已满，所有微步骤都已安全收进项目纸匣。");
  }
  lines.push(
    `晾衣绳 ${result.count}/${MAX_SLOTS}，纸匣里 ${result.drawerCount} 件。`,
  );
  return `${lines.join("\n")}\n`;
}

function formatNoteSliced(result) {
  if (result.code === "PROJECT_BAYS_FULL") return formatProjectBaysFull(result);
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已把「${result.activeNote.title}」拆成微步骤。`,
    `[${result.activeNote.slot}] ${result.activeNote.title}  · ${result.activeNote.color}`,
    `主线：${result.project.title}，纸匣里还有 ${result.queuedItems.length} 个微步骤。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatProjectArchived(result) {
  if (!result.ok) return errorText(result);
  return `已归档主线隔板「${result.project.title}」。\n`;
}

function formatProjectRemoved(result) {
  if (!result.ok) return errorText(result);
  return `已删除主线隔板「${result.project.title}」，相关便签仍保留为无主线任务。\n`;
}

function formatProjectPocket(result) {
  if (!result.ok) return errorText(result);
  if (result.code === "POCKET_ADDED") {
    return `已新增并行牌袋「${result.pocket.title}」（${result.pocket.id}）。\n`;
  }
  if (result.code === "POCKET_EXISTS") {
    return `牌袋「${result.pocket.title}」已经存在，直接复用（${result.pocket.id}）。\n`;
  }
  if (result.code === "POCKET_UPDATED") {
    return `已重命名牌袋为「${result.pocket.title}」（${result.pocket.id}）。\n`;
  }
  if (result.code === "POCKET_REMOVED") {
    return `已删除并行牌袋「${result.pocket.title}」，相关任务保留在主线里。\n`;
  }
  return `${result.code || "POCKET_OK"}\n`;
}

async function runList(options) {
  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/notes"),
    () => localStore(options).listNotes(),
  );
  return { result, human: formatList(result) };
}

async function runCheck(options) {
  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/guard"),
    () => localStore(options).checkCapacity(),
  );
  return { result, human: formatCheck(result) };
}

async function runAdd(options, args) {
  const parsed = parseAddArgs(args);
  const payload = applyPocketAndResonance(
    {
      title: parsed.title,
      detail: parsed.detail,
      source: parsed.source,
      color: parsed.color,
      slot: parsed.slot,
      projectId: parsed.project,
    },
    parsed,
  );

  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/notes", { method: "POST", body: payload }),
    () => localStore(options).addNote(payload),
  );

  return { result, human: formatAdd(result) };
}

async function runDone(options, args) {
  const { parsed, positionals } = parseKeyOptions(args, ["auto-pull"]);
  const filtered = [];
  let noPull = false;
  for (const item of positionals) {
    if (item === "--no-pull") {
      noPull = true;
    } else {
      filtered.push(item);
    }
  }
  if (filtered.length !== 1) {
    throw new CliError("done 需要一个便签 id 或 slot（1/2/3）");
  }
  const target = filtered[0];
  let autoPull;
  if (noPull) {
    autoPull = "off";
  } else if (parsed["auto-pull"] !== undefined) {
    autoPull = parsed["auto-pull"];
  }
  const body = autoPull === undefined ? undefined : { autoPull };

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/notes/${encodeURIComponent(target)}/complete`,
        { method: "POST", body },
      ),
    () =>
      localStore(options).completeNote(
        target,
        autoPull === undefined ? {} : { autoPull },
      ),
  );

  return {
    result,
    human: result.ok ? formatCompleted(result) : `错误：${result.error}\n`,
  };
}

async function runRemove(options, args) {
  if (args.length !== 1) {
    throw new CliError("remove 需要一个便签 id 或 slot（1/2/3）");
  }
  const target = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/notes/${encodeURIComponent(target)}`, {
        method: "DELETE",
      }),
    () => localStore(options).removeNote(target),
  );

  return {
    result,
    human: result.ok ? formatRemoved(result) : `错误：${result.error}\n`,
  };
}

async function runHistory(options, args) {
  const { limit } = parseHistoryArgs(args);

  const result = await callWithFallback(
    options,
    () => httpJson(options.port, `/api/history?limit=${limit}`),
    () => localStore(options).getHistory(limit),
  );

  return { result, human: formatHistory(result) };
}

async function runPark(options, args) {
  const { target, reason } = parseParkArgs(args);
  const payload = reason === undefined ? {} : { reason };

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/notes/${encodeURIComponent(target)}/park`,
        { method: "POST", body: payload },
      ),
    () => localStore(options).parkNote(target, payload),
  );

  return { result, human: formatParked(result) };
}

async function runDrawerList(options) {
  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/drawer"),
    () => localStore(options).listDrawer(),
  );
  return { result, human: formatDrawer(result) };
}

async function runDrawerAdd(options, args) {
  const parsed = parseDrawerAddArgs(args);
  const payload = applyPocketAndResonance(
    {
      title: parsed.title,
      detail: parsed.detail,
      source: parsed.source,
      color: parsed.color,
      projectId: parsed.project,
    },
    parsed,
  );

  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/drawer", { method: "POST", body: payload }),
    () => localStore(options).addToDrawer(payload),
  );

  return { result, human: formatDrawerAdded(result) };
}

async function runDrawerPull(options, args) {
  const { id, slot } = parseDrawerPullArgs(args);
  const payload = slot === undefined ? {} : { slot };
  const pathname = id
    ? `/api/drawer/${encodeURIComponent(id)}/pull`
    : "/api/drawer/pull";

  const result = await callWithFallback(
    options,
    () => httpJson(options.port, pathname, { method: "POST", body: payload }),
    () => localStore(options).pullFromDrawer(id, payload),
  );

  return { result, human: formatDrawerPulled(result) };
}

async function runDrawerRemove(options, args) {
  if (args.length !== 1) {
    throw new CliError("drawer remove 需要一个暂存便签 id");
  }
  const id = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/drawer/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    () => localStore(options).removeDrawerItem(id),
  );

  return { result, human: formatDrawerRemoved(result) };
}

function formatDrawerCompleted(result) {
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已在木匣内完成「${result.item.title}」。`,
    `抽屉里还剩 ${result.drawerCount} 件事。`,
  ]
    .join("\n")
    .concat("\n");
}

function formatDrawerUncompleted(result) {
  if (!result.ok) return errorText(result);
  return [
    result.agentMessage || `已撤销完成，「${result.item.title}」已回到木匣。`,
    `抽屉里现在有 ${result.drawerCount} 件事。`,
  ]
    .join("\n")
    .concat("\n");
}

async function runDrawerDone(options, args) {
  if (args.length !== 1) {
    throw new CliError("drawer done 需要一个暂存便签 id");
  }
  const id = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/drawer/${encodeURIComponent(id)}/complete`, {
        method: "POST",
      }),
    () => localStore(options).completeDrawerItem(id),
  );

  return { result, human: formatDrawerCompleted(result) };
}

async function runDrawerUndo(options, args) {
  if (args.length !== 1) {
    throw new CliError("drawer undo 需要一个暂存便签 id");
  }
  const id = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/drawer/${encodeURIComponent(id)}/uncomplete`,
        { method: "POST" },
      ),
    () => localStore(options).uncompleteDrawerItem(id),
  );

  return { result, human: formatDrawerUncompleted(result) };
}

async function runDrawer(options, args) {
  const subcommand = args[0] || "list";

  switch (subcommand) {
    case "list":
      if (args.length > 1) throw new CliError("drawer list 不接受额外参数");
      return runDrawerList(options);
    case "add":
      return runDrawerAdd(options, args.slice(1));
    case "pull":
      return runDrawerPull(options, args.slice(1));
    case "done":
    case "complete":
      return runDrawerDone(options, args.slice(1));
    case "undo":
    case "uncomplete":
      return runDrawerUndo(options, args.slice(1));
    case "remove":
      return runDrawerRemove(options, args.slice(1));
    default:
      throw new CliError(`未知 drawer 子命令：${subcommand}`);
  }
}

async function runProjectList(options) {
  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/projects"),
    () => localStore(options).listProjects(),
  );
  return { result, human: formatProjectList(result) };
}

async function runProjectAdd(options, args) {
  const parsed = parseProjectAddArgs(args);

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, "/api/projects", {
        method: "POST",
        body: parsed,
      }),
    () => localStore(options).addProject(parsed),
  );

  return { result, human: formatProjectAdded(result) };
}

async function runProjectSlice(options, args) {
  const parsed = parseProjectSliceArgs(args);

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, "/api/projects/slice", {
        method: "POST",
        body: parsed,
      }),
    () => localStore(options).sliceProject(parsed),
  );

  return { result, human: formatProjectSliced(result) };
}

async function runProjectArchive(options, args) {
  if (args.length !== 1) {
    throw new CliError("project archive 需要一个项目 id");
  }
  const id = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/projects/${encodeURIComponent(id)}/archive`,
        { method: "POST" },
      ),
    () => localStore(options).archiveProject(id),
  );

  return { result, human: formatProjectArchived(result) };
}

async function runProjectRemove(options, args) {
  if (args.length !== 1) {
    throw new CliError("project remove 需要一个项目 id");
  }
  const id = args[0];

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/projects/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    () => localStore(options).removeProject(id),
  );

  return { result, human: formatProjectRemoved(result) };
}

async function runProjectPocket(options, args) {
  const subcommand = args[0];

  if (subcommand === "add") {
    if (args.length < 3) {
      throw new CliError(
        'project pocket add 需要 <projectId> <title>，例如：focus-line project pocket add proj_ab12cd34 "改简历找公司"',
      );
    }
    const projectId = args[1];
    const title = args.slice(2).join(" ").trim();
    if (!title) {
      throw new CliError("project pocket add 需要一个牌袋标题");
    }
    const result = await callWithFallback(
      options,
      () =>
        httpJson(
          options.port,
          `/api/projects/${encodeURIComponent(projectId)}/pockets`,
          { method: "POST", body: { title } },
        ),
      () => localStore(options).addPocket(projectId, { title }),
    );
    return { result, human: formatProjectPocket(result) };
  }

  if (subcommand === "rename") {
    if (args.length < 4) {
      throw new CliError(
        'project pocket rename 需要 <projectId> <pocketId> <title>，例如：focus-line project pocket rename proj_ab12cd34 pock_1234abcd "改简历"',
      );
    }
    const projectId = args[1];
    const pocketId = args[2];
    const title = args.slice(3).join(" ").trim();
    if (!title) {
      throw new CliError("project pocket rename 需要一个新标题");
    }
    const result = await callWithFallback(
      options,
      () =>
        httpJson(
          options.port,
          `/api/projects/${encodeURIComponent(projectId)}/pockets/${encodeURIComponent(pocketId)}`,
          { method: "PATCH", body: { title } },
        ),
      () => localStore(options).updatePocket(projectId, pocketId, { title }),
    );
    return { result, human: formatProjectPocket(result) };
  }

  if (subcommand === "remove") {
    if (args.length < 3) {
      throw new CliError(
        "project pocket remove 需要 <projectId> <pocketId>",
      );
    }
    const projectId = args[1];
    const pocketId = args[2];
    const result = await callWithFallback(
      options,
      () =>
        httpJson(
          options.port,
          `/api/projects/${encodeURIComponent(projectId)}/pockets/${encodeURIComponent(pocketId)}`,
          { method: "DELETE" },
        ),
      () => localStore(options).removePocket(projectId, pocketId),
    );
    return { result, human: formatProjectPocket(result) };
  }

  throw new CliError(`未知 project pocket 子命令：${subcommand || ""}`);
}

async function runProject(options, args) {
  const subcommand = args[0] || "list";

  switch (subcommand) {
    case "list":
      if (args.length > 1) throw new CliError("project list 不接受额外参数");
      return runProjectList(options);
    case "add":
      return runProjectAdd(options, args.slice(1));
    case "pocket":
      return runProjectPocket(options, args.slice(1));
    case "slice":
      return runProjectSlice(options, args.slice(1));
    case "archive":
      return runProjectArchive(options, args.slice(1));
    case "remove":
      return runProjectRemove(options, args.slice(1));
    default:
      throw new CliError(`未知 project 子命令：${subcommand}`);
  }
}

async function runSlice(options, args) {
  const parsed = parseSliceArgs(args);
  const payload = {
    steps: parsed.steps,
    projectTitle: parsed.projectTitle,
    color: parsed.color,
    pocketTitle: parsed.pocketTitle,
  };

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/notes/${encodeURIComponent(parsed.target)}/slice`,
        { method: "POST", body: payload },
      ),
    () => localStore(options).sliceNote(parsed.target, payload),
  );

  return { result, human: formatNoteSliced(result) };
}

async function runDaily(options, args) {
  const subcommand = args[0] || "list";

  switch (subcommand) {
    case "list":
      if (args.length > 1) throw new CliError("daily list 不接受额外参数");
      return runDailyList(options);
    case "add":
      return runDailyAdd(options, args.slice(1));
    case "done":
      return runDailyCheck(options, args.slice(1), "done");
    case "skip":
      return runDailyCheck(options, args.slice(1), "skip");
    case "undo":
      return runDailyCheck(options, args.slice(1), "undo");
    case "hang":
      return runDailyHang(options, args.slice(1));
    case "remove":
      return runDailyRemove(options, args.slice(1));
    default:
      throw new CliError(`未知 daily 子命令：${subcommand}`);
  }
}

async function runDailyList(options) {
  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/daily"),
    () => localStore(options).listDaily(),
  );
  return { result, human: formatDailyList(result) };
}

async function runDailyAdd(options, args) {
  const parsed = parseDailyAddArgs(args);
  const payload = {
    title: parsed.title,
    detail: parsed.detail,
    source: parsed.source,
  };

  const result = await callWithFallback(
    options,
    () => httpJson(options.port, "/api/daily", { method: "POST", body: payload }),
    () => localStore(options).addDaily(payload),
  );

  return { result, human: formatDailyAdded(result) };
}

async function runDailyCheck(options, args, status) {
  const id = parseDailyTargetArg(args, status);
  const payload = { status };

  const result = await callWithFallback(
    options,
    () =>
      httpJson(
        options.port,
        `/api/daily/${encodeURIComponent(id)}/check`,
        { method: "POST", body: payload },
      ),
    () => localStore(options).checkDaily(id, payload),
  );

  return { result, human: formatDailyChecked(result) };
}

async function runDailyHang(options, args) {
  const { id, slot } = parseDailyHangArgs(args);
  const payload = slot === undefined ? {} : { slot };

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/daily/${encodeURIComponent(id)}/hang`, {
        method: "POST",
        body: payload,
      }),
    () => localStore(options).hangDaily(id, payload),
  );

  return { result, human: formatDailyHung(result) };
}

async function runDailyRemove(options, args) {
  const id = parseDailyTargetArg(args, "remove");

  const result = await callWithFallback(
    options,
    () =>
      httpJson(options.port, `/api/daily/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    () => localStore(options).removeDaily(id),
  );

  return { result, human: formatDailyRemoved(result) };
}

async function runPeek(options, args) {
  if (args.length !== 0) {
    throw new CliError("peek 不接受额外参数");
  }

  let result;
  try {
    result = await httpJson(options.port, "/api/ui/peek", {
      method: "POST",
      body: { reason: "cli_peek" },
    });
  } catch {
    result = {
      ok: false,
      status: 503,
      code: "API_UNAVAILABLE",
      error:
        "桌面 API 未运行，peek 需要先启动 focus-line API（npm run api）或桌面应用。",
    };
  }

  return {
    result,
    human: result.ok
      ? "已触发晾衣绳预览。\n"
      : `错误：${result.error}\n`,
  };
}

function isSamePath(left, right) {
  const normA = path.resolve(left);
  const normB = path.resolve(right);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function parseSnapshotExportArgs(args) {
  const parsed = {
    note: "",
    markdown: false,
    collapsible: true,
    historyLimit: 20,
    outFile: null,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--markdown" || arg === "-m") {
      parsed.markdown = true;
      continue;
    }
    if (arg === "--no-collapse") {
      parsed.collapsible = false;
      continue;
    }

    const equalsIndex = arg.indexOf("=");
    const key =
      arg.startsWith("--") && arg.length > 2
        ? arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex)
        : null;

    if (key === "note" || key === "out" || key === "limit") {
      const value =
        equalsIndex === -1
          ? readOptionValue(args, ++index, `--${key}`)
          : arg.slice(equalsIndex + 1);
      if (key === "note") {
        parsed.note = value;
      } else if (key === "out") {
        if (!value.trim()) throw new CliError("--out 需要一个文件路径");
        parsed.outFile = path.resolve(value);
      } else {
        const limit = Number.parseInt(value, 10);
        if (!Number.isInteger(limit) || limit < 0 || limit > 100) {
          throw new CliError(`--limit 必须是 0..100 的整数：${value}`);
        }
        parsed.historyLimit = limit;
      }
      continue;
    }

    throw new CliError(`未知 snapshot 参数：${arg}`);
  }

  return parsed;
}

async function isLocalSyncApiReachable(options) {
  if (options.dataDir && !options.portExplicit) return false;
  try {
    const probe = await httpJson(options.port, "/api/sync/status", {
      timeoutMs: 450,
    });
    return Boolean(probe && probe.code !== "NOT_FOUND");
  } catch {
    return false;
  }
}

function parseSyncInitArgs(args) {
  const out = {
    remoteUrl: undefined,
    repo: undefined,
    branch: undefined,
    deviceName: undefined,
    createPrivate: true,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--no-create") {
      out.createPrivate = false;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const key =
      arg.startsWith("--") && arg.length > 2
        ? arg.slice(2, eqIdx === -1 ? undefined : eqIdx)
        : null;
    if (key && ["remote", "repo", "branch", "device"].includes(key)) {
      const val =
        eqIdx === -1
          ? readOptionValue(args, ++index, `--${key}`)
          : arg.slice(eqIdx + 1);
      if (key === "remote") out.remoteUrl = val.trim();
      else if (key === "repo") out.repo = val.trim();
      else if (key === "branch") out.branch = val.trim();
      else if (key === "device") out.deviceName = val.trim();
      continue;
    }
    throw new CliError(`未知 sync init 参数：${arg}`);
  }

  return out;
}

function formatSyncStatus(status) {
  if (!status.ok) return errorText(status);
  const stateLabelMap = {
    disabled: "未启用",
    idle: "待命",
    syncing: "同步中",
    synced: "已同步",
    offline: "离线暂存中（联网后自动合并推送）",
    error: "异常",
  };
  const lines = [
    `Focus-Line 跨设备私有同步状态：${stateLabelMap[status.state] || status.state}`,
    `  自动同步：${status.enabled ? "已开启" : "已关闭"}`,
    `  当前设备：${status.deviceName || "unknown"}`,
    `  数据目录：${status.dataDir || ""}`,
    `  私有远端：${status.remoteUrl || "（尚未配置）"} (${status.branch || "main"})`,
    `  本地提交：${status.headCommit ? status.headCommit.slice(0, 8) : "（尚未提交）"} · 远端提交：${status.remoteCommit ? status.remoteCommit.slice(0, 8) : "（未知）"}`,
    `  待推改动：${status.pendingLocalChanges ? "是" : "否"} · 最近同步：${status.lastSyncedAt || "尚未完成在线同步"}`,
  ];
  if (status.lastMergeSummary) {
    const s = status.lastMergeSummary;
    lines.push(
      `  最近合并：绳上 ${s.notesCount}/3 · 木匣 ${s.drawerCount} · 历史 ${s.historyCount}${s.overflowToDrawerCount > 0 ? `（其中 ${s.overflowToDrawerCount} 张超额便签已温柔收进木匣）` : ""}`,
    );
  }
  if (status.lastError) {
    lines.push(`  状态提示：${status.lastError}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatSyncResult(result) {
  if (!result.ok) return errorText(result);
  if (result.offline || result.code === "SYNC_OFFLINE_DEGRADED") {
    return [
      `当前处于离线模式：本地便签已安全提交到隔离数据仓（${result.headCommit ? result.headCommit.slice(0, 8) : "local"}）。`,
      `  提示：${result.message || "网络恢复后将自动拉取远端并智能合并推送。"}`,
      "",
    ].join("\n");
  }

  const actionTextMap = {
    SYNC_UP_TO_DATE: "跨设备数据已是最新，无需重复推送。",
    SYNC_PUSHED_INITIAL: "已完成私有同步仓首次初始化并推送当前数据。",
    SYNC_PUSHED: "已将本机最新改动推送到私有同步数据仓。",
    SYNC_PULLED: "已从私有同步数据仓拉取另一台设备的最新进展。",
    SYNC_MERGED_AND_PUSHED: "已完成双端离线改动智能结构化合并并同步到私有数据仓。",
  };
  const headline = actionTextMap[result.code] || "跨设备同步完成。";
  const lines = [headline];
  if (result.remoteUrl) {
    lines.push(`  私有远端：${result.remoteUrl} (${result.branch || "main"})`);
  }
  if (result.headCommit) {
    lines.push(`  当前提交：${result.headCommit.slice(0, 8)} · 时间：${result.lastSyncedAt || ""}`);
  }
  if (result.summary) {
    const s = result.summary;
    lines.push(
      `  合并摘要：绳上 ${s.notesCount}/3 · 木匣 ${s.drawerCount} · 历史 ${s.historyCount} · 主线 ${s.projectsCount} · 日课 ${s.dailyCount}`,
    );
    if (s.overflowToDrawerCount > 0) {
      lines.push(
        `  温柔守护：双端合并超出 3 张专注上限，多出的 ${s.overflowToDrawerCount} 张（${(s.overflowTitles || []).join("、")}）已收进木匣顶部，零丢失。`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

async function runSync(options, args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "now";
  const rest = args[0] && !args[0].startsWith("--") ? args.slice(1) : args;
  const apiOnline = await isLocalSyncApiReachable(options);

  if (sub === "status") {
    if (rest.length > 0) throw new CliError("sync status 不接受额外参数");
    const result = apiOnline
      ? await httpJson(options.port, "/api/sync/status", { timeoutMs: 3000 })
      : await new FocusSyncManager({ store: localStore(options) }).getStatus();
    return { result, human: formatSyncStatus(result) };
  }

  if (sub === "init") {
    const initInput = parseSyncInitArgs(rest);
    const result = apiOnline
      ? await httpJson(options.port, "/api/sync/init", {
          method: "POST",
          body: initInput,
          timeoutMs: 45_000,
        })
      : await new FocusSyncManager({ store: localStore(options) }).initSync(
          initInput,
        );
    return { result, human: formatSyncResult(result) };
  }

  if (sub === "pause" || sub === "resume") {
    if (rest.length > 0) throw new CliError(`sync ${sub} 不接受额外参数`);
    const enabled = sub === "resume";
    const result = apiOnline
      ? await httpJson(options.port, "/api/sync/toggle", {
          method: "POST",
          body: { enabled },
          timeoutMs: 45_000,
        })
      : await new FocusSyncManager({ store: localStore(options) }).setEnabled(
          enabled,
        );
    const human =
      sub === "pause" ? formatSyncStatus(result) : formatSyncResult(result);
    return { result, human };
  }

  if (sub === "now") {
    if (rest.length > 0) throw new CliError("sync [now] 不接受额外参数");
    const result = apiOnline
      ? await httpJson(options.port, "/api/sync", {
          method: "POST",
          body: { reason: "cli" },
          timeoutMs: 45_000,
        })
      : await new FocusSyncManager({ store: localStore(options) }).syncNow({
          reason: "cli",
        });
    return { result, human: formatSyncResult(result) };
  }

  throw new CliError(
    `未知 sync 子命令：${sub}（支持：now | status | init | pause | resume）`,
  );
}

function parseSnapshotRestoreArgs(args) {
  let sourceFile = null;
  let intoDir = null;
  let forceLive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--force-live") {
      forceLive = true;
      continue;
    }
    if (arg === "--into" || arg.startsWith("--into=")) {
      const value =
        arg === "--into"
          ? readOptionValue(args, ++index, "--into")
          : arg.slice("--into=".length);
      if (!value.trim()) throw new CliError("--into 需要一个目标数据目录");
      intoDir = path.resolve(value);
      continue;
    }
    if (arg.startsWith("--")) {
      throw new CliError(`未知 snapshot restore 参数：${arg}`);
    }
    if (sourceFile) {
      throw new CliError("snapshot restore 只接受一个快照或 Bug 单文件路径");
    }
    sourceFile = path.resolve(arg);
  }

  if (!sourceFile) {
    throw new CliError(
      "snapshot restore 需要指定快照 JSON 或 Bug 单 Markdown 文件，例如：focus-line snapshot restore bug.md --into ./tmp-repro",
    );
  }

  return { sourceFile, intoDir, forceLive };
}

async function runSnapshot(options, args) {
  const first = args[0];
  if (!first || first.startsWith("--") || first === "-m") {
    return runSnapshotExport(options, args);
  }
  if (first === "export") {
    return runSnapshotExport(options, args.slice(1));
  }
  if (first === "restore") {
    return runSnapshotRestore(options, args.slice(1));
  }
  if (first === "serve") {
    return runSnapshotServe(options, args.slice(1));
  }
  throw new CliError(`未知 snapshot 子命令：${first}`);
}

async function runSnapshotExport(options, args) {
  const parsed = parseSnapshotExportArgs(args);
  const query = new URLSearchParams({
    historyLimit: String(parsed.historyLimit),
    collapsible: parsed.collapsible ? "1" : "0",
  });
  if (parsed.note) query.set("note", parsed.note);

  const exportOffline = async () => {
    const res = await localStore(options).exportSnapshot({
      note: parsed.note,
      historyLimit: parsed.historyLimit,
    });
    if (res.ok && !parsed.collapsible) {
      res.markdown = formatSnapshotMarkdown(res.snapshot, {
        collapsible: false,
      });
    }
    return res;
  };

  let result;
  if (options.dataDir && !options.portExplicit) {
    result = await exportOffline();
  } else {
    try {
      const apiRes = await httpJson(
        options.port,
        `/api/snapshot?${query.toString()}`,
      );
      if (apiRes && apiRes.code !== "NOT_FOUND") {
        result = apiRes;
      } else {
        result = await exportOffline();
      }
    } catch {
      result = await exportOffline();
    }
  }

  if (!result.ok) {
    return { result, human: errorText(result) };
  }

  if (parsed.outFile) {
    await fs.mkdir(path.dirname(parsed.outFile), { recursive: true });
    const writeMarkdown =
      parsed.markdown || parsed.outFile.toLowerCase().endsWith(".md");
    const content = writeMarkdown
      ? `${result.markdown}\n`
      : `${JSON.stringify(result.snapshot, null, 2)}\n`;
    await fs.writeFile(parsed.outFile, content, "utf8");
    result.outFile = parsed.outFile;
  }

  if (parsed.markdown) {
    return { result, human: `${result.markdown}\n` };
  }

  const summary = result.snapshot?.summary || {};
  const lines = [
    `已生成 Focus-Line 诊断快照（${result.snapshot?.capturedAt || ""}）`,
    `  绳上便签：${summary.notesCount ?? 0}/${summary.maxSlots ?? 3} · 活跃主线：${summary.activeProjectCount ?? 0}/${summary.maxProjectBays ?? 4} · 纸匣候补：${summary.drawerCount ?? 0} · 日课：${summary.dailyCount ?? 0}`,
  ];
  if (parsed.outFile) {
    lines.push(`  已写入：${parsed.outFile}`);
  } else {
    lines.push(
      "  提示：加 --markdown 可直接输出贴入 Linear / GitHub Bug 单的折叠快照块。",
    );
  }
  return { result, human: `${lines.join("\n")}\n` };
}

async function runSnapshotRestore(options, args) {
  const parsed = parseSnapshotRestoreArgs(args);
  const targetDir = parsed.intoDir || options.dataDir;
  if (!targetDir) {
    throw new CliError(
      "snapshot restore 必须通过 --into <隔离目录>（或全局 --data-dir）指定还原位置，避免误覆盖真实数据",
    );
  }

  if (isSamePath(targetDir, DEFAULT_LIVE_DATA_DIR) && !parsed.forceLive) {
    const blocked = {
      ok: false,
      status: 400,
      code: "LIVE_DATA_PROTECTED",
      error: `为保护你当前正在使用的真实便签数据，默认拒绝覆盖 ${DEFAULT_LIVE_DATA_DIR}；请改用 --into <临时复现目录>（如确需覆盖主数据请加 --force-live）。`,
    };
    return { result: blocked, human: errorText(blocked) };
  }

  const rawText = await fs.readFile(parsed.sourceFile, "utf8");
  const targetStore = new FocusStore({ dataDir: targetDir });
  const restored = await targetStore.importSnapshot(rawText);
  if (!restored.ok) {
    return { result: restored, human: errorText(restored) };
  }

  const result = {
    ...restored,
    sourceFile: parsed.sourceFile,
    targetDataDir: targetDir,
  };
  const summary = result.summary || {};
  const human = [
    `已从快照还原复现环境 -> ${targetDir}`,
    `  绳上便签：${summary.notesCount ?? 0}/${summary.maxSlots ?? 3} · 活跃主线：${summary.activeProjectCount ?? 0}/${summary.maxProjectBays ?? 4} · 纸匣候补：${summary.drawerCount ?? 0} · 日课：${summary.dailyCount ?? 0}`,
    "",
  ].join("\n");

  return { result, human };
}

async function runSnapshotServe(options, args) {
  const { positionals } = parseKeyOptions(args, []);
  if (positionals.length !== 1) {
    throw new CliError(
      "snapshot serve 需要一个快照 JSON 或 Bug 单 Markdown 文件，例如：focus-line snapshot serve bug.md",
    );
  }

  const sourceFile = path.resolve(positionals[0]);
  const rawText = await fs.readFile(sourceFile, "utf8");
  const reproDir =
    options.dataDir && !isSamePath(options.dataDir, DEFAULT_LIVE_DATA_DIR)
      ? options.dataDir
      : await fs.mkdtemp(path.join(os.tmpdir(), "focus-line-repro-"));

  const reproStore = new FocusStore({ dataDir: reproDir });
  const restored = await reproStore.importSnapshot(rawText);
  if (!restored.ok) {
    return { result: restored, human: errorText(restored) };
  }

  const listenPort = options.portExplicit ? options.port : 0;
  const api = createApiServer({
    store: reproStore,
    rendererDir: path.join(CLI_PROJECT_ROOT, "src", "renderer"),
    host: "127.0.0.1",
    port: listenPort,
  });
  await api.start();
  const port = api.getPort();
  const previewUrl = `http://127.0.0.1:${port}/preview`;

  await writeStdout(
    [
      `已拉起隔离快照复现环境（不会影响真实桌面数据）：`,
      `  预览地址：${previewUrl}`,
      `  隔离数据：${reproDir}`,
      `  按 Ctrl+C 结束复现服务。`,
      "",
    ].join("\n"),
  );

  await new Promise((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void api.stop().finally(resolve);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });

  return {
    result: {
      ok: true,
      code: "SNAPSHOT_SERVE_STOPPED",
      previewUrl,
      targetDataDir: reproDir,
    },
    human: "",
  };
}

async function dispatch(options) {
  const args = options.args;

  switch (options.command) {
    case "list":
      if (args.length !== 0) throw new CliError("list 不接受额外参数");
      return runList(options);
    case "check":
      if (args.length !== 0) throw new CliError("check 不接受额外参数");
      return runCheck(options);
    case "add":
      return runAdd(options, args);
    case "done":
      return runDone(options, args);
    case "remove":
      return runRemove(options, args);
    case "park":
      return runPark(options, args);
    case "drawer":
      return runDrawer(options, args);
    case "daily":
      return runDaily(options, args);
    case "project":
      return runProject(options, args);
    case "slice":
      return runSlice(options, args);
    case "snapshot":
      return runSnapshot(options, args);
    case "sync":
      return runSync(options, args);
    case "history":
      return runHistory(options, args);
    case "peek":
      return runPeek(options, args);
    default:
      throw new CliError(`未知命令：${options.command}`);
  }
}

async function main() {
  let options;
  try {
    options = parseGlobalArgs(process.argv.slice(2));
  } catch (error) {
    const json = process.argv.includes("--json");
    if (json) {
      await writeStdout(
        `${JSON.stringify(
          {
            ok: false,
            code: "INVALID_ARGUMENTS",
            status: 400,
            error: error.message,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      await writeStderr(`错误：${error.message}\n\n${USAGE}`);
    }
    return 1;
  }

  if (options.help || !options.command || options.command === "help") {
    await writeStdout(USAGE);
    return 0;
  }

  let outcome;
  try {
    outcome = await dispatch(options);
  } catch (error) {
    if (error instanceof CliError) {
      if (options.json) {
        await writeStdout(
          `${JSON.stringify(
            {
              ok: false,
              code: "INVALID_ARGUMENTS",
              status: 400,
              error: error.message,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        await writeStderr(`错误：${error.message}\n\n${USAGE}`);
      }
      return 1;
    }

    if (options.json) {
      await writeStdout(
        `${JSON.stringify(
          {
            ok: false,
            code: "CLI_ERROR",
            status: 1,
            error: error.message,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      await writeStderr(`错误：${error.message}\n`);
    }
    return 1;
  }

  const { result, human } = outcome;

  if (options.json) {
    await writeStdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok === false) {
    await writeStderr(human);
  } else {
    await writeStdout(human);
  }

  return resultExitCode(result);
}

const exitCode = await main();
process.exit(exitCode);
