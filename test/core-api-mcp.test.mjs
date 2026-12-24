/**
 * Focus-Line end-to-end tests.
 *
 * Covers the store invariants, HTTP + SSE API, CLI (online and offline), and
 * the stdio MCP server. Every test uses an isolated temp directory and closes
 * every server/child it opens.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  FocusStore,
  DAILY_ROLLOVER_HOUR,
  SNAPSHOT_SCHEMA,
  formatSnapshotMarkdown,
  getLogicalDateKey,
  parseSnapshotInput,
  shiftDateKey,
} from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CLI_PATH = path.join(PROJECT_ROOT, "bin", "focus-line.mjs");
const MCP_PATH = path.join(PROJECT_ROOT, "src", "mcp", "server.mjs");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeTempDir(prefix = "focus-line-test-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function removeDir(dir) {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
}

async function makeStore(t) {
  const dir = await makeTempDir("focus-line-store-");
  t.after(async () => {
    await removeDir(dir);
  });
  return { dir, store: new FocusStore({ dataDir: dir }) };
}

async function startTestApi(t) {
  const dir = await makeTempDir("focus-line-api-");
  const dataDir = path.join(dir, "data");
  const rendererDir = path.join(dir, "renderer");
  const store = new FocusStore({ dataDir });
  const api = createApiServer({ store, rendererDir, port: 0 });

  t.after(async () => {
    await api.stop();
    await removeDir(dir);
  });

  await api.start();

  return {
    dir,
    dataDir,
    rendererDir,
    store,
    api,
    base: `http://127.0.0.1:${api.getPort()}`,
  };
}

async function readJsonResponse(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(
      `Expected JSON from ${url}, got HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  return { response, status: response.status, body };
}

function postJson(url, payload) {
  return readJsonResponse(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function patchJson(url, payload) {
  return readJsonResponse(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atLocal(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function parseSseBlock(block) {
  let event = "message";
  const dataLines = [];

  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }

  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

async function openSse(url) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });

  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") || "",
    /text\/event-stream/,
  );

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseBlock(block);
          if (parsed) events.push(parsed);
        }
      }
    } catch {
      // Aborted deliberately by the test.
    }
  })();

  return {
    events,
    async close() {
      controller.abort();
      await pump;
    },
  };
}

async function waitForEvent(client, eventName, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = client.events.find((event) => event.event === eventName);
    if (found) return found;
    await sleep(20);
  }
  throw new Error(
    `Timed out waiting for SSE event "${eventName}". Received: ${client.events
      .map((event) => event.event)
      .join(", ")}`,
  );
}

async function waitForEvents(client, eventNames, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const received = new Set(client.events.map((event) => event.event));
    if (eventNames.every((name) => received.has(name))) return;
    await sleep(20);
  }
  throw new Error(
    `Timed out waiting for SSE events ${eventNames.join(", ")}. Received: ${client.events
      .map((event) => event.event)
      .join(", ")}`,
  );
}

function spawnCli(args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseJsonOutput(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `${label}: expected JSON stdout, got: ${result.stdout}\nstderr: ${result.stderr}\n${error.message}`,
    );
  }
}

function spawnMcp({ dataDir, port = 1 }) {
  const child = spawn(process.execPath, [MCP_PATH], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      FOCUS_LINE_DATA_DIR: dataDir,
      FOCUS_LINE_PORT: String(port),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
    terminal: false,
  });

  const pending = new Map();
  const responses = [];
  const badLines = [];
  let stderr = "";
  let nextId = 1;
  let closed = false;

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      badLines.push(line);
      return;
    }
    responses.push(message);

    if (
      message.id !== undefined &&
      message.id !== null &&
      pending.has(message.id)
    ) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new Error(
            `MCP error ${message.error.code}: ${message.error.message}`,
          ),
        );
      } else {
        entry.resolve(message);
      }
    }
  });

  child.on("error", (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  });

  child.on("close", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(
        new Error(`MCP process exited before response. stderr=${stderr}`),
      );
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 15000) {
    if (child.exitCode !== null) {
      return Promise.reject(new Error(`MCP process already exited: ${stderr}`));
    }

    const id = nextId;
    nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `MCP request timed out: ${method}. stderr=${stderr}`,
          ),
        );
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }

    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 3000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    rl.close();
  }

  return {
    child,
    request,
    notify,
    close,
    responses,
    badLines,
    get stderr() {
      return stderr;
    },
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test("store: adds 1..3 notes, assigns slots/colors, rejects the 4th with rich reminders", async (t) => {
  const { store } = await makeStore(t);

  const expectedColors = ["cream", "sage", "apricot"];

  for (let index = 0; index < 3; index += 1) {
    const result = await store.addNote({
      title: `任务 ${index + 1}`,
      detail: `说明 ${index + 1}`,
      source: "test",
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 201);
    assert.equal(result.code, "NOTE_ADDED");
    assert.equal(result.note.slot, index + 1);
    assert.equal(result.note.color, expectedColors[index]);
    assert.equal(result.count, index + 1);
    assert.equal(result.maxSlots, 3);
    assert.equal(result.remainingSlots, 2 - index);
    assert.equal(result.isFull, index === 2);
    assert.equal(result.canAdd, index !== 2);
    assert.ok(result.agentMessage.length > 0);
    assert.ok(result.spokenText.length > 0);
  }

  const rejected = await store.addNote({
    title: "第四件事",
    source: "antigravity",
  });

  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.code, "CLOTHESLINE_FULL");
  assert.equal(rejected.reason, "MAX_FOCUS_LIMIT_REACHED");
  assert.equal(rejected.canAdd, false);
  assert.equal(rejected.count, 3);
  assert.equal(rejected.maxSlots, 3);
  assert.equal(rejected.remainingSlots, 0);
  assert.equal(rejected.isFull, true);
  assert.equal(rejected.attemptedTask, "第四件事");
  assert.equal(rejected.shouldRemindUser, true);
  assert.equal(rejected.currentNotes.length, 3);
  assert.equal(
    rejected.reminder.headline,
    "晾衣绳已经挂满 3 张便签了，别再加新任务了。",
  );
  assert.equal(
    rejected.reminder.uiToast,
    "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事",
  );
  assert.equal(rejected.reminder.tone, "warm-firm-focus-coach");
  assert.match(rejected.reminder.agentMessage, /1 号位/);
  assert.match(rejected.reminder.agentMessage, /3 号位/);
  assert.match(rejected.reminder.spokenText, /任务 1|任务 2|任务 3/);
  assert.doesNotMatch(rejected.reminder.spokenText, /[#*`]/);

  const listed = await store.listNotes();
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 3);
  assert.deepEqual(
    listed.notes.map((note) => note.slot),
    [1, 2, 3],
  );
  assert.equal(listed.isFull, true);
  assert.equal(listed.canAdd, false);
  assert.equal(listed.remainingSlots, 0);
  assert.ok(listed.statusMessage.length > 0);
});

test("store: concurrent addNote calls never exceed 3 active notes", async (t) => {
  const { store } = await makeStore(t);

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      store.addNote({ title: `并发任务 ${index + 1}` }),
    ),
  );

  const accepted = results.filter((result) => result.ok);
  const rejected = results.filter((result) => !result.ok);

  assert.equal(accepted.length, 3);
  assert.equal(rejected.length, 2);
  for (const result of rejected) {
    assert.equal(result.code, "CLOTHESLINE_FULL");
    assert.equal(result.status, 409);
    assert.ok(result.reminder.agentMessage.length > 0);
    assert.ok(result.reminder.spokenText.length > 0);
  }

  const listed = await store.listNotes();
  assert.equal(listed.count, 3);
  assert.deepEqual(
    listed.notes.map((note) => note.slot),
    [1, 2, 3],
  );
  assert.equal(new Set(listed.notes.map((note) => note.id)).size, 3);
});

test("store: completing frees a slot, records history, and the freed slot is reused", async (t) => {
  const { store } = await makeStore(t);

  await store.addNote({ title: "任务一" });
  await store.addNote({ title: "任务二" });
  await store.addNote({ title: "任务三" });

  const completed = await store.completeNote("2");
  assert.equal(completed.ok, true);
  assert.equal(completed.status, 200);
  assert.equal(completed.code, "NOTE_COMPLETED");
  assert.equal(completed.note.slot, 2);
  assert.equal(completed.note.title, "任务二");
  assert.equal(completed.count, 2);
  assert.equal(completed.remainingSlots, 1);
  assert.equal(completed.isFull, false);
  assert.ok(completed.agentMessage.length > 0);
  assert.ok(completed.spokenText.length > 0);

  const history = await store.getHistory(20);
  assert.equal(history.ok, true);
  assert.equal(history.history.length, 1);
  assert.equal(history.history[0].title, "任务二");
  assert.equal(history.history[0].slot, 2);
  assert.ok(history.history[0].completedAt);

  const listed = await store.listNotes();
  assert.deepEqual(
    listed.notes.map((note) => note.slot),
    [1, 3],
  );

  const added = await store.addNote({ title: "任务四" });
  assert.equal(added.ok, true);
  assert.equal(added.note.slot, 2);
  assert.equal(added.count, 3);
});

test("store: invalid input is rejected with INVALID_INPUT", async (t) => {
  const { store } = await makeStore(t);

  const invalidCases = [
    {},
    { title: "" },
    { title: "   " },
    { title: "x".repeat(81) },
    { title: 123 },
    { title: "ok", detail: "x".repeat(201) },
    { title: "ok", detail: 42 },
  ];

  for (const input of invalidCases) {
    const result = await store.addNote(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(result.status, 400);
    assert.equal(typeof result.error, "string");
    assert.ok(result.error.length > 0);
  }

  const valid = await store.addNote({
    title: "  合法任务  ",
    detail: "  合法说明  ",
    color: "apricot",
    slot: 3,
    source: "  moss  ",
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.note.title, "合法任务");
  assert.equal(valid.note.detail, "合法说明");
  assert.equal(valid.note.color, "apricot");
  assert.equal(valid.note.source, "moss");
  assert.equal(valid.note.slot, 3);

  const fallback = await store.addNote({
    title: "回退颜色",
    color: "neon",
    slot: 3,
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.note.slot, 1);
  assert.equal(fallback.note.color, "cream");
});

test("store: update, find, remove, 404s, and persistence across reloads", async (t) => {
  const { dir, store } = await makeStore(t);

  const added = await store.addNote({ title: "原始标题", detail: "原始说明" });
  const foundBySlot = await store.findNote("1");
  const foundById = await store.findNote(added.note.id);
  assert.equal(foundBySlot.id, added.note.id);
  assert.equal(foundById.title, "原始标题");

  const updated = await store.updateNote("1", {
    title: "更新后的标题",
    detail: "更新后的说明",
    color: "sage",
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.status, 200);
  assert.equal(updated.code, "NOTE_UPDATED");
  assert.equal(updated.note.title, "更新后的标题");
  assert.equal(updated.note.detail, "更新后的说明");
  assert.equal(updated.note.color, "sage");

  const badUpdate = await store.updateNote("1", { title: "" });
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.code, "INVALID_INPUT");
  assert.equal(badUpdate.status, 400);

  const missing = await store.completeNote("3");
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "NOTE_NOT_FOUND");

  const reloaded = new FocusStore({ dataDir: dir });
  const reloadedNotes = await reloaded.listNotes();
  assert.equal(reloadedNotes.count, 1);
  assert.equal(reloadedNotes.notes[0].title, "更新后的标题");
  assert.equal(reloadedNotes.notes[0].color, "sage");

  const removed = await store.removeNote(added.note.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 200);
  assert.equal(removed.code, "NOTE_REMOVED");
  assert.equal(removed.note.id, added.note.id);
  assert.equal(removed.count, 0);

  const history = await store.getHistory();
  assert.equal(history.history.length, 0);

  const empty = await store.listNotes();
  assert.equal(empty.count, 0);
  assert.equal(empty.remainingSlots, 3);
  assert.equal(empty.isFull, false);
});

// ---------------------------------------------------------------------------
// HTTP API + SSE
// ---------------------------------------------------------------------------

test("http: health, notes, guard, can-add and CORS", async (t) => {
  const { api, base } = await startTestApi(t);

  const health = await readJsonResponse(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.service, "focus-line");
  assert.equal(health.body.version, "1.0.0");
  assert.equal(health.body.maxSlots, 3);
  assert.equal(health.body.port, api.getPort());

  const notes = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notes.status, 200);
  assert.deepEqual(notes.body.notes, []);
  assert.equal(notes.body.count, 0);
  assert.equal(notes.body.remainingSlots, 3);
  assert.equal(notes.body.canAdd, true);

  const guard = await readJsonResponse(`${base}/api/guard`);
  assert.equal(guard.status, 200);
  assert.equal(guard.body.ok, true);
  assert.equal(guard.body.canAdd, true);
  assert.equal(guard.body.reminder, null);

  const canAdd = await readJsonResponse(`${base}/api/can-add`);
  assert.equal(canAdd.status, 200);
  assert.equal(canAdd.body.canAdd, true);

  const preflight = await fetch(`${base}/api/notes`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("access-control-allow-origin"),
    "*",
  );
  assert.match(
    preflight.headers.get("access-control-allow-methods") || "",
    /POST/,
  );
});

test("http: three 201 adds, then 409 with the full reminder contract", async (t) => {
  const { base } = await startTestApi(t);

  for (let index = 0; index < 3; index += 1) {
    const added = await postJson(`${base}/api/notes`, {
      title: `HTTP 任务 ${index + 1}`,
      source: "test",
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.ok, true);
    assert.equal(added.body.code, "NOTE_ADDED");
    assert.equal(added.body.note.slot, index + 1);
  }

  const rejected = await postJson(`${base}/api/notes`, {
    title: "HTTP 第四件事",
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, "CLOTHESLINE_FULL");
  assert.equal(rejected.body.reason, "MAX_FOCUS_LIMIT_REACHED");
  assert.equal(rejected.body.attemptedTask, "HTTP 第四件事");
  assert.equal(rejected.body.currentNotes.length, 3);
  assert.ok(rejected.body.reminder.agentMessage.length > 0);
  assert.ok(rejected.body.reminder.spokenText.length > 0);
  assert.equal(
    rejected.body.reminder.uiToast,
    "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事",
  );

  const guard = await readJsonResponse(`${base}/api/guard`);
  assert.equal(guard.body.isFull, true);
  assert.equal(guard.body.reminder.agentMessage.length > 0, true);

  const schema = await readJsonResponse(`${base}/api/schema`);
  assert.equal(schema.status, 200);
  assert.equal(schema.body.maxSlots, 3);
  assert.ok(Array.isArray(schema.body.endpoints));
  assert.equal(
    schema.body.contracts.CLOTHESLINE_FULL.exampleResponse.code,
    "CLOTHESLINE_FULL",
  );
  assert.ok(schema.body.models.reminder.spokenText.length > 0);
  assert.ok(schema.body.sseEvents.includes("limit_rejected"));

  const invalid = await postJson(`${base}/api/notes`, { title: "" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "INVALID_INPUT");

  const badJsonResponse = await fetch(`${base}/api/notes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{ this is not json",
  });
  assert.equal(badJsonResponse.status, 400);
  const badJson = await badJsonResponse.json();
  assert.equal(badJson.code, "INVALID_JSON");
});

test("http: PATCH, DELETE and 404 handling", async (t) => {
  const { base } = await startTestApi(t);

  const added = await postJson(`${base}/api/notes`, {
    title: "待更新",
    detail: "旧说明",
  });
  assert.equal(added.status, 201);

  const patched = await patchJson(`${base}/api/notes/1`, {
    title: "已更新",
    detail: "新说明",
    color: "apricot",
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.code, "NOTE_UPDATED");
  assert.equal(patched.body.note.title, "已更新");
  assert.equal(patched.body.note.detail, "新说明");
  assert.equal(patched.body.note.color, "apricot");

  const patchedById = await patchJson(
    `${base}/api/notes/${added.body.note.id}`,
    { title: "按 id 更新" },
  );
  assert.equal(patchedById.status, 200);
  assert.equal(patchedById.body.note.title, "按 id 更新");

  const missingPatch = await patchJson(`${base}/api/notes/3`, {
    title: "不存在",
  });
  assert.equal(missingPatch.status, 404);
  assert.equal(missingPatch.body.code, "NOTE_NOT_FOUND");

  const removed = await readJsonResponse(
    `${base}/api/notes/${added.body.note.id}`,
    { method: "DELETE" },
  );
  assert.equal(removed.status, 200);
  assert.equal(removed.body.code, "NOTE_REMOVED");
  assert.equal(removed.body.count, 0);

  const missingDelete = await readJsonResponse(`${base}/api/notes/1`, {
    method: "DELETE",
  });
  assert.equal(missingDelete.status, 404);
  assert.equal(missingDelete.body.code, "NOTE_NOT_FOUND");
});

test("sse: receives init, note_added, limit_rejected, note_completed and ui_peek", async (t) => {
  const { base } = await startTestApi(t);

  const client = await openSse(`${base}/api/events`);
  try {
    const init = await waitForEvent(client, "init");
    const initial = JSON.parse(init.data);
    assert.equal(initial.ok, true);
    assert.equal(initial.count, 0);

    for (let index = 0; index < 3; index += 1) {
      const added = await postJson(`${base}/api/notes`, {
        title: `SSE 任务 ${index + 1}`,
      });
      assert.equal(added.status, 201);
    }

    const rejected = await postJson(`${base}/api/notes`, {
      title: "SSE 第四件事",
    });
    assert.equal(rejected.status, 409);

    const completed = await postJson(`${base}/api/notes/1/complete`, {});
    assert.equal(completed.status, 200);

    const peek = await postJson(`${base}/api/ui/peek`, {
      durationMs: 1234,
      reason: "test_peek",
    });
    assert.equal(peek.status, 200);
    assert.equal(peek.body.code, "PEEK_TRIGGERED");

    await waitForEvents(client, [
      "note_added",
      "limit_rejected",
      "note_completed",
      "ui_peek",
    ]);

    const addedEvents = client.events.filter(
      (event) => event.event === "note_added",
    );
    assert.equal(addedEvents.length, 3);

    const rejectedEvent = client.events.find(
      (event) => event.event === "limit_rejected",
    );
    const rejectedPayload = JSON.parse(rejectedEvent.data);
    assert.equal(rejectedPayload.attemptedTask, "SSE 第四件事");
    assert.ok(rejectedPayload.reminder.agentMessage.length > 0);
    assert.ok(rejectedPayload.reminder.spokenText.length > 0);
    assert.ok(rejectedPayload.timestamp);

    const completedEvent = client.events.find(
      (event) => event.event === "note_completed",
    );
    const completedPayload = JSON.parse(completedEvent.data);
    assert.equal(completedPayload.note.slot, 1);
    assert.equal(completedPayload.state.count, 2);

    const peekEvent = client.events.find(
      (event) => event.event === "ui_peek",
    );
    const peekPayload = JSON.parse(peekEvent.data);
    assert.equal(peekPayload.durationMs, 1234);
    assert.equal(peekPayload.reason, "test_peek");
  } finally {
    await client.close();
  }
});

test("http: static preview + renderer files are served safely", async (t) => {
  const { base, rendererDir } = await startTestApi(t);

  await fs.mkdir(rendererDir, { recursive: true });
  await fs.writeFile(
    path.join(rendererDir, "index.html"),
    "<!doctype html><title>Focus-Line Preview</title><h1>clothesline</h1>",
    "utf8",
  );
  await fs.writeFile(
    path.join(rendererDir, "styles.css"),
    "body { background: #f5efe6; }",
    "utf8",
  );
  await fs.writeFile(
    path.join(rendererDir, "app.js"),
    "console.log('focus-line');",
    "utf8",
  );

  const preview = await fetch(`${base}/preview`);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-type") || "", /text\/html/);
  assert.match(await preview.text(), /Focus-Line Preview/);

  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /clothesline/);

  const css = await fetch(`${base}/renderer/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") || "", /text\/css/);
  assert.match(await css.text(), /background/);

  const js = await fetch(`${base}/renderer/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") || "", /javascript/);
  assert.match(await js.text(), /focus-line/);

  const missing = await fetch(`${base}/renderer/nope.png`);
  assert.equal(missing.status, 404);
  await missing.text();

  const traversal = await fetch(`${base}/renderer/%2e%2e/secret.txt`);
  assert.ok([403, 404].includes(traversal.status));
  await traversal.text();
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

test("cli: offline fallback works and the 4th add exits 2", async (t) => {
  const dir = await makeTempDir("focus-line-cli-offline-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  for (let index = 0; index < 3; index += 1) {
    const result = await spawnCli([
      ...baseArgs,
      "add",
      `CLI 任务 ${index + 1}`,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonOutput(result, `add ${index + 1}`);
    assert.equal(body.ok, true);
    assert.equal(body.code, "NOTE_ADDED");
    assert.equal(body.note.slot, index + 1);
  }

  const rejected = await spawnCli([...baseArgs, "add", "CLI 第四件事"]);
  assert.equal(rejected.code, 2, rejected.stderr);
  const rejectedBody = parseJsonOutput(rejected, "4th add");
  assert.equal(rejectedBody.code, "CLOTHESLINE_FULL");
  assert.equal(rejectedBody.attemptedTask, "CLI 第四件事");
  assert.ok(rejectedBody.reminder.agentMessage.length > 0);
  assert.ok(rejectedBody.reminder.spokenText.length > 0);

  const list = await spawnCli([...baseArgs, "list"]);
  assert.equal(list.code, 0, list.stderr);
  const listed = parseJsonOutput(list, "list");
  assert.equal(listed.count, 3);
  assert.equal(listed.isFull, true);

  const check = await spawnCli([...baseArgs, "check"]);
  assert.equal(check.code, 0, check.stderr);
  const checked = parseJsonOutput(check, "check");
  assert.equal(checked.isFull, true);
  assert.ok(checked.reminder.agentMessage.length > 0);

  const done = await spawnCli([...baseArgs, "done", "1"]);
  assert.equal(done.code, 0, done.stderr);
  const completed = parseJsonOutput(done, "done");
  assert.equal(completed.code, "NOTE_COMPLETED");
  assert.equal(completed.count, 2);

  const history = await spawnCli([...baseArgs, "history"]);
  assert.equal(history.code, 0, history.stderr);
  const historyBody = parseJsonOutput(history, "history");
  assert.equal(historyBody.history.length, 1);

  const peek = await spawnCli([...baseArgs, "peek"]);
  assert.equal(peek.code, 1);
  const peekBody = parseJsonOutput(peek, "peek");
  assert.equal(peekBody.code, "API_UNAVAILABLE");
});

test("cli: live API mode uses HTTP and gets a 409 on the 4th note", async (t) => {
  const { api, base } = await startTestApi(t);
  const dir = await makeTempDir("focus-line-cli-live-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = [
    "--json",
    "--port",
    String(api.getPort()),
    "--data-dir",
    dir,
  ];

  for (let index = 0; index < 3; index += 1) {
    const result = await spawnCli([
      ...baseArgs,
      "add",
      `在线任务 ${index + 1}`,
      "--detail",
      "来自 CLI",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonOutput(result, `live add ${index + 1}`);
    assert.equal(body.ok, true);
    assert.equal(body.note.slot, index + 1);
  }

  const rejected = await spawnCli([...baseArgs, "add", "在线第四件事"]);
  assert.equal(rejected.code, 2, rejected.stderr);
  const rejectedBody = parseJsonOutput(rejected, "live 4th add");
  assert.equal(rejectedBody.code, "CLOTHESLINE_FULL");
  assert.ok(rejectedBody.reminder.spokenText.length > 0);

  const notes = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notes.body.count, 3);

  const done = await spawnCli([...baseArgs, "done", "2"]);
  assert.equal(done.code, 0, done.stderr);
  const doneBody = parseJsonOutput(done, "live done");
  assert.equal(doneBody.code, "NOTE_COMPLETED");
  assert.equal(doneBody.note.slot, 2);

  const guard = await readJsonResponse(`${base}/api/guard`);
  assert.equal(guard.body.count, 2);
  assert.equal(guard.body.remainingSlots, 1);
});

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

test("mcp: initialize, tools/list, 4th add reminder, complete and list", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  const initialized = await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-test", version: "1.0.0" },
  });

  assert.equal(initialized.jsonrpc, "2.0");
  assert.equal(initialized.result.protocolVersion, "2025-03-26");
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  assert.deepEqual(initialized.result.serverInfo, {
    name: "focus-line",
    version: "1.0.0",
  });

  mcp.notify("notifications/initialized");

  const ping = await mcp.request("ping");
  assert.deepEqual(ping.result, {});

  const listedTools = await mcp.request("tools/list");
  const tools = listedTools.result.tools;
  assert.equal(tools.length, 22);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      "focus_add_note",
      "focus_check_capacity",
      "focus_complete_note",
      "focus_daily_add",
      "focus_daily_check",
      "focus_daily_hang",
      "focus_daily_list",
      "focus_daily_remove",
      "focus_drawer_add",
      "focus_drawer_complete",
      "focus_drawer_list",
      "focus_drawer_pull",
      "focus_list_notes",
      "focus_note_slice",
      "focus_park_note",
      "focus_peek_clothesline",
      "focus_project_archive",
      "focus_project_list",
      "focus_project_pocket",
      "focus_project_slice",
      "focus_remove_note",
      "focus_snapshot",
    ].sort(),
  );

  const addTool = tools.find((tool) => tool.name === "focus_add_note");
  assert.deepEqual(addTool.inputSchema.required, ["title"]);
  assert.equal(addTool.inputSchema.properties.slot.enum.length, 3);
  assert.equal(addTool.inputSchema.properties.source.default, "antigravity");

  for (let index = 0; index < 3; index += 1) {
    const response = await mcp.request("tools/call", {
      name: "focus_add_note",
      arguments: {
        title: `MCP 任务 ${index + 1}`,
        detail: "MCP 测试",
        source: "antigravity",
      },
    });

    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.result.isError, false);
    const body = JSON.parse(response.result.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.code, "NOTE_ADDED");
    assert.equal(body.note.slot, index + 1);
  }

  const fourth = await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: { title: "MCP 第四件事", source: "antigravity" },
  });

  assert.equal(fourth.result.isError, false);
  const fourthText = fourth.result.content[0].text;
  assert.match(fourthText, /CLOTHESLINE_FULL/);
  assert.match(fourthText, /晾衣绳/);
  assert.match(fourthText, /不要再添加新任务/);
  assert.match(fourthText, /agentMessage/);
  assert.match(fourthText, /spokenText/);

  const capacity = await mcp.request("tools/call", {
    name: "focus_check_capacity",
    arguments: {},
  });
  const capacityBody = JSON.parse(capacity.result.content[0].text);
  assert.equal(capacityBody.isFull, true);
  assert.equal(capacityBody.canAdd, false);
  assert.ok(capacityBody.reminder.uiToast.length > 0);

  const completed = await mcp.request("tools/call", {
    name: "focus_complete_note",
    arguments: { target: 1 },
  });
  const completedBody = JSON.parse(completed.result.content[0].text);
  assert.equal(completedBody.ok, true);
  assert.equal(completedBody.code, "NOTE_COMPLETED");
  assert.equal(completedBody.note.slot, 1);

  const listAfter = await mcp.request("tools/call", {
    name: "focus_list_notes",
    arguments: {},
  });
  const listBody = JSON.parse(listAfter.result.content[0].text);
  assert.equal(listBody.count, 2);
  assert.equal(listBody.remainingSlots, 1);

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

test("mcp: protocol version negotiation falls back to 2024-11-05", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-version-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  const response = await mcp.request("initialize", {
    protocolVersion: "2099-01-01",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });

  assert.equal(response.result.protocolVersion, "2024-11-05");
  assert.equal(mcp.badLines.length, 0);
});

// ---------------------------------------------------------------------------
// Holding Tank drawer
// ---------------------------------------------------------------------------

test("store: drawer CRUD and parkNote move a stuck note into the Holding Tank", async (t) => {
  const { dir, store } = await makeStore(t);

  const first = await store.addToDrawer({
    title: "  以后再做  ",
    detail: "  等这周忙完  ",
    color: "sage",
    source: "test",
    reason: "  暂时卡住  ",
  });
  assert.equal(first.ok, true);
  assert.equal(first.status, 201);
  assert.equal(first.code, "DRAWER_ADDED");
  assert.match(first.item.id, /^drawer_[0-9a-f]{8}$/);
  assert.equal(first.item.title, "以后再做");
  assert.equal(first.item.detail, "等这周忙完");
  assert.equal(first.item.color, "sage");
  assert.equal(first.item.source, "test");
  assert.equal(first.item.reason, "暂时卡住");
  assert.ok(first.item.parkedAt);
  assert.equal(first.drawerCount, 1);
  assert.ok(first.agentMessage.length > 0);
  assert.ok(first.spokenText.length > 0);

  const second = await store.addToDrawer({ title: "第二件" });
  assert.equal(second.ok, true);
  assert.equal(second.status, 201);
  assert.equal(second.item.color, null);
  assert.equal(second.drawerCount, 2);

  const listed = await store.listDrawer();
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 2);
  assert.deepEqual(
    listed.items.map((item) => item.title),
    ["以后再做", "第二件"],
  );

  const updated = await store.updateDrawerItem(first.item.id, {
    title: "改过",
    detail: "新说明",
    color: "apricot",
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.status, 200);
  assert.equal(updated.code, "DRAWER_UPDATED");
  assert.equal(updated.item.title, "改过");
  assert.equal(updated.item.detail, "新说明");
  assert.equal(updated.item.color, "apricot");

  const badUpdate = await store.updateDrawerItem(first.item.id, { title: "" });
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.status, 400);
  assert.equal(badUpdate.code, "INVALID_INPUT");

  const missingUpdate = await store.updateDrawerItem("drawer_nope", {
    title: "x",
  });
  assert.equal(missingUpdate.status, 404);
  assert.equal(missingUpdate.code, "DRAWER_ITEM_NOT_FOUND");

  const invalidAdd = await store.addToDrawer({ title: "" });
  assert.equal(invalidAdd.ok, false);
  assert.equal(invalidAdd.status, 400);
  assert.equal(invalidAdd.code, "INVALID_INPUT");

  const invalidReason = await store.addToDrawer({
    title: "x",
    reason: "y".repeat(121),
  });
  assert.equal(invalidReason.ok, false);
  assert.equal(invalidReason.code, "INVALID_INPUT");

  await store.addNote({
    title: "卡住的任务",
    detail: "等待外部回复",
    color: "sage",
    source: "mcp",
    slot: 2,
  });

  const parked = await store.parkNote("2", { reason: "等对方回复" });
  assert.equal(parked.ok, true);
  assert.equal(parked.status, 200);
  assert.equal(parked.code, "NOTE_PARKED");
  assert.equal(parked.note.title, "卡住的任务");
  assert.equal(parked.note.slot, 2);
  assert.equal(parked.drawerItem.title, "卡住的任务");
  assert.equal(parked.drawerItem.reason, "等对方回复");
  assert.equal(parked.drawerItem.color, "sage");
  assert.equal(parked.count, 0);
  assert.equal(parked.drawerCount, 3);
  assert.equal(parked.remainingSlots, 3);
  assert.ok(parked.agentMessage.length > 0);
  assert.ok(parked.spokenText.length > 0);

  const history = await store.getHistory();
  assert.equal(history.history.length, 0);

  const notesAfter = await store.listNotes();
  assert.equal(notesAfter.count, 0);

  const missingPark = await store.parkNote("3");
  assert.equal(missingPark.status, 404);
  assert.equal(missingPark.code, "NOTE_NOT_FOUND");

  const removed = await store.removeDrawerItem(second.item.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 200);
  assert.equal(removed.code, "DRAWER_REMOVED");
  assert.equal(removed.drawerCount, 2);

  const missingRemove = await store.removeDrawerItem(second.item.id);
  assert.equal(missingRemove.status, 404);
  assert.equal(missingRemove.code, "DRAWER_ITEM_NOT_FOUND");

  const reloaded = new FocusStore({ dataDir: dir });
  const reloadedDrawer = await reloaded.listDrawer();
  assert.equal(reloadedDrawer.count, 2);
  assert.deepEqual(
    reloadedDrawer.items.map((item) => item.title),
    ["改过", "卡住的任务"],
  );
});

test("store: auto-pull on complete refills the exact freed slot", async (t) => {
  const { store } = await makeStore(t);

  await store.addNote({ title: "任务一" });
  await store.addNote({ title: "任务二" });
  await store.addNote({ title: "任务三" });

  await store.addToDrawer({
    title: "抽屉一",
    detail: "抽屉说明",
    color: "sage",
    source: "test",
  });
  const secondDrawer = await store.addToDrawer({ title: "抽屉二" });
  assert.equal(secondDrawer.drawerCount, 2);

  const completed = await store.completeNote("2");
  assert.equal(completed.ok, true);
  assert.equal(completed.status, 200);
  assert.equal(completed.code, "NOTE_COMPLETED");
  assert.equal(completed.note.title, "任务二");
  assert.equal(completed.note.slot, 2);
  assert.notEqual(completed.autoPulledNote, null);
  assert.equal(completed.autoPulledNote.slot, 2);
  assert.equal(completed.autoPulledNote.title, "抽屉一");
  assert.equal(completed.autoPulledNote.detail, "抽屉说明");
  assert.equal(completed.autoPulledNote.color, "sage");
  assert.equal(completed.autoPulledNote.source, "test");
  assert.equal(completed.drawerCount, 1);
  assert.equal(completed.count, 3);
  assert.equal(completed.isFull, true);
  assert.match(completed.agentMessage, /自动/);
  assert.match(completed.spokenText, /自动/);

  const notesAfter = await store.listNotes();
  assert.deepEqual(
    notesAfter.notes.map((note) => note.slot),
    [1, 2, 3],
  );
  assert.equal(
    notesAfter.notes.find((note) => note.slot === 2).title,
    "抽屉一",
  );

  const history = await store.getHistory();
  assert.equal(history.history.length, 1);
  assert.equal(history.history[0].title, "任务二");

  const completedNoPull = await store.completeNote(2, { autoPull: false });
  assert.equal(completedNoPull.ok, true);
  assert.equal(completedNoPull.autoPulledNote, null);
  assert.equal(completedNoPull.drawerCount, 1);
  assert.equal(completedNoPull.count, 2);
  assert.equal(completedNoPull.remainingSlots, 1);

  const notesAfterNoPull = await store.listNotes();
  assert.deepEqual(
    notesAfterNoPull.notes.map((note) => note.slot),
    [1, 3],
  );

  const drawerAfter = await store.listDrawer();
  assert.equal(drawerAfter.count, 1);
  assert.equal(drawerAfter.items[0].title, "抽屉二");
});

test("store: pullFromDrawer rejects with 409 while full and succeeds once a slot frees", async (t) => {
  const { store } = await makeStore(t);

  await store.addNote({ title: "任务一" });
  await store.addNote({ title: "任务二" });
  await store.addNote({ title: "任务三" });
  await store.addToDrawer({ title: "抽屉一" });
  const secondDrawer = await store.addToDrawer({ title: "抽屉二" });

  const rejected = await store.pullFromDrawer(null);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.code, "CLOTHESLINE_FULL");
  assert.equal(rejected.reason, "MAX_FOCUS_LIMIT_REACHED");
  assert.equal(rejected.attemptedTask, "抽屉一");
  assert.equal(rejected.currentNotes.length, 3);
  assert.equal(rejected.isFull, true);
  assert.ok(rejected.reminder.agentMessage.length > 0);
  assert.ok(rejected.reminder.spokenText.length > 0);

  assert.equal((await store.listDrawer()).count, 2);
  assert.equal((await store.listNotes()).count, 3);

  const completed = await store.completeNote(1, { autoPull: false });
  assert.equal(completed.count, 2);

  const pulled = await store.pullFromDrawer(null, { slot: 1 });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.status, 200);
  assert.equal(pulled.code, "DRAWER_PULLED");
  assert.equal(pulled.note.slot, 1);
  assert.equal(pulled.note.title, "抽屉一");
  assert.equal(pulled.count, 3);
  assert.equal(pulled.drawerCount, 1);
  assert.ok(pulled.agentMessage.length > 0);

  const missing = await store.pullFromDrawer("drawer_nope");
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "DRAWER_ITEM_NOT_FOUND");

  await store.removeDrawerItem(secondDrawer.item.id);
  const empty = await store.pullFromDrawer(null);
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 404);
  assert.equal(empty.code, "DRAWER_EMPTY");
  assert.equal(empty.error, "暂存抽屉里目前没有便签。");
});

test("http: drawer routes, park, pull, auto-pull complete and SSE drawer events", async (t) => {
  const { base } = await startTestApi(t);
  const client = await openSse(`${base}/api/events`);

  try {
    const init = await waitForEvent(client, "init");
    const initial = JSON.parse(init.data);
    assert.equal(initial.ok, true);
    assert.equal(initial.count, 0);
    assert.equal(initial.maxSlots, 3);
    assert.equal(initial.canAdd, true);
    assert.ok(initial.statusMessage.length > 0);
    assert.equal(initial.drawer.ok, true);
    assert.equal(initial.drawer.count, 0);
    assert.deepEqual(initial.drawer.items, []);

    const schemaResponse = await readJsonResponse(`${base}/api/schema`);
    assert.equal(schemaResponse.status, 200);
    assert.ok(
      schemaResponse.body.endpoints.some(
        (endpoint) => endpoint.path === "/api/drawer",
      ),
    );
    assert.ok(
      schemaResponse.body.endpoints.some(
        (endpoint) => endpoint.path === "/api/drawer/:id/pull",
      ),
    );
    assert.ok(
      schemaResponse.body.endpoints.some(
        (endpoint) => endpoint.path === "/api/notes/:idOrSlot/park",
      ),
    );
    assert.ok(schemaResponse.body.sseEvents.includes("drawer_updated"));
    assert.ok(schemaResponse.body.sseEvents.includes("note_parked"));
    assert.ok(schemaResponse.body.models.drawerItem);

    const drawer1 = await postJson(`${base}/api/drawer`, {
      title: "HTTP 抽屉一",
      detail: "说明",
      color: "sage",
      source: "test",
      reason: "稍后",
    });
    assert.equal(drawer1.status, 201);
    assert.equal(drawer1.body.code, "DRAWER_ADDED");
    assert.equal(drawer1.body.drawerCount, 1);

    const drawer2 = await postJson(`${base}/api/drawer`, {
      title: "HTTP 抽屉二",
    });
    assert.equal(drawer2.status, 201);
    assert.equal(drawer2.body.drawerCount, 2);

    const invalidDrawer = await postJson(`${base}/api/drawer`, { title: "" });
    assert.equal(invalidDrawer.status, 400);
    assert.equal(invalidDrawer.body.code, "INVALID_INPUT");

    const drawerList = await readJsonResponse(`${base}/api/drawer`);
    assert.equal(drawerList.status, 200);
    assert.equal(drawerList.body.count, 2);

    const patched = await patchJson(
      `${base}/api/drawer/${drawer1.body.item.id}`,
      { title: "HTTP 抽屉一改", color: "apricot" },
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.body.code, "DRAWER_UPDATED");
    assert.equal(patched.body.item.title, "HTTP 抽屉一改");

    const missingPatch = await patchJson(`${base}/api/drawer/drawer_nope`, {
      title: "x",
    });
    assert.equal(missingPatch.status, 404);
    assert.equal(missingPatch.body.code, "DRAWER_ITEM_NOT_FOUND");

    for (let index = 0; index < 3; index += 1) {
      const added = await postJson(`${base}/api/notes`, {
        title: `HTTP 任务 ${index + 1}`,
      });
      assert.equal(added.status, 201);
    }

    const parked = await postJson(`${base}/api/notes/2/park`, {
      reason: "等回复",
    });
    assert.equal(parked.status, 200);
    assert.equal(parked.body.code, "NOTE_PARKED");
    assert.equal(parked.body.count, 2);
    assert.equal(parked.body.drawerCount, 3);
    assert.equal(parked.body.note.slot, 2);

    const pulled = await postJson(`${base}/api/drawer/pull`, { slot: 2 });
    assert.equal(pulled.status, 200);
    assert.equal(pulled.body.code, "DRAWER_PULLED");
    assert.equal(pulled.body.note.slot, 2);
    assert.equal(pulled.body.count, 3);
    assert.equal(pulled.body.drawerCount, 2);

    const rejected = await postJson(
      `${base}/api/drawer/${drawer2.body.item.id}/pull`,
      {},
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "CLOTHESLINE_FULL");
    assert.ok(rejected.body.reminder.agentMessage.length > 0);

    const completed = await postJson(`${base}/api/notes/2/complete`, {
      autoPull: true,
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.body.code, "NOTE_COMPLETED");
    assert.equal(completed.body.note.slot, 2);
    assert.equal(completed.body.autoPulledNote.slot, 2);
    assert.equal(completed.body.autoPulledNote.title, "HTTP 抽屉二");
    assert.equal(completed.body.drawerCount, 1);
    assert.equal(completed.body.count, 3);

    const remaining = await readJsonResponse(`${base}/api/drawer`);
    assert.equal(remaining.body.count, 1);

    const removed = await readJsonResponse(
      `${base}/api/drawer/${remaining.body.items[0].id}`,
      { method: "DELETE" },
    );
    assert.equal(removed.status, 200);
    assert.equal(removed.body.code, "DRAWER_REMOVED");
    assert.equal(removed.body.drawerCount, 0);

    const emptyPull = await postJson(`${base}/api/drawer/pull`, {});
    assert.equal(emptyPull.status, 404);
    assert.equal(emptyPull.body.code, "DRAWER_EMPTY");

    await waitForEvents(client, ["drawer_updated", "note_parked"]);

    const parkedEvent = client.events.find(
      (event) => event.event === "note_parked",
    );
    const parkedPayload = JSON.parse(parkedEvent.data);
    assert.equal(parkedPayload.note.slot, 2);
    assert.equal(parkedPayload.drawerItem.title, "HTTP 任务 2");
    assert.ok(parkedPayload.state);
    assert.ok(parkedPayload.drawer.count >= 1);

    const drawerEvents = client.events.filter(
      (event) => event.event === "drawer_updated",
    );
    assert.ok(drawerEvents.length > 0);
    const lastDrawer = JSON.parse(drawerEvents[drawerEvents.length - 1].data);
    assert.ok(Array.isArray(lastDrawer.items));
    assert.equal(typeof lastDrawer.count, "number");
  } finally {
    await client.close();
  }
});

test("mcp: focus_drawer_add, focus_park_note, focus_drawer_list and focus_drawer_pull", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-drawer-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-drawer-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const added = await mcp.request("tools/call", {
    name: "focus_drawer_add",
    arguments: {
      title: "MCP 抽屉一",
      detail: "稍后处理",
      source: "antigravity",
      reason: "先不占用专注位",
    },
  });
  assert.equal(added.result.isError, false);
  const addedBody = JSON.parse(added.result.content[0].text);
  assert.equal(addedBody.code, "DRAWER_ADDED");
  assert.equal(addedBody.drawerCount, 1);
  assert.equal(addedBody.item.source, "antigravity");

  const note = await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: { title: "MCP 卡住的任务", source: "antigravity" },
  });
  const noteBody = JSON.parse(note.result.content[0].text);
  assert.equal(noteBody.code, "NOTE_ADDED");
  assert.equal(noteBody.note.slot, 1);

  const parked = await mcp.request("tools/call", {
    name: "focus_park_note",
    arguments: { target: noteBody.note.slot, reason: "等外部回复" },
  });
  const parkedBody = JSON.parse(parked.result.content[0].text);
  assert.equal(parkedBody.code, "NOTE_PARKED");
  assert.equal(parkedBody.note.title, "MCP 卡住的任务");
  assert.equal(parkedBody.drawerCount, 2);
  assert.equal(parkedBody.count, 0);

  const list = await mcp.request("tools/call", {
    name: "focus_drawer_list",
    arguments: {},
  });
  const listBody = JSON.parse(list.result.content[0].text);
  assert.equal(listBody.count, 2);
  assert.deepEqual(
    listBody.items.map((item) => item.title),
    ["MCP 抽屉一", "MCP 卡住的任务"],
  );

  const pulled = await mcp.request("tools/call", {
    name: "focus_drawer_pull",
    arguments: {},
  });
  const pulledBody = JSON.parse(pulled.result.content[0].text);
  assert.equal(pulledBody.code, "DRAWER_PULLED");
  assert.equal(pulledBody.note.title, "MCP 抽屉一");
  assert.equal(pulledBody.note.slot, 1);
  assert.equal(pulledBody.drawerCount, 1);

  await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: { title: "MCP 任务二" },
  });
  await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: { title: "MCP 任务三" },
  });

  const fullPull = await mcp.request("tools/call", {
    name: "focus_drawer_pull",
    arguments: {},
  });
  assert.equal(fullPull.result.isError, false);
  const fullText = fullPull.result.content[0].text;
  assert.match(fullText, /CLOTHESLINE_FULL/);
  assert.match(fullText, /不要再添加新任务/);
  assert.match(fullText, /agentMessage/);

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

test("cli: park and drawer add/list/pull/remove work offline", async (t) => {
  const dir = await makeTempDir("focus-line-cli-drawer-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  const note = await spawnCli([...baseArgs, "add", "CLI 卡住任务"]);
  assert.equal(note.code, 0, note.stderr);
  const noteBody = parseJsonOutput(note, "add note for park");
  assert.equal(noteBody.note.slot, 1);

  const park = await spawnCli([
    ...baseArgs,
    "park",
    "1",
    "--reason",
    "暂时卡住",
  ]);
  assert.equal(park.code, 0, park.stderr);
  const parkBody = parseJsonOutput(park, "park");
  assert.equal(parkBody.code, "NOTE_PARKED");
  assert.equal(parkBody.drawerCount, 1);
  assert.equal(parkBody.count, 0);

  const drawerAdd = await spawnCli([
    ...baseArgs,
    "drawer",
    "add",
    "CLI 抽屉任务",
    "--detail",
    "稍后处理",
    "--color",
    "sage",
  ]);
  assert.equal(drawerAdd.code, 0, drawerAdd.stderr);
  const drawerAddBody = parseJsonOutput(drawerAdd, "drawer add");
  assert.equal(drawerAddBody.code, "DRAWER_ADDED");
  assert.equal(drawerAddBody.item.title, "CLI 抽屉任务");
  assert.equal(drawerAddBody.drawerCount, 2);

  const drawerList = await spawnCli([...baseArgs, "drawer", "list"]);
  assert.equal(drawerList.code, 0, drawerList.stderr);
  const drawerListBody = parseJsonOutput(drawerList, "drawer list");
  assert.equal(drawerListBody.count, 2);

  const pull = await spawnCli([
    ...baseArgs,
    "drawer",
    "pull",
    "--slot",
    "2",
  ]);
  assert.equal(pull.code, 0, pull.stderr);
  const pullBody = parseJsonOutput(pull, "drawer pull");
  assert.equal(pullBody.code, "DRAWER_PULLED");
  assert.equal(pullBody.note.title, "CLI 卡住任务");
  assert.equal(pullBody.note.slot, 2);
  assert.equal(pullBody.drawerCount, 1);

  const noteTwo = await spawnCli([...baseArgs, "add", "CLI 任务二"]);
  assert.equal(noteTwo.code, 0, noteTwo.stderr);
  const noteThree = await spawnCli([...baseArgs, "add", "CLI 任务三"]);
  assert.equal(noteThree.code, 0, noteThree.stderr);

  const fullPull = await spawnCli([...baseArgs, "drawer", "pull"]);
  assert.equal(fullPull.code, 2, fullPull.stderr);
  const fullPullBody = parseJsonOutput(fullPull, "drawer pull full");
  assert.equal(fullPullBody.code, "CLOTHESLINE_FULL");
  assert.ok(fullPullBody.reminder.agentMessage.length > 0);

  const remaining = await spawnCli([...baseArgs, "drawer", "list"]);
  const remainingBody = parseJsonOutput(remaining, "drawer list remaining");
  assert.equal(remainingBody.count, 1);

  const removed = await spawnCli([
    ...baseArgs,
    "drawer",
    "remove",
    remainingBody.items[0].id,
  ]);
  assert.equal(removed.code, 0, removed.stderr);
  const removedBody = parseJsonOutput(removed, "drawer remove");
  assert.equal(removedBody.code, "DRAWER_REMOVED");
  assert.equal(removedBody.drawerCount, 0);
});

// ---------------------------------------------------------------------------
// Daily rituals (今日日课)
// ---------------------------------------------------------------------------

test("daily: 04:00 rollover, zero-debt reset, skip-bridged streak and recent7", async (t) => {
  assert.equal(DAILY_ROLLOVER_HOUR, 4);

  const before = atLocal(2026, 12, 9, 3, 59);
  const after = atLocal(2026, 12, 9, 4, 0);
  assert.equal(getLogicalDateKey(before), "2026-12-08");
  assert.equal(getLogicalDateKey(after), "2026-12-09");
  assert.equal(getLogicalDateKey(before.toISOString()), "2026-12-08");
  assert.equal(getLogicalDateKey(before.getTime()), "2026-12-08");

  assert.equal(shiftDateKey("2026-12-09", -6), "2026-12-03");
  assert.equal(shiftDateKey("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDateKey("2024-03-01", -1), "2024-02-29");
  assert.equal(shiftDateKey("2026-12-31", 1), "2027-01-01");

  const { store } = await makeStore(t);
  const dailyEvents = [];
  store.on("daily_updated", (payload) => dailyEvents.push(payload));

  const created = await store.addDaily({
    title: "晨间冥想",
    detail: "十分钟",
    now: atLocal(2026, 12, 9, 10),
  });
  assert.equal(created.ok, true);
  assert.equal(created.status, 201);
  assert.equal(created.code, "DAILY_ADDED");
  assert.match(created.item.id, /^daily_[0-9a-f]{8}$/);
  assert.equal(created.daily.dateKey, "2026-12-09");
  assert.equal(created.daily.totalCount, 1);
  assert.equal(created.daily.pendingCount, 1);
  assert.equal(created.daily.allSettled, false);
  assert.equal(typeof created.daily.summaryText, "string");
  assert.ok(created.agentMessage.length > 0);
  assert.ok(created.spokenText.length > 0);
  assert.ok(dailyEvents.length > 0);

  const invalid = await store.addDaily({ title: "" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, "INVALID_INPUT");

  const history = [
    [5, "done"],
    [6, "skip"],
    [7, "done"],
    [8, "done"],
    [9, "done"],
  ];
  for (const [day, status] of history) {
    const checked = await store.checkDaily(created.item.id, {
      status,
      now: atLocal(2026, 12, day, 10),
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.code, "DAILY_CHECKED");
  }

  const today = await store.listDaily({ now: atLocal(2026, 12, 9, 10) });
  assert.equal(today.dateKey, "2026-12-09");
  assert.equal(today.rolloverHour, 4);
  assert.equal(today.totalCount, 1);
  assert.equal(today.doneCount, 1);
  assert.equal(today.skippedCount, 0);
  assert.equal(today.settledCount, 1);
  assert.equal(today.pendingCount, 0);
  assert.equal(today.allSettled, true);

  const item = today.items[0];
  assert.equal(item.todayStatus, "done");
  assert.equal(item.hungNote, null);
  assert.equal(item.hungSlot, null);
  // Dec 5 done, Dec 6 skipped (bridge), Dec 7/8/9 done => 4.
  assert.equal(item.streak, 4);
  assert.equal(item.recent7.length, 7);
  assert.deepEqual(
    item.recent7.map((day) => day.dateKey),
    [
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
    ],
  );
  assert.deepEqual(
    item.recent7.map((day) => day.status),
    ["missed", "missed", "done", "skipped", "done", "done", "done"],
  );
  assert.equal(item.recent7[6].isToday, true);
  assert.equal(item.recent7[5].isToday, false);

  // Clean next-day reset: same one ritual, still pending, no debt snowball.
  const nextDay = await store.listDaily({ now: atLocal(2026, 12, 10, 10) });
  assert.equal(nextDay.dateKey, "2026-12-10");
  assert.equal(nextDay.totalCount, 1);
  assert.equal(nextDay.items[0].todayStatus, "pending");
  assert.equal(nextDay.items[0].completedDates.length, 4);
  assert.equal(nextDay.items[0].skippedDates.length, 1);
  assert.equal(nextDay.pendingCount, 1);
  assert.equal(nextDay.allSettled, false);
  // Yesterday's run still counts toward the streak.
  assert.equal(nextDay.items[0].streak, 4);

  // Toggle semantics: a settled day toggles to undo, then back to done.
  const undone = await store.checkDaily(created.item.id, {
    now: atLocal(2026, 12, 9, 10),
  });
  assert.equal(undone.item.todayStatus, "pending");
  const reDone = await store.checkDaily(created.item.id, {
    now: atLocal(2026, 12, 9, 10),
  });
  assert.equal(reDone.item.todayStatus, "done");

  const invalidStatus = await store.checkDaily(created.item.id, {
    status: "nope",
  });
  assert.equal(invalidStatus.ok, false);
  assert.equal(invalidStatus.status, 400);
  assert.equal(invalidStatus.code, "INVALID_INPUT");

  const missing = await store.checkDaily("daily_nope", {});
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "DAILY_NOT_FOUND");
});

test("daily: two-way clothesline linkage, auto-pull, duplicate hang and full rejection", async (t) => {
  const { store } = await makeStore(t);
  const noon = atLocal(2026, 12, 9, 12);

  const first = await store.addDaily({
    title: "晨间冥想",
    detail: "十分钟",
    now: noon,
  });
  const firstId = first.item.id;

  const hung = await store.hangDaily(firstId, { now: noon });
  assert.equal(hung.ok, true);
  assert.equal(hung.status, 201);
  assert.equal(hung.code, "DAILY_HUNG");
  assert.equal(hung.note.slot, 1);
  assert.equal(hung.note.dailyId, firstId);
  assert.equal(hung.note.title, "晨间冥想");
  assert.equal(hung.note.detail, "十分钟");
  assert.equal(hung.note.color, "cream");
  assert.equal(hung.count, 1);
  assert.equal(hung.remainingSlots, 2);
  assert.equal(hung.item.hungSlot, 1);
  assert.equal(hung.item.hungNote.id, hung.note.id);
  assert.equal(hung.daily.totalCount, 1);
  assert.ok(hung.agentMessage.length > 0);
  assert.ok(hung.spokenText.length > 0);

  const duplicate = await store.hangDaily(firstId, { now: noon });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.code, "DAILY_ALREADY_HUNG");
  assert.equal(duplicate.error, "这项日课已经挂在晾衣绳上了。");
  assert.equal(duplicate.note.id, hung.note.id);

  // Completing the linked active note marks the daily ritual done for today.
  const completed = await store.completeNote(hung.note.id, { now: noon });
  assert.equal(completed.ok, true);
  assert.equal(completed.code, "NOTE_COMPLETED");

  const afterComplete = await store.listDaily({ now: noon });
  assert.equal(afterComplete.items[0].todayStatus, "done");
  assert.equal(afterComplete.items[0].hungNote, null);
  assert.equal(
    afterComplete.items[0].completedDates.includes("2026-12-09"),
    true,
  );
  assert.equal(afterComplete.doneCount, 1);
  assert.equal((await store.listNotes()).count, 0);

  // checkDaily("done") frees the linked note without blindly shifting the drawer by default,
  // and supports explicit autoPull when requested.
  const second = await store.addDaily({ title: "晚间复盘", now: noon });
  const secondId = second.item.id;
  const hungSecond = await store.hangDaily(secondId, { now: noon, slot: 2 });
  assert.equal(hungSecond.note.slot, 2);
  await store.addToDrawer({ title: "抽屉补位" });

  const checkedNoPull = await store.checkDaily(secondId, {
    status: "done",
    now: noon,
  });
  assert.equal(checkedNoPull.ok, true);
  assert.equal(checkedNoPull.code, "DAILY_CHECKED");
  assert.equal(checkedNoPull.item.todayStatus, "done");
  assert.equal(checkedNoPull.item.hungNote, null);
  assert.equal(checkedNoPull.autoPulledNote, null);
  assert.equal(checkedNoPull.suggestions.length, 1);
  assert.equal(checkedNoPull.suggestions[0].title, "抽屉补位");
  assert.equal((await store.listNotes()).count, 0);
  assert.equal((await store.listDrawer()).count, 1);

  await store.checkDaily(secondId, { status: "undo", now: noon });
  const reHungSecond = await store.hangDaily(secondId, { now: noon, slot: 2 });
  assert.equal(reHungSecond.note.slot, 2);

  const checked = await store.checkDaily(secondId, {
    status: "done",
    autoPull: true,
    now: noon,
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.code, "DAILY_CHECKED");
  assert.equal(checked.item.todayStatus, "done");
  assert.equal(checked.item.hungNote, null);
  assert.notEqual(checked.autoPulledNote, null);
  assert.equal(checked.autoPulledNote.slot, 2);
  assert.equal(checked.autoPulledNote.title, "抽屉补位");
  assert.equal((await store.listDrawer()).count, 0);

  const notesAfterPull = await store.listNotes();
  assert.equal(notesAfterPull.count, 1);
  assert.equal(notesAfterPull.notes[0].title, "抽屉补位");
  assert.equal(notesAfterPull.notes[0].dailyId, null);

  const afterDoneHistory = await store.getHistory();
  assert.ok(afterDoneHistory.history.some((entry) => entry.title === "晚间复盘"));

  // checkDaily("skip") removes the linked note without history or auto-pull.
  const third = await store.addDaily({ title: "午间散步", now: noon });
  const thirdId = third.item.id;
  const hungThird = await store.hangDaily(thirdId, { now: noon });
  assert.ok(hungThird.note.slot >= 1 && hungThird.note.slot <= 3);

  const historyCountBefore = (await store.getHistory()).history.length;
  const skipped = await store.checkDaily(thirdId, {
    status: "skip",
    now: noon,
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.item.todayStatus, "skipped");
  assert.equal(skipped.item.hungNote, null);
  assert.equal(skipped.autoPulledNote, null);

  const notesAfterSkip = await store.listNotes();
  assert.equal(
    notesAfterSkip.notes.some((note) => note.dailyId === thirdId),
    false,
  );
  const afterSkipHistory = await store.getHistory();
  assert.equal(afterSkipHistory.history.length, historyCountBefore);
  assert.equal(
    afterSkipHistory.history.some((entry) => entry.title === "午间散步"),
    false,
  );

  // The strict 3-note cap still applies when hanging a daily ritual.
  await store.addNote({ title: "占位二" });
  await store.addNote({ title: "占位三" });
  assert.equal((await store.listNotes()).count, 3);

  const fourth = await store.addDaily({ title: "阅读", now: noon });
  const rejected = await store.hangDaily(fourth.item.id, { now: noon });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.code, "CLOTHESLINE_FULL");
  assert.equal(rejected.reason, "MAX_FOCUS_LIMIT_REACHED");
  assert.equal(rejected.attemptedTask, "阅读");
  assert.equal(rejected.currentNotes.length, 3);
  assert.equal(rejected.remainingSlots, 0);
  assert.ok(rejected.reminder.agentMessage.length > 0);
  assert.ok(rejected.reminder.spokenText.length > 0);
});

test("http: daily routes, SSE init.daily and daily_updated events", async (t) => {
  const { base } = await startTestApi(t);
  const client = await openSse(`${base}/api/events`);

  try {
    const init = await waitForEvent(client, "init");
    const initial = JSON.parse(init.data);
    assert.equal(initial.daily.ok, true);
    assert.equal(initial.daily.totalCount, 0);
    assert.equal(initial.daily.rolloverHour, 4);
    assert.equal(typeof initial.daily.dateKey, "string");
    assert.equal(typeof initial.daily.summaryText, "string");
    assert.equal(typeof initial.daily.spokenText, "string");

    const created = await postJson(`${base}/api/daily`, {
      title: "HTTP 日课",
      detail: "十分钟",
      source: "test",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.code, "DAILY_ADDED");
    const id = created.body.item.id;
    assert.equal(created.body.item.todayStatus, "pending");
    assert.equal(created.body.daily.totalCount, 1);

    const list = await readJsonResponse(`${base}/api/daily`);
    assert.equal(list.status, 200);
    assert.equal(list.body.totalCount, 1);
    assert.equal(list.body.items[0].recent7.length, 7);

    const patched = await patchJson(`${base}/api/daily/${id}`, {
      title: "HTTP 日课改",
      detail: "十五分钟",
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.code, "DAILY_UPDATED");
    assert.equal(patched.body.item.title, "HTTP 日课改");
    assert.equal(patched.body.item.detail, "十五分钟");

    const hung = await postJson(`${base}/api/daily/${id}/hang`, { slot: 2 });
    assert.equal(hung.status, 201);
    assert.equal(hung.body.code, "DAILY_HUNG");
    assert.equal(hung.body.note.slot, 2);
    assert.equal(hung.body.note.title, "HTTP 日课改");
    assert.equal(hung.body.note.dailyId, id);

    const checked = await postJson(`${base}/api/daily/${id}/check`, {
      status: "done",
    });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.code, "DAILY_CHECKED");
    assert.equal(checked.body.item.todayStatus, "done");
    assert.equal(checked.body.item.hungNote, null);
    assert.equal((await readJsonResponse(`${base}/api/notes`)).body.count, 0);

    const undone = await postJson(`${base}/api/daily/${id}/check`, {
      status: "undo",
    });
    assert.equal(undone.status, 200);
    assert.equal(undone.body.item.todayStatus, "pending");

    const invalid = await postJson(`${base}/api/daily`, { title: "" });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "INVALID_INPUT");

    const missing = await postJson(`${base}/api/daily/daily_nope/check`, {
      status: "done",
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "DAILY_NOT_FOUND");

    const missingPatch = await patchJson(`${base}/api/daily/daily_nope`, {
      title: "x",
    });
    assert.equal(missingPatch.status, 404);
    assert.equal(missingPatch.body.code, "DAILY_NOT_FOUND");

    await waitForEvent(client, "daily_updated");
    const dailyEvents = client.events.filter(
      (event) => event.event === "daily_updated",
    );
    assert.ok(dailyEvents.length > 0);
    const dailyPayload = JSON.parse(dailyEvents[dailyEvents.length - 1].data);
    assert.equal(typeof dailyPayload.totalCount, "number");
    assert.ok(Array.isArray(dailyPayload.items));
    assert.equal(dailyPayload.rolloverHour, 4);

    const removed = await readJsonResponse(`${base}/api/daily/${id}`, {
      method: "DELETE",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.code, "DAILY_REMOVED");
    assert.equal(removed.body.daily.totalCount, 0);

    const schema = await readJsonResponse(`${base}/api/schema`);
    assert.ok(
      schema.body.endpoints.some((endpoint) => endpoint.path === "/api/daily"),
    );
    assert.ok(
      schema.body.endpoints.some(
        (endpoint) => endpoint.path === "/api/daily/:id/check",
      ),
    );
    assert.ok(
      schema.body.endpoints.some(
        (endpoint) => endpoint.path === "/api/daily/:id/hang",
      ),
    );
    assert.ok(schema.body.sseEvents.includes("daily_updated"));
    assert.ok(schema.body.models.dailyItem);
  } finally {
    await client.close();
  }
});

test("cli: daily commands work offline and online, with 409 exit code 2", async (t) => {
  const dir = await makeTempDir("focus-line-cli-daily-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  const added = await spawnCli([
    ...baseArgs,
    "daily",
    "add",
    "CLI 日课",
    "--detail",
    "十分钟",
    "--source",
    "cli",
  ]);
  assert.equal(added.code, 0, added.stderr);
  const addedBody = parseJsonOutput(added, "daily add");
  assert.equal(addedBody.code, "DAILY_ADDED");
  assert.equal(addedBody.item.title, "CLI 日课");
  assert.equal(addedBody.item.source, "cli");
  const id = addedBody.item.id;

  const list = await spawnCli([...baseArgs, "daily", "list"]);
  assert.equal(list.code, 0, list.stderr);
  const listBody = parseJsonOutput(list, "daily list");
  assert.equal(listBody.totalCount, 1);
  assert.equal(listBody.items[0].todayStatus, "pending");
  assert.equal(listBody.items[0].recent7.length, 7);

  const hang = await spawnCli([...baseArgs, "daily", "hang", id]);
  assert.equal(hang.code, 0, hang.stderr);
  const hangBody = parseJsonOutput(hang, "daily hang");
  assert.equal(hangBody.code, "DAILY_HUNG");
  assert.equal(hangBody.note.dailyId, id);
  assert.equal(hangBody.note.slot, 1);

  const done = await spawnCli([...baseArgs, "daily", "done", id]);
  assert.equal(done.code, 0, done.stderr);
  const doneBody = parseJsonOutput(done, "daily done");
  assert.equal(doneBody.code, "DAILY_CHECKED");
  assert.equal(doneBody.item.todayStatus, "done");

  const skip = await spawnCli([...baseArgs, "daily", "skip", id]);
  assert.equal(skip.code, 0, skip.stderr);
  const skipBody = parseJsonOutput(skip, "daily skip");
  assert.equal(skipBody.item.todayStatus, "skipped");

  const undo = await spawnCli([...baseArgs, "daily", "undo", id]);
  assert.equal(undo.code, 0, undo.stderr);
  const undoBody = parseJsonOutput(undo, "daily undo");
  assert.equal(undoBody.item.todayStatus, "pending");

  const secondAdd = await spawnCli([...baseArgs, "daily", "add", "CLI 日课二"]);
  assert.equal(secondAdd.code, 0, secondAdd.stderr);
  const secondId = parseJsonOutput(secondAdd, "daily add 2").item.id;

  // The 3-note clothesline cap must still win over a daily hang.
  for (let index = 0; index < 3; index += 1) {
    const note = await spawnCli([
      ...baseArgs,
      "add",
      `CLI 占位 ${index + 1}`,
    ]);
    assert.equal(note.code, 0, note.stderr);
  }

  const full = await spawnCli([...baseArgs, "daily", "hang", secondId]);
  assert.equal(full.code, 2, full.stderr);
  const fullBody = parseJsonOutput(full, "daily hang full");
  assert.equal(fullBody.code, "CLOTHESLINE_FULL");
  assert.equal(fullBody.attemptedTask, "CLI 日课二");
  assert.ok(fullBody.reminder.agentMessage.length > 0);
  assert.ok(fullBody.reminder.spokenText.length > 0);

  const removed = await spawnCli([...baseArgs, "daily", "remove", secondId]);
  assert.equal(removed.code, 0, removed.stderr);
  const removedBody = parseJsonOutput(removed, "daily remove");
  assert.equal(removedBody.code, "DAILY_REMOVED");
  assert.equal(removedBody.daily.totalCount, 1);

  // Online mode goes through the live API.
  const { api, base } = await startTestApi(t);
  const liveArgs = [
    "--json",
    "--port",
    String(api.getPort()),
    "--data-dir",
    dir,
  ];

  const liveAdd = await spawnCli([...liveArgs, "daily", "add", "在线日课"]);
  assert.equal(liveAdd.code, 0, liveAdd.stderr);
  const liveAddBody = parseJsonOutput(liveAdd, "live daily add");
  assert.equal(liveAddBody.code, "DAILY_ADDED");
  const liveId = liveAddBody.item.id;

  const liveHang = await spawnCli([
    ...liveArgs,
    "daily",
    "hang",
    liveId,
    "--slot",
    "3",
  ]);
  assert.equal(liveHang.code, 0, liveHang.stderr);
  const liveHangBody = parseJsonOutput(liveHang, "live daily hang");
  assert.equal(liveHangBody.code, "DAILY_HUNG");
  assert.equal(liveHangBody.note.slot, 3);

  const liveCheck = await spawnCli([...liveArgs, "daily", "done", liveId]);
  assert.equal(liveCheck.code, 0, liveCheck.stderr);
  assert.equal(
    parseJsonOutput(liveCheck, "live daily done").item.todayStatus,
    "done",
  );

  const serverDaily = await readJsonResponse(`${base}/api/daily`);
  assert.equal(
    serverDaily.body.items.some(
      (item) => item.id === liveId && item.todayStatus === "done",
    ),
    true,
  );
});

test("mcp: focus_daily_* tools list/add/check/hang/remove and CLOTHESLINE_FULL", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-daily-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-daily-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const tools = (await mcp.request("tools/list")).result.tools;
  const addTool = tools.find((tool) => tool.name === "focus_daily_add");
  assert.deepEqual(addTool.inputSchema.required, ["title"]);
  assert.equal(addTool.inputSchema.properties.source.default, "antigravity");

  const checkTool = tools.find((tool) => tool.name === "focus_daily_check");
  assert.deepEqual(checkTool.inputSchema.properties.status.enum, [
    "done",
    "skip",
    "undo",
  ]);
  assert.equal(checkTool.inputSchema.properties.status.default, "done");

  const hangTool = tools.find((tool) => tool.name === "focus_daily_hang");
  assert.deepEqual(hangTool.inputSchema.properties.slot.enum, [1, 2, 3]);

  const added = await mcp.request("tools/call", {
    name: "focus_daily_add",
    arguments: { title: "MCP 日课", detail: "十分钟" },
  });
  assert.equal(added.result.isError, false);
  const addedBody = JSON.parse(added.result.content[0].text);
  assert.equal(addedBody.code, "DAILY_ADDED");
  assert.equal(addedBody.item.source, "antigravity");
  const id = addedBody.item.id;

  const listed = await mcp.request("tools/call", {
    name: "focus_daily_list",
    arguments: {},
  });
  const listedBody = JSON.parse(listed.result.content[0].text);
  assert.equal(listedBody.totalCount, 1);
  assert.equal(listedBody.items[0].todayStatus, "pending");

  const hung = await mcp.request("tools/call", {
    name: "focus_daily_hang",
    arguments: { id },
  });
  const hungBody = JSON.parse(hung.result.content[0].text);
  assert.equal(hungBody.code, "DAILY_HUNG");
  assert.equal(hungBody.note.dailyId, id);

  const checked = await mcp.request("tools/call", {
    name: "focus_daily_check",
    arguments: { id, status: "done" },
  });
  const checkedBody = JSON.parse(checked.result.content[0].text);
  assert.equal(checkedBody.code, "DAILY_CHECKED");
  assert.equal(checkedBody.item.todayStatus, "done");

  const notesAfter = await mcp.request("tools/call", {
    name: "focus_list_notes",
    arguments: {},
  });
  assert.equal(JSON.parse(notesAfter.result.content[0].text).count, 0);

  // 3-note cap still wins; the tool text must surface the full reminder.
  for (let index = 0; index < 3; index += 1) {
    await mcp.request("tools/call", {
      name: "focus_add_note",
      arguments: { title: `MCP 占位 ${index + 1}` },
    });
  }

  const second = await mcp.request("tools/call", {
    name: "focus_daily_add",
    arguments: { title: "MCP 日课二" },
  });
  const secondBody = JSON.parse(second.result.content[0].text);

  const full = await mcp.request("tools/call", {
    name: "focus_daily_hang",
    arguments: { id: secondBody.item.id },
  });
  assert.equal(full.result.isError, false);
  const fullText = full.result.content[0].text;
  assert.match(fullText, /CLOTHESLINE_FULL/);
  assert.match(fullText, /agentMessage/);
  assert.match(fullText, /不要再添加新任务/);

  const removed = await mcp.request("tools/call", {
    name: "focus_daily_remove",
    arguments: { id },
  });
  const removedBody = JSON.parse(removed.result.content[0].text);
  assert.equal(removedBody.code, "DAILY_REMOVED");
  assert.equal(removedBody.daily.totalCount, 1);

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

// ---------------------------------------------------------------------------
// Project dividers, tear & slice, same-thread auto-pull and empty-divider pulse
// ---------------------------------------------------------------------------

test("store: project CRUD, color inheritance, idempotent add, archive and remove", async (t) => {
  const { dir, store } = await makeStore(t);
  const projectEvents = [];
  store.on("projects_updated", (payload) => projectEvents.push(payload));

  const first = await store.addProject({ title: "  奥德赛计划  " });
  assert.equal(first.ok, true);
  assert.equal(first.status, 201);
  assert.equal(first.code, "PROJECT_ADDED");
  assert.match(first.project.id, /^proj_[0-9a-f]{8}$/);
  assert.equal(first.project.title, "奥德赛计划");
  assert.equal(first.project.color, "sage");
  assert.equal(first.project.status, "active");
  assert.equal(first.project.archivedAt, null);
  assert.equal(first.project.needsNextStep, true);
  assert.equal(first.projects.ok, true);
  assert.equal(first.projects.projects.length, 1);
  assert.equal(first.projects.activeCount, 1);
  assert.equal(first.projects.needsNextStepCount, 1);
  assert.ok(projectEvents.length > 0);

  const duplicate = await store.addProject({ title: " 奥德赛计划 " });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.code, "PROJECT_EXISTS");
  assert.equal(duplicate.project.id, first.project.id);
  assert.equal((await store.listProjects()).projects.length, 1);

  const second = await store.addProject({
    title: "第二主线",
    color: "apricot",
  });
  assert.equal(second.code, "PROJECT_ADDED");
  assert.equal(second.project.color, "apricot");

  const note = await store.addNote({
    title: "第一步",
    projectId: first.project.id,
  });
  assert.equal(note.ok, true);
  assert.equal(note.note.projectId, first.project.id);
  assert.equal(note.note.color, "sage");
  assert.equal(note.note.projectTitle, "奥德赛计划");
  assert.equal(note.note.projectColor, "sage");

  const drawerAdded = await store.addToDrawer({
    title: "抽屉里的第二步",
    projectId: first.project.id,
  });
  assert.equal(drawerAdded.item.projectId, first.project.id);
  assert.equal(drawerAdded.item.color, "sage");
  assert.equal(drawerAdded.item.projectTitle, "奥德赛计划");
  assert.equal(drawerAdded.item.projectColor, "sage");

  const listed = await store.listProjects();
  const enriched = listed.projects.find(
    (project) => project.id === first.project.id,
  );
  assert.equal(enriched.activeNoteCount, 1);
  assert.deepEqual(enriched.activeSlots, [1]);
  assert.equal(enriched.drawerCount, 1);
  assert.equal(enriched.needsNextStep, false);

  const updated = await store.updateProject(first.project.id, {
    title: "奥德赛计划·改",
    color: "cream",
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.status, 200);
  assert.equal(updated.code, "PROJECT_UPDATED");
  assert.equal(updated.project.title, "奥德赛计划·改");
  assert.equal(updated.project.color, "cream");

  const notesAfterUpdate = await store.listNotes();
  assert.equal(notesAfterUpdate.notes[0].color, "cream");
  assert.equal(notesAfterUpdate.notes[0].projectTitle, "奥德赛计划·改");
  assert.equal(notesAfterUpdate.notes[0].projectColor, "cream");
  const drawerAfterUpdate = await store.listDrawer();
  assert.equal(drawerAfterUpdate.items[0].color, "cream");

  const badUpdate = await store.updateProject(first.project.id, {
    color: "neon",
  });
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.status, 400);
  assert.equal(badUpdate.code, "INVALID_INPUT");

  const missingUpdate = await store.updateProject("proj_nope", { title: "x" });
  assert.equal(missingUpdate.ok, false);
  assert.equal(missingUpdate.status, 404);
  assert.equal(missingUpdate.code, "PROJECT_NOT_FOUND");

  const reloaded = new FocusStore({ dataDir: dir });
  const reloadedProjects = await reloaded.listProjects();
  assert.equal(reloadedProjects.projects.length, 2);
  const reloadedFirst = reloadedProjects.projects.find(
    (project) => project.id === first.project.id,
  );
  assert.equal(reloadedFirst.title, "奥德赛计划·改");
  assert.equal(reloadedFirst.color, "cream");
  const reloadedNotes = await reloaded.listNotes();
  assert.equal(reloadedNotes.notes[0].projectId, first.project.id);
  assert.equal(reloadedNotes.notes[0].projectTitle, "奥德赛计划·改");

  const archived = await store.archiveProject(first.project.id);
  assert.equal(archived.ok, true);
  assert.equal(archived.status, 200);
  assert.equal(archived.code, "PROJECT_ARCHIVED");
  assert.equal(archived.project.status, "archived");
  assert.ok(archived.project.archivedAt);

  const activeOnly = await store.listProjects();
  assert.equal(
    activeOnly.projects.some((project) => project.id === first.project.id),
    false,
  );
  assert.equal(activeOnly.activeCount, 1);
  const withArchived = await store.listProjects({ includeArchived: true });
  assert.equal(withArchived.projects.length, 2);

  const removed = await store.removeProject(first.project.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 200);
  assert.equal(removed.code, "PROJECT_REMOVED");
  const notesAfterRemove = await store.listNotes();
  assert.equal(notesAfterRemove.notes[0].projectId, null);
  const drawerAfterRemove = await store.listDrawer();
  assert.equal(drawerAfterRemove.items[0].projectId, null);

  const missingRemove = await store.removeProject(first.project.id);
  assert.equal(missingRemove.ok, false);
  assert.equal(missingRemove.status, 404);
  assert.equal(missingRemove.code, "PROJECT_NOT_FOUND");
});

test("http: PATCH note joins, creates and detaches project threads", async (t) => {
  const { base } = await startTestApi(t);

  const createdProject = await postJson(`${base}/api/projects`, {
    title: "既有主线",
    color: "sage",
  });
  assert.equal(createdProject.status, 201);
  const existingProj = createdProject.body.project;

  const added = await postJson(`${base}/api/notes`, {
    title: "散笺上的便签",
    color: "cream",
    projectId: null,
  });
  assert.equal(added.status, 201);
  assert.equal(added.body.note.projectId, null);
  const noteId = added.body.note.id;
  const notePath = `${base}/api/notes/${encodeURIComponent(noteId)}`;

  // Join an existing project by id and inherit its washi paper color.
  const joined = await patchJson(notePath, { projectId: existingProj.id });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.ok, true);
  assert.equal(joined.body.note.projectId, existingProj.id);
  assert.equal(joined.body.note.projectTitle, "既有主线");
  assert.equal(joined.body.note.projectColor, existingProj.color);
  assert.equal(joined.body.note.color, existingProj.color);

  const notesAfterJoin = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notesAfterJoin.body.notes[0].projectId, existingProj.id);
  assert.equal(notesAfterJoin.body.notes[0].projectTitle, "既有主线");

  const projectsAfterJoin = await readJsonResponse(`${base}/api/projects`);
  const joinedProject = projectsAfterJoin.body.projects.find(
    (project) => project.id === existingProj.id,
  );
  assert.equal(joinedProject.activeNoteCount, 1);
  assert.equal(joinedProject.needsNextStep, false);

  // A brand-new projectTitle creates and joins a new active thread on the fly.
  const createdThread = await patchJson(notePath, {
    projectTitle: "全新主线",
  });
  assert.equal(createdThread.status, 200);
  assert.equal(createdThread.body.ok, true);
  assert.equal(createdThread.body.note.projectTitle, "全新主线");
  assert.ok(createdThread.body.note.projectId);
  assert.notEqual(createdThread.body.note.projectId, existingProj.id);

  const notesAfterCreate = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notesAfterCreate.body.notes[0].projectTitle, "全新主线");
  assert.equal(
    notesAfterCreate.body.notes[0].projectId,
    createdThread.body.note.projectId,
  );

  const projectsAfterCreate = await readJsonResponse(`${base}/api/projects`);
  const newProject = projectsAfterCreate.body.projects.find(
    (project) => project.id === createdThread.body.note.projectId,
  );
  assert.ok(newProject);
  assert.equal(newProject.title, "全新主线");
  assert.equal(newProject.activeNoteCount, 1);
  assert.equal(newProject.needsNextStep, false);
  const previousProject = projectsAfterCreate.body.projects.find(
    (project) => project.id === existingProj.id,
  );
  assert.equal(previousProject.activeNoteCount, 0);
  assert.equal(previousProject.needsNextStep, true);

  // Detach back to 散笺.
  const detached = await patchJson(notePath, { projectId: null });
  assert.equal(detached.status, 200);
  assert.equal(detached.body.ok, true);
  assert.equal(detached.body.note.projectId, null);
  assert.equal(detached.body.note.projectTitle, undefined);

  const notesAfterDetach = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notesAfterDetach.body.notes[0].projectId, null);
  assert.equal(notesAfterDetach.body.notes[0].projectTitle, undefined);

  const projectsAfterDetach = await readJsonResponse(`${base}/api/projects`);
  const detachedProject = projectsAfterDetach.body.projects.find(
    (project) => project.id === createdThread.body.note.projectId,
  );
  assert.equal(detachedProject.activeNoteCount, 0);
  assert.equal(detachedProject.needsNextStep, true);
});

test("store: sliceNote tears a coarse note into a project divider and micro-steps", async (t) => {
  const { store } = await makeStore(t);

  await store.addNote({ title: "小红书外发方案设计", slot: 2 });

  const sliced = await store.sliceNote(2, {
    steps: ["定选题", "写大纲", "出初稿"],
  });
  assert.equal(sliced.ok, true);
  assert.equal(sliced.status, 200);
  assert.equal(sliced.code, "NOTE_SLICED");
  assert.equal(sliced.project.title, "小红书外发方案设计");
  assert.equal(sliced.project.color, "sage");
  assert.equal(sliced.project.activeNoteCount, 1);
  assert.equal(sliced.project.drawerCount, 2);
  assert.equal(sliced.activeNote.slot, 2);
  assert.equal(sliced.activeNote.title, "定选题");
  assert.equal(sliced.activeNote.color, sliced.project.color);
  assert.equal(sliced.activeNote.projectId, sliced.project.id);
  assert.equal(sliced.activeNote.projectTitle, "小红书外发方案设计");
  assert.equal(sliced.activeNote.projectColor, sliced.project.color);
  assert.equal(sliced.queuedItems.length, 2);
  assert.deepEqual(
    sliced.queuedItems.map((item) => item.title),
    ["写大纲", "出初稿"],
  );
  assert.equal(sliced.queuedItems[0].projectId, sliced.project.id);
  assert.equal(sliced.queuedItems[0].color, sliced.project.color);
  assert.equal(sliced.queuedItems[0].projectTitle, "小红书外发方案设计");
  assert.equal(sliced.drawerCount, 2);
  assert.ok(sliced.agentMessage.length > 0);
  assert.ok(sliced.spokenText.length > 0);

  const notes = await store.listNotes();
  assert.equal(notes.count, 1);
  assert.equal(notes.notes[0].slot, 2);
  assert.equal(notes.notes[0].title, "定选题");
  assert.equal(notes.notes[0].projectId, sliced.project.id);
  assert.equal(notes.notes[0].projectTitle, "小红书外发方案设计");

  const drawer = await store.listDrawer();
  assert.equal(drawer.count, 2);
  assert.deepEqual(
    drawer.items.map((item) => item.title),
    ["写大纲", "出初稿"],
  );

  const projects = await store.listProjects();
  const project = projects.projects.find(
    (entry) => entry.id === sliced.project.id,
  );
  assert.equal(project.activeNoteCount, 1);
  assert.deepEqual(project.activeSlots, [2]);
  assert.equal(project.drawerCount, 2);
  assert.equal(project.needsNextStep, false);

  const badSteps = await store.sliceNote(2, { steps: [] });
  assert.equal(badSteps.ok, false);
  assert.equal(badSteps.status, 400);
  assert.equal(badSteps.code, "INVALID_INPUT");

  const tooMany = await store.sliceNote(2, {
    steps: Array.from({ length: 13 }, (_, index) => `步骤 ${index + 1}`),
  });
  assert.equal(tooMany.code, "INVALID_INPUT");

  const missing = await store.sliceNote(1, { steps: ["x"] });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, "NOTE_NOT_FOUND");

  // Object steps are supported and an existing project is reused/updated.
  const restyled = await store.sliceNote(2, {
    steps: [
      { title: "改标题", detail: "更具体一点" },
      { title: "配图" },
    ],
    color: "apricot",
  });
  assert.equal(restyled.ok, true);
  assert.equal(restyled.activeNote.title, "改标题");
  assert.equal(restyled.activeNote.detail, "更具体一点");
  assert.equal(restyled.project.id, sliced.project.id);
  assert.equal(restyled.project.color, "apricot");
  assert.equal(restyled.activeNote.color, "apricot");
  assert.equal(restyled.queuedItems[0].title, "配图");
  assert.equal(restyled.queuedItems[0].color, "apricot");
});

test("store: same-thread auto-pull jumps the queue and empty-divider pulse fires", async (t) => {
  const { store } = await makeStore(t);
  const project = await store.addProject({ title: "奥德赛计划" });
  const projectId = project.project.id;

  await store.addNote({
    title: "奥德赛第1步",
    projectId,
    slot: 1,
  });
  await store.addToDrawer({ title: "散笺任务" });
  await store.addToDrawer({ title: "奥德赛第2步", projectId });

  const first = await store.completeNote("1");
  assert.equal(first.ok, true);
  assert.equal(first.code, "NOTE_COMPLETED");
  assert.notEqual(first.autoPulledNote, null);
  assert.equal(first.autoPulledNote.title, "奥德赛第2步");
  assert.equal(first.autoPulledNote.slot, 1);
  assert.equal(first.autoPulledNote.projectId, projectId);
  assert.equal(first.autoPulledNote.projectTitle, "奥德赛计划");
  assert.equal(first.exhaustedProject, null);

  const drawerAfterFirst = await store.listDrawer();
  assert.deepEqual(
    drawerAfterFirst.items.map((item) => item.title),
    ["散笺任务"],
  );

  const pulseEvents = [];
  store.on("projects_updated", (payload) => pulseEvents.push(payload));

  const second = await store.completeNote("1");
  assert.equal(second.ok, true);
  assert.equal(second.code, "NOTE_COMPLETED");
  assert.equal(second.autoPulledNote.title, "散笺任务");
  assert.equal(second.autoPulledNote.slot, 1);
  assert.equal(second.autoPulledNote.projectId, null);
  assert.notEqual(second.exhaustedProject, null);
  assert.equal(second.exhaustedProject.id, projectId);
  assert.equal(second.exhaustedProject.title, "奥德赛计划");
  assert.equal(second.exhaustedProject.color, project.project.color);
  assert.match(second.agentMessage, /奥德赛计划/);
  assert.ok(pulseEvents.length > 0);

  const listed = await store.listProjects();
  const enriched = listed.projects.find((entry) => entry.id === projectId);
  assert.equal(enriched.activeNoteCount, 0);
  assert.equal(enriched.drawerCount, 0);
  assert.deepEqual(enriched.activeSlots, []);
  assert.equal(enriched.needsNextStep, true);
  assert.ok(listed.needsNextStepCount >= 1);

  // Completing the last step without auto-pull still emits the empty-divider pulse.
  await store.addNote({ title: "奥德赛第3步", projectId });
  const third = await store.completeNote("2", { autoPull: false });
  assert.equal(third.autoPulledNote, null);
  assert.equal(third.exhaustedProject.id, projectId);
});

test("http: project routes, note slice route, SSE init.projects and projects_updated", async (t) => {
  const { base } = await startTestApi(t);
  const client = await openSse(`${base}/api/events`);

  try {
    const init = await waitForEvent(client, "init");
    const initial = JSON.parse(init.data);
    assert.equal(initial.projects.ok, true);
    assert.equal(initial.projects.activeCount, 0);
    assert.deepEqual(initial.projects.projects, []);

    const created = await postJson(`${base}/api/projects`, {
      title: "HTTP 主线",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.code, "PROJECT_ADDED");
    const projectId = created.body.project.id;
    assert.equal(created.body.project.color, "sage");

    const duplicate = await postJson(`${base}/api/projects`, {
      title: "HTTP 主线",
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.code, "PROJECT_EXISTS");
    assert.equal(duplicate.body.project.id, projectId);

    const list = await readJsonResponse(`${base}/api/projects`);
    assert.equal(list.status, 200);
    assert.equal(list.body.projects.length, 1);
    assert.equal(list.body.activeCount, 1);

    const sliced = await postJson(`${base}/api/projects/slice`, {
      projectTitle: "HTTP 主线",
      steps: ["微步一", "微步二"],
      slot: 2,
    });
    assert.equal(sliced.status, 201);
    assert.equal(sliced.body.code, "PROJECT_SLICED");
    assert.equal(sliced.body.hungNote.slot, 2);
    assert.equal(sliced.body.hungNote.projectId, projectId);
    assert.equal(sliced.body.hungNote.projectTitle, "HTTP 主线");
    assert.equal(sliced.body.drawerCount, 1);
    assert.equal(sliced.body.count, 1);

    const patched = await patchJson(`${base}/api/projects/${projectId}`, {
      color: "apricot",
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.code, "PROJECT_UPDATED");
    assert.equal(patched.body.project.color, "apricot");

    const notesAfterPatch = await readJsonResponse(`${base}/api/notes`);
    assert.equal(notesAfterPatch.body.notes[0].color, "apricot");

    const coarse = await postJson(`${base}/api/notes`, {
      title: "粗便签",
      slot: 1,
    });
    assert.equal(coarse.status, 201);

    const noteSliced = await postJson(`${base}/api/notes/1/slice`, {
      projectTitle: "粗便签主线",
      steps: ["细步一", "细步二", "细步三"],
    });
    assert.equal(noteSliced.status, 200);
    assert.equal(noteSliced.body.code, "NOTE_SLICED");
    assert.equal(noteSliced.body.activeNote.slot, 1);
    assert.equal(noteSliced.body.activeNote.title, "细步一");
    assert.equal(noteSliced.body.queuedItems.length, 2);

    const badSlice = await postJson(`${base}/api/notes/1/slice`, {
      steps: [],
    });
    assert.equal(badSlice.status, 400);
    assert.equal(badSlice.body.code, "INVALID_INPUT");

    const missingSlice = await postJson(`${base}/api/notes/3/slice`, {
      steps: ["x"],
    });
    assert.equal(missingSlice.status, 404);
    assert.equal(missingSlice.body.code, "NOTE_NOT_FOUND");

    const archived = await postJson(
      `${base}/api/projects/${projectId}/archive`,
      {},
    );
    assert.equal(archived.status, 200);
    assert.equal(archived.body.code, "PROJECT_ARCHIVED");
    assert.equal(archived.body.project.status, "archived");

    const activeOnly = await readJsonResponse(`${base}/api/projects`);
    assert.equal(
      activeOnly.body.projects.some((project) => project.id === projectId),
      false,
    );

    const withArchived = await readJsonResponse(
      `${base}/api/projects?includeArchived=1`,
    );
    assert.equal(withArchived.body.projects.length, 2);
    assert.equal(
      withArchived.body.projects.some(
        (project) => project.id === projectId && project.status === "archived",
      ),
      true,
    );

    const removed = await readJsonResponse(
      `${base}/api/projects/${projectId}`,
      { method: "DELETE" },
    );
    assert.equal(removed.status, 200);
    assert.equal(removed.body.code, "PROJECT_REMOVED");

    const missingProject = await patchJson(
      `${base}/api/projects/proj_nope`,
      { title: "x" },
    );
    assert.equal(missingProject.status, 404);
    assert.equal(missingProject.body.code, "PROJECT_NOT_FOUND");

    await waitForEvent(client, "projects_updated");

    const schema = await readJsonResponse(`${base}/api/schema`);
    for (const expectedPath of [
      "/api/projects",
      "/api/projects/slice",
      "/api/projects/:id",
      "/api/projects/:id/archive",
      "/api/notes/:idOrSlot/slice",
    ]) {
      assert.ok(
        schema.body.endpoints.some(
          (endpoint) => endpoint.path === expectedPath,
        ),
        `missing schema endpoint ${expectedPath}`,
      );
    }
    assert.ok(schema.body.sseEvents.includes("projects_updated"));
    assert.ok(schema.body.models.project);
    assert.equal(schema.body.models.project.needsNextStep.includes("空匣续弦"), true);
  } finally {
    await client.close();
  }
});

test("cli: project commands, --project inheritance and slice work offline", async (t) => {
  const dir = await makeTempDir("focus-line-cli-project-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  const addedProject = await spawnCli([
    ...baseArgs,
    "project",
    "add",
    "CLI 主线",
    "--color",
    "apricot",
  ]);
  assert.equal(addedProject.code, 0, addedProject.stderr);
  const addedProjectBody = parseJsonOutput(addedProject, "project add");
  assert.equal(addedProjectBody.code, "PROJECT_ADDED");
  assert.equal(addedProjectBody.project.title, "CLI 主线");
  assert.equal(addedProjectBody.project.color, "apricot");
  const projectId = addedProjectBody.project.id;

  const projectList = await spawnCli([...baseArgs, "project", "list"]);
  assert.equal(projectList.code, 0, projectList.stderr);
  const projectListBody = parseJsonOutput(projectList, "project list");
  assert.equal(projectListBody.activeCount, 1);
  assert.equal(projectListBody.projects[0].id, projectId);

  const projectSlice = await spawnCli([
    ...baseArgs,
    "project",
    "slice",
    "CLI 主线",
    "步一",
    "步二",
    "--no-hang",
  ]);
  assert.equal(projectSlice.code, 0, projectSlice.stderr);
  const projectSliceBody = parseJsonOutput(projectSlice, "project slice");
  assert.equal(projectSliceBody.code, "PROJECT_SLICED");
  assert.equal(projectSliceBody.project.id, projectId);
  assert.equal(projectSliceBody.hungNote, null);
  assert.equal(projectSliceBody.queuedItems.length, 2);
  assert.equal(projectSliceBody.clotheslineFull, false);
  assert.equal(projectSliceBody.drawerCount, 2);

  const addWithProject = await spawnCli([
    ...baseArgs,
    "add",
    "属于主线的任务",
    "--project",
    projectId,
  ]);
  assert.equal(addWithProject.code, 0, addWithProject.stderr);
  const addWithProjectBody = parseJsonOutput(addWithProject, "add --project");
  assert.equal(addWithProjectBody.note.projectId, projectId);
  assert.equal(addWithProjectBody.note.color, "apricot");
  assert.equal(addWithProjectBody.note.projectTitle, "CLI 主线");

  const drawerWithProject = await spawnCli([
    ...baseArgs,
    "drawer",
    "add",
    "纸匣任务",
    "--project",
    projectId,
  ]);
  assert.equal(drawerWithProject.code, 0, drawerWithProject.stderr);
  const drawerWithProjectBody = parseJsonOutput(
    drawerWithProject,
    "drawer add --project",
  );
  assert.equal(drawerWithProjectBody.item.projectId, projectId);
  assert.equal(drawerWithProjectBody.item.color, "apricot");

  const coarse = await spawnCli([...baseArgs, "add", "CLI 粗便签"]);
  assert.equal(coarse.code, 0, coarse.stderr);
  const coarseBody = parseJsonOutput(coarse, "add coarse");
  const coarseSlot = coarseBody.note.slot;

  const noteSlice = await spawnCli([
    ...baseArgs,
    "slice",
    String(coarseSlot),
    "细步一",
    "细步二",
  ]);
  assert.equal(noteSlice.code, 0, noteSlice.stderr);
  const noteSliceBody = parseJsonOutput(noteSlice, "slice");
  assert.equal(noteSliceBody.code, "NOTE_SLICED");
  assert.equal(noteSliceBody.activeNote.slot, coarseSlot);
  assert.equal(noteSliceBody.activeNote.title, "细步一");
  assert.equal(noteSliceBody.queuedItems.length, 1);

  const archived = await spawnCli([
    ...baseArgs,
    "project",
    "archive",
    projectId,
  ]);
  assert.equal(archived.code, 0, archived.stderr);
  assert.equal(
    parseJsonOutput(archived, "project archive").code,
    "PROJECT_ARCHIVED",
  );

  const removed = await spawnCli([
    ...baseArgs,
    "project",
    "remove",
    projectId,
  ]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(
    parseJsonOutput(removed, "project remove").code,
    "PROJECT_REMOVED",
  );
});

test("mcp: project tools and projectId provenance on notes and drawer items", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-project-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-project-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const tools = (await mcp.request("tools/list")).result.tools;
  assert.equal(tools.length, 22);

  const addTool = tools.find((tool) => tool.name === "focus_add_note");
  assert.ok(addTool.inputSchema.properties.projectId);
  const drawerAddTool = tools.find(
    (tool) => tool.name === "focus_drawer_add",
  );
  assert.ok(drawerAddTool.inputSchema.properties.projectId);

  const projectSliceTool = tools.find(
    (tool) => tool.name === "focus_project_slice",
  );
  assert.deepEqual(projectSliceTool.inputSchema.required, [
    "projectTitle",
    "steps",
  ]);
  assert.equal(projectSliceTool.inputSchema.properties.hangFirst.default, true);

  const noteSliceTool = tools.find(
    (tool) => tool.name === "focus_note_slice",
  );
  assert.deepEqual(noteSliceTool.inputSchema.required, ["target", "steps"]);

  const sliced = await mcp.request("tools/call", {
    name: "focus_project_slice",
    arguments: {
      projectTitle: "MCP 主线",
      steps: ["步一", "步二", "步三"],
    },
  });
  assert.equal(sliced.result.isError, false);
  const slicedBody = JSON.parse(sliced.result.content[0].text);
  assert.equal(slicedBody.code, "PROJECT_SLICED");
  assert.equal(slicedBody.hungNote.slot, 1);
  assert.equal(slicedBody.queuedItems.length, 2);
  assert.equal(slicedBody.drawerCount, 2);
  const projectId = slicedBody.project.id;
  assert.equal(slicedBody.hungNote.projectId, projectId);

  const projectList = await mcp.request("tools/call", {
    name: "focus_project_list",
    arguments: {},
  });
  const projectListBody = JSON.parse(projectList.result.content[0].text);
  assert.equal(projectListBody.activeCount, 1);
  const listedProject = projectListBody.projects.find(
    (project) => project.id === projectId,
  );
  assert.equal(listedProject.activeNoteCount, 1);
  assert.equal(listedProject.drawerCount, 2);
  assert.equal(listedProject.needsNextStep, false);

  const noteWithProject = await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: {
      title: "带主线便签",
      projectId,
      slot: 2,
    },
  });
  const noteWithProjectBody = JSON.parse(
    noteWithProject.result.content[0].text,
  );
  assert.equal(noteWithProjectBody.code, "NOTE_ADDED");
  assert.equal(noteWithProjectBody.note.projectId, projectId);
  assert.equal(noteWithProjectBody.note.projectTitle, "MCP 主线");
  assert.equal(
    noteWithProjectBody.note.color,
    slicedBody.project.color,
  );

  const drawerWithProject = await mcp.request("tools/call", {
    name: "focus_drawer_add",
    arguments: { title: "带主线纸匣", projectId },
  });
  const drawerWithProjectBody = JSON.parse(
    drawerWithProject.result.content[0].text,
  );
  assert.equal(drawerWithProjectBody.code, "DRAWER_ADDED");
  assert.equal(drawerWithProjectBody.item.projectId, projectId);
  assert.equal(drawerWithProjectBody.item.projectTitle, "MCP 主线");

  const noteSliced = await mcp.request("tools/call", {
    name: "focus_note_slice",
    arguments: {
      target: 2,
      steps: ["拆一", "拆二"],
      projectTitle: "MCP 主线",
    },
  });
  const noteSlicedBody = JSON.parse(noteSliced.result.content[0].text);
  assert.equal(noteSlicedBody.code, "NOTE_SLICED");
  assert.equal(noteSlicedBody.project.id, projectId);
  assert.equal(noteSlicedBody.activeNote.slot, 2);
  assert.equal(noteSlicedBody.activeNote.title, "拆一");
  assert.equal(noteSlicedBody.queuedItems.length, 1);

  const archived = await mcp.request("tools/call", {
    name: "focus_project_archive",
    arguments: { id: projectId },
  });
  const archivedBody = JSON.parse(archived.result.content[0].text);
  assert.equal(archivedBody.code, "PROJECT_ARCHIVED");
  assert.equal(archivedBody.project.status, "archived");

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

test("store: 4 project bays are a hard Portfolio WIP limit, while reuse always succeeds", async (t) => {
  const { store } = await makeStore(t);
  const events = [];
  store.on("project_limit_rejected", (payload) => events.push(payload));

  const projects = [];
  for (let index = 1; index <= 4; index += 1) {
    const added = await store.addProject({ title: `主线 ${index}` });
    assert.equal(added.ok, true, added.error);
    assert.equal(added.status, 201);
    assert.equal(added.code, "PROJECT_ADDED");
    projects.push(added.project);
  }

  const full = await store.listProjects();
  assert.equal(full.activeCount, 4);
  assert.equal(full.maxProjectBays, 4);
  assert.equal(full.remainingBays, 0);
  assert.equal(full.isBaysFull, true);
  assert.equal(full.canAddProject, false);

  const fifth = await store.addProject({
    title: "主线 5",
    source: "antigravity",
  });
  assert.equal(fifth.ok, false);
  assert.equal(fifth.status, 409);
  assert.equal(fifth.code, "PROJECT_BAYS_FULL");
  assert.equal(fifth.reason, "MAX_ACTIVE_PROJECTS_REACHED");
  assert.equal(fifth.canAddProject, false);
  assert.equal(fifth.activeCount, 4);
  assert.equal(fifth.maxProjectBays, 4);
  assert.equal(fifth.remainingBays, 0);
  assert.equal(fifth.isBaysFull, true);
  assert.equal(fifth.attemptedProjectTitle, "主线 5");
  assert.equal(fifth.activeProjects.length, 4);
  assert.equal(fifth.shouldRemindUser, true);
  assert.equal(fifth.reminder.tone, "warm-firm-focus-coach");
  assert.match(fifth.reminder.headline, /4 个格位/);
  assert.match(fifth.reminder.agentMessage, /主线 5/);
  assert.match(fifth.reminder.agentMessage, /主线 1/);
  assert.match(fifth.reminder.agentMessage, /结项归档/);
  assert.match(fifth.reminder.spokenText, /结项归档/);
  assert.equal(
    fifth.reminder.uiToast,
    "4 个主线木格已满 · 先推进或结项一条主线，别再开第 5 个战场",
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].code, "PROJECT_BAYS_FULL");
  assert.equal(events[0].source, "antigravity");
  assert.equal(events[0].activeCount, 4);
  assert.ok(events[0].timestamp);

  const stillFour = await store.listProjects();
  assert.equal(stillFour.activeCount, 4);
  assert.equal(stillFour.projects.length, 4);

  const reused = await store.addProject({ title: "  主线 1  " });
  assert.equal(reused.ok, true);
  assert.equal(reused.status, 200);
  assert.equal(reused.code, "PROJECT_EXISTS");
  assert.equal(reused.project.id, projects[0].id);

  const archived = await store.archiveProject(projects[1].id);
  assert.equal(archived.projects.activeCount, 3);
  assert.equal(archived.projects.remainingBays, 1);
  assert.equal(archived.projects.canAddProject, true);

  const refilled = await store.addProject({ title: "主线 5" });
  assert.equal(refilled.ok, true);
  assert.equal(refilled.status, 201);
  assert.equal(refilled.projects.activeCount, 4);

  const blockedUnarchive = await store.updateProject(projects[1].id, {
    status: "active",
  });
  assert.equal(blockedUnarchive.ok, false);
  assert.equal(blockedUnarchive.status, 409);
  assert.equal(blockedUnarchive.code, "PROJECT_BAYS_FULL");
  assert.equal(blockedUnarchive.attemptedProjectTitle, "主线 2");

  const withArchived = await store.listProjects({ includeArchived: true });
  assert.equal(
    withArchived.projects.find((project) => project.id === projects[1].id)
      .status,
    "archived",
  );
  assert.equal(withArchived.activeCount, 4);

  const freedByArchive = await store.archiveProject(projects[2].id);
  assert.equal(freedByArchive.projects.activeCount, 3);
  const reactivated = await store.updateProject(projects[1].id, {
    status: "active",
  });
  assert.equal(reactivated.ok, true);
  assert.equal(reactivated.project.status, "active");
  assert.equal(reactivated.projects.activeCount, 4);

  const removed = await store.removeProject(projects[3].id);
  assert.equal(removed.projects.activeCount, 3);
  assert.equal(removed.projects.remainingBays, 1);
  const afterRemove = await store.addProject({ title: "主线 6" });
  assert.equal(afterRemove.ok, true);
  assert.equal(afterRemove.projects.activeCount, 4);
});

test("store: bay limit blocks sliceProject, sliceNote and updateNote without mutating state", async (t) => {
  const { store } = await makeStore(t);

  const projects = [];
  for (let index = 1; index <= 4; index += 1) {
    const added = await store.addProject({ title: `格子主线 ${index}` });
    assert.equal(added.ok, true, added.error);
    projects.push(added.project);
  }

  const rejectedSlice = await store.sliceProject({
    projectTitle: "第 5 条主线",
    steps: ["第一步"],
  });
  assert.equal(rejectedSlice.ok, false);
  assert.equal(rejectedSlice.status, 409);
  assert.equal(rejectedSlice.code, "PROJECT_BAYS_FULL");
  assert.equal(rejectedSlice.attemptedProjectTitle, "第 5 条主线");
  assert.match(rejectedSlice.reminder.agentMessage, /第 5 条主线/);
  assert.ok(rejectedSlice.reminder.spokenText.length > 0);

  const listedProjects = await store.listProjects();
  assert.equal(listedProjects.activeCount, 4);
  assert.equal((await store.listDrawer()).count, 0);
  assert.equal((await store.listNotes()).count, 0);

  // Reusing an active project by title still succeeds at 4/4.
  const reusedProject = await store.sliceProject({
    projectTitle: "格子主线 1",
    steps: ["推进一", "推进二"],
  });
  assert.equal(reusedProject.ok, true);
  assert.equal(reusedProject.code, "PROJECT_SLICED");
  assert.equal(reusedProject.project.id, projects[0].id);
  assert.equal(reusedProject.hungNote.projectId, projects[0].id);
  assert.equal(reusedProject.queuedItems.length, 1);

  const looseNote = await store.addNote({ title: "待拆散笺", slot: 2 });
  assert.equal(looseNote.ok, true);

  const rejectedNoteSlice = await store.sliceNote(2, {
    steps: ["新主线第一步"],
  });
  assert.equal(rejectedNoteSlice.ok, false);
  assert.equal(rejectedNoteSlice.status, 409);
  assert.equal(rejectedNoteSlice.code, "PROJECT_BAYS_FULL");
  assert.equal(rejectedNoteSlice.attemptedProjectTitle, "待拆散笺");
  assert.match(rejectedNoteSlice.reminder.agentMessage, /结项归档/);

  const notesAfterReject = await store.listNotes();
  const untouched = notesAfterReject.notes.find((note) => note.slot === 2);
  assert.equal(untouched.title, "待拆散笺");
  assert.equal(untouched.projectId, null);

  // Reusing one of the 4 active projects through sliceNote still succeeds.
  const reusedNoteSlice = await store.sliceNote(2, {
    projectTitle: "格子主线 2",
    steps: ["复用细步"],
  });
  assert.equal(reusedNoteSlice.ok, true);
  assert.equal(reusedNoteSlice.project.id, projects[1].id);
  assert.equal(reusedNoteSlice.activeNote.projectId, projects[1].id);
  assert.equal(reusedNoteSlice.activeNote.title, "复用细步");

  // Reusing targetNote.projectId while it is already active also succeeds.
  const reusedByExistingProjectId = await store.sliceNote(2, {
    steps: ["继续复用"],
  });
  assert.equal(reusedByExistingProjectId.ok, true);
  assert.equal(reusedByExistingProjectId.project.id, projects[1].id);
  assert.equal(reusedByExistingProjectId.activeNote.title, "继续复用");
  assert.equal(
    reusedByExistingProjectId.activeNote.projectId,
    projects[1].id,
  );

  // Reusing an active project by projectId through sliceProject succeeds too.
  const reusedProjectById = await store.sliceProject({
    projectId: projects[0].id,
    steps: ["推进三"],
    hangFirst: false,
  });
  assert.equal(reusedProjectById.ok, true);
  assert.equal(reusedProjectById.project.id, projects[0].id);

  const anotherLoose = await store.addNote({
    title: "另一张散笺",
    slot: 3,
  });
  assert.equal(anotherLoose.ok, true);

  const rejectedUpdate = await store.updateNote(3, {
    projectTitle: "第 6 条主线",
  });
  assert.equal(rejectedUpdate.ok, false);
  assert.equal(rejectedUpdate.status, 409);
  assert.equal(rejectedUpdate.code, "PROJECT_BAYS_FULL");
  assert.equal(rejectedUpdate.attemptedProjectTitle, "第 6 条主线");

  const notesAfterUpdateReject = await store.listNotes();
  const looseAfter = notesAfterUpdateReject.notes.find(
    (note) => note.slot === 3,
  );
  assert.equal(looseAfter.title, "另一张散笺");
  assert.equal(looseAfter.projectId, null);

  const reusedUpdate = await store.updateNote(3, {
    projectTitle: "格子主线 3",
  });
  assert.equal(reusedUpdate.ok, true);
  assert.equal(reusedUpdate.note.projectId, projects[2].id);

  // Reusing an archived project by id would need reactivation, so it is
  // rejected at 4/4 and leaves the archived project untouched.
  const archived = await store.archiveProject(projects[3].id);
  assert.equal(archived.projects.activeCount, 3);
  const refill = await store.addProject({ title: "补位主线" });
  assert.equal(refill.ok, true);
  assert.equal(refill.projects.activeCount, 4);

  const drawerBefore = (await store.listDrawer()).count;
  const archivedSlice = await store.sliceProject({
    projectId: projects[3].id,
    steps: ["重新激活"],
  });
  assert.equal(archivedSlice.ok, false);
  assert.equal(archivedSlice.status, 409);
  assert.equal(archivedSlice.code, "PROJECT_BAYS_FULL");
  assert.equal(archivedSlice.attemptedProjectTitle, "格子主线 4");
  assert.equal((await store.listDrawer()).count, drawerBefore);

  const withArchived = await store.listProjects({ includeArchived: true });
  assert.equal(
    withArchived.projects.find((project) => project.id === projects[3].id)
      .status,
    "archived",
  );
});

test("http: fifth project returns 409 PROJECT_BAYS_FULL and SSE project_limit_rejected", async (t) => {
  const { base } = await startTestApi(t);
  const client = await openSse(`${base}/api/events`);

  try {
    await waitForEvent(client, "init");

    for (let index = 1; index <= 4; index += 1) {
      const created = await postJson(`${base}/api/projects`, {
        title: `HTTP 木格 ${index}`,
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.code, "PROJECT_ADDED");
    }

    const listed = await readJsonResponse(`${base}/api/projects`);
    assert.equal(listed.body.activeCount, 4);
    assert.equal(listed.body.maxProjectBays, 4);
    assert.equal(listed.body.remainingBays, 0);
    assert.equal(listed.body.isBaysFull, true);
    assert.equal(listed.body.canAddProject, false);

    const fifth = await postJson(`${base}/api/projects`, {
      title: "HTTP 第 5 条",
    });
    assert.equal(fifth.status, 409);
    assert.equal(fifth.body.code, "PROJECT_BAYS_FULL");
    assert.equal(fifth.body.status, 409);
    assert.equal(fifth.body.activeCount, 4);
    assert.ok(fifth.body.reminder.agentMessage);
    assert.ok(fifth.body.reminder.spokenText);
    assert.equal(
      fifth.body.reminder.uiToast,
      "4 个主线木格已满 · 先推进或结项一条主线，别再开第 5 个战场",
    );

    const rejectedEvent = await waitForEvent(
      client,
      "project_limit_rejected",
    );
    const eventPayload = JSON.parse(rejectedEvent.data);
    assert.equal(eventPayload.code, "PROJECT_BAYS_FULL");
    assert.equal(eventPayload.activeCount, 4);
    assert.equal(eventPayload.source, "manual");
    assert.ok(eventPayload.timestamp);

    const blockedProjectSlice = await postJson(`${base}/api/projects/slice`, {
      projectTitle: "HTTP 第 5 条 slice",
      steps: ["第一步"],
    });
    assert.equal(blockedProjectSlice.status, 409);
    assert.equal(blockedProjectSlice.body.code, "PROJECT_BAYS_FULL");

    const looseNote = await postJson(`${base}/api/notes`, {
      title: "HTTP 散笺",
    });
    assert.equal(looseNote.status, 201);
    const notePath = `${base}/api/notes/${encodeURIComponent(
      looseNote.body.note.id,
    )}`;

    const blockedUpdate = await patchJson(notePath, {
      projectTitle: "HTTP 新主线",
    });
    assert.equal(blockedUpdate.status, 409);
    assert.equal(blockedUpdate.body.code, "PROJECT_BAYS_FULL");

    const blockedNoteSlice = await postJson(`${notePath}/slice`, {
      steps: ["第一步"],
    });
    assert.equal(blockedNoteSlice.status, 409);
    assert.equal(blockedNoteSlice.body.code, "PROJECT_BAYS_FULL");

    const reused = await postJson(`${base}/api/projects`, {
      title: "http 木格 1",
    });
    assert.equal(reused.status, 200);
    assert.equal(reused.body.code, "PROJECT_EXISTS");

    const schema = await readJsonResponse(`${base}/api/schema`);
    assert.equal(schema.body.maxProjectBays, 4);
    assert.equal(schema.body.contracts.PROJECT_BAYS_FULL.httpStatus, 409);
    assert.equal(schema.body.contracts.PROJECT_BAYS_FULL.maxProjectBays, 4);
    assert.equal(schema.body.errors.PROJECT_BAYS_FULL.httpStatus, 409);
    assert.ok(schema.body.sseEvents.includes("project_limit_rejected"));
    const projectsEndpoint = schema.body.endpoints.find(
      (endpoint) => endpoint.path === "/api/projects",
    );
    assert.equal(projectsEndpoint.response.maxProjectBays, 4);
    assert.equal(projectsEndpoint.response.isBaysFull, false);
  } finally {
    await client.close();
  }
});

test("cli: fifth project exits 2 and prints the bay reminder", async (t) => {
  const dir = await makeTempDir("focus-line-cli-project-bays-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  for (let index = 1; index <= 4; index += 1) {
    const created = await spawnCli([
      ...baseArgs,
      "project",
      "add",
      `CLI 木格 ${index}`,
    ]);
    assert.equal(created.code, 0, created.stderr);
    assert.equal(
      parseJsonOutput(created, `project add ${index}`).code,
      "PROJECT_ADDED",
    );
  }

  const fifth = await spawnCli([...baseArgs, "project", "add", "CLI 第 5 条"]);
  assert.equal(fifth.code, 2, fifth.stderr);
  const fifthBody = parseJsonOutput(fifth, "project add fifth");
  assert.equal(fifthBody.status, 409);
  assert.equal(fifthBody.code, "PROJECT_BAYS_FULL");
  assert.equal(fifthBody.activeCount, 4);
  assert.ok(fifthBody.reminder.agentMessage);
  assert.ok(fifthBody.reminder.spokenText);

  const human = await spawnCli([
    "--port",
    "1",
    "--data-dir",
    dir,
    "project",
    "add",
    "CLI 第 6 条",
  ]);
  assert.equal(human.code, 2, human.stderr);
  assert.match(human.stderr, /4 个格位/);
  assert.match(human.stderr, /结项归档/);
  assert.equal(human.stdout.trim(), "");

  const listed = await spawnCli([...baseArgs, "project", "list"]);
  assert.equal(listed.code, 0, listed.stderr);
  const listedBody = parseJsonOutput(listed, "project list after limit");
  assert.equal(listedBody.activeCount, 4);
  assert.equal(listedBody.maxProjectBays, 4);
  assert.equal(listedBody.isBaysFull, true);
});

test("mcp: fifth project returns PROJECT_BAYS_FULL coaching text while reuse succeeds", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-project-bays-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-project-bays-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const tools = (await mcp.request("tools/list")).result.tools;
  const projectListTool = tools.find(
    (tool) => tool.name === "focus_project_list",
  );
  const projectSliceTool = tools.find(
    (tool) => tool.name === "focus_project_slice",
  );
  assert.match(projectListTool.description, /4 条 active/);
  assert.match(projectListTool.description, /maxProjectBays/);
  assert.match(projectSliceTool.description, /PROJECT_BAYS_FULL/);
  assert.match(projectSliceTool.description, /4 条 active/);

  for (let index = 1; index <= 4; index += 1) {
    const created = await mcp.request("tools/call", {
      name: "focus_project_slice",
      arguments: {
        projectTitle: `MCP 木格 ${index}`,
        steps: ["步一"],
        hangFirst: false,
      },
    });
    const createdBody = JSON.parse(created.result.content[0].text);
    assert.equal(createdBody.code, "PROJECT_SLICED");
  }

  const fifth = await mcp.request("tools/call", {
    name: "focus_project_slice",
    arguments: {
      projectTitle: "MCP 第 5 条",
      steps: ["步一"],
      hangFirst: false,
    },
  });
  assert.equal(fifth.result.isError, false);
  const fifthText = fifth.result.content[0].text;
  assert.match(
    fifthText,
    /【Focus-Line 主线木格已满 4\/4】不要再开辟第 5 条并行主线！/,
  );
  assert.match(fifthText, /给智能体的指令：/);
  assert.match(fifthText, /对用户直接说：/);
  assert.match(fifthText, /结项归档/);
  assert.match(fifthText, /MCP 第 5 条/);

  const marker = "结构化结果：";
  const fifthBody = JSON.parse(
    fifthText.slice(fifthText.lastIndexOf(marker) + marker.length).trim(),
  );
  assert.equal(fifthBody.code, "PROJECT_BAYS_FULL");
  assert.equal(fifthBody.status, 409);
  assert.equal(fifthBody.activeCount, 4);
  assert.equal(fifthBody.maxProjectBays, 4);
  assert.ok(fifthBody.reminder.agentMessage);
  assert.ok(fifthBody.reminder.spokenText);

  const reused = await mcp.request("tools/call", {
    name: "focus_project_slice",
    arguments: {
      projectTitle: "mcp 木格 1",
      steps: ["复用步"],
      hangFirst: false,
    },
  });
  const reusedBody = JSON.parse(reused.result.content[0].text);
  assert.equal(reusedBody.code, "PROJECT_SLICED");
  assert.equal(reusedBody.project.title, "MCP 木格 1");

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

// ---------------------------------------------------------------------------
// Sub-branch pockets + hover resonance tokens (牌袋 / 悬停共鸣信物)
// ---------------------------------------------------------------------------

test("store: project sub-branch pockets CRUD, auto-create by pocketTitle, remove unassigns items safely, and persists across reloads", async (t) => {
  const { dir, store } = await makeStore(t);

  const project = await store.addProject({ title: "奥德赛计划" });
  const projectId = project.project.id;
  assert.deepEqual(project.project.pockets, []);
  assert.equal(project.project.pocketCount, 0);

  const added = await store.addPocket(projectId, {
    title: "  改简历找公司  ",
  });
  assert.equal(added.ok, true);
  assert.equal(added.status, 201);
  assert.equal(added.code, "POCKET_ADDED");
  assert.match(added.pocket.id, /^pock_[0-9a-f]{8}$/);
  assert.equal(added.pocket.title, "改简历找公司");
  assert.equal(added.project.pocketCount, 1);
  assert.equal(added.project.pockets[0].id, added.pocket.id);
  assert.equal(added.project.pockets[0].needsNextStep, true);

  const duplicate = await store.addPocket(projectId, {
    title: "改简历找公司",
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.code, "POCKET_EXISTS");
  assert.equal(duplicate.pocket.id, added.pocket.id);

  const invalid = await store.addPocket(projectId, { title: "" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, "INVALID_INPUT");

  const missingProject = await store.addPocket("proj_nope", { title: "x" });
  assert.equal(missingProject.status, 404);
  assert.equal(missingProject.code, "PROJECT_NOT_FOUND");

  const note = await store.addNote({
    title: "投递第一份简历",
    projectId,
    pocketTitle: "改简历找公司",
    slot: 1,
  });
  assert.equal(note.ok, true);
  assert.equal(note.note.pocketId, added.pocket.id);
  assert.equal(note.note.pocketTitle, "改简历找公司");

  const drawerItem = await store.addToDrawer({
    title: "刷三道面试题",
    projectId,
    pocketTitle: "室内多智能体",
  });
  assert.equal(drawerItem.ok, true);
  assert.ok(drawerItem.item.pocketId);
  assert.equal(drawerItem.item.pocketTitle, "室内多智能体");
  const drawerPocketId = drawerItem.item.pocketId;

  const listed = await store.listProjects();
  const enriched = listed.projects.find((entry) => entry.id === projectId);
  assert.equal(enriched.pocketCount, 2);
  const drawerPocket = enriched.pockets.find(
    (pocket) => pocket.id === drawerPocketId,
  );
  assert.equal(drawerPocket.drawerCount, 1);
  assert.equal(drawerPocket.activeNoteCount, 0);
  assert.equal(enriched.unassignedDrawerCount, 0);

  const renamed = await store.updatePocket(projectId, drawerPocketId, {
    title: "室内智能体",
  });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.code, "POCKET_UPDATED");
  assert.equal(renamed.pocket.title, "室内智能体");
  assert.equal(renamed.pocket.drawerCount, 1);

  const duplicateRename = await store.updatePocket(projectId, drawerPocketId, {
    title: "改简历找公司",
  });
  assert.equal(duplicateRename.ok, false);
  assert.equal(duplicateRename.code, "INVALID_INPUT");

  const missingPocket = await store.updatePocket(
    projectId,
    "pock_nope",
    { title: "x" },
  );
  assert.equal(missingPocket.status, 404);
  assert.equal(missingPocket.code, "POCKET_NOT_FOUND");

  const removed = await store.removePocket(projectId, drawerPocketId);
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 200);
  assert.equal(removed.code, "POCKET_REMOVED");
  assert.equal(removed.pocket.id, drawerPocketId);
  assert.equal(removed.project.pocketCount, 1);

  const drawerAfterRemove = await store.listDrawer();
  assert.equal(drawerAfterRemove.items[0].pocketId, null);
  assert.equal(drawerAfterRemove.items[0].pocketTitle, undefined);
  assert.equal(
    (await store.listProjects()).projects[0].unassignedDrawerCount,
    1,
  );

  const secondProject = await store.addProject({ title: "第二主线" });
  const secondPocket = await store.addPocket(secondProject.project.id, {
    title: "牌袋 X",
  });
  const secondNote = await store.addNote({
    title: "第二张便签",
    projectId: secondProject.project.id,
    pocketId: secondPocket.pocket.id,
    slot: 2,
  });
  assert.equal(secondNote.note.pocketId, secondPocket.pocket.id);
  const removedProject = await store.removeProject(secondProject.project.id);
  assert.equal(removedProject.code, "PROJECT_REMOVED");
  const notesAfterProjectRemove = await store.listNotes();
  const detached = notesAfterProjectRemove.notes.find(
    (entry) => entry.id === secondNote.note.id,
  );
  assert.equal(detached.projectId, null);
  assert.equal(detached.pocketId, null);

  for (let index = 2; index <= 12; index += 1) {
    const extra = await store.addPocket(projectId, {
      title: `并行牌袋 ${index}`,
    });
    assert.equal(extra.code, "POCKET_ADDED");
  }
  const full = await store.addPocket(projectId, { title: "第 13 个牌袋" });
  assert.equal(full.ok, false);
  assert.equal(full.status, 409);
  assert.equal(full.code, "PROJECT_POCKETS_FULL");

  const reloaded = new FocusStore({ dataDir: dir });
  const reloadedProjects = await reloaded.listProjects();
  const reloadedFirst = reloadedProjects.projects.find(
    (entry) => entry.id === projectId,
  );
  assert.equal(reloadedFirst.pocketCount, 12);
  assert.equal(
    reloadedFirst.pockets.some((pocket) => pocket.title === "改简历找公司"),
    true,
  );
  const reloadedNotes = await reloaded.listNotes();
  assert.equal(reloadedNotes.notes[0].pocketTitle, "改简历找公司");
  const reloadedDrawer = await reloaded.listDrawer();
  assert.equal(reloadedDrawer.items[0].pocketId, null);
});

test("store: resonance tokens pair feeds/awaits, unlock on feeder completion, and smart pocket/unlock auto-pull prioritizes ready & unlocked steps", async (t) => {
  const { store } = await makeStore(t);

  const project = await store.addProject({ title: "奥德赛计划" });
  const projectId = project.project.id;
  const pocket = await store.addPocket(projectId, {
    title: "改简历找公司",
  });
  const pocketId = pocket.pocket.id;

  const feeder = await store.addNote({
    title: "准备 Demo",
    projectId,
    pocketId,
    slot: 1,
    resonance: { token: "#Demo", role: "feeds" },
  });
  assert.equal(feeder.ok, true);
  assert.equal(feeder.note.resonance.token, "Demo");
  assert.equal(feeder.note.resonance.role, "feeds");
  assert.equal(feeder.note.resonanceStatus, "ready");

  const stale = await store.addToDrawer({
    title: "等另一个信物",
    projectId,
    pocketId,
    resonance: { token: "Other", role: "awaits" },
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.item.resonanceStatus, "waiting");

  const awaiting = await store.addToDrawer({
    title: "等 Demo 后投递",
    projectId,
    pocketId,
    resonance: { token: "Demo", role: "awaits" },
  });
  assert.equal(awaiting.ok, true);
  assert.equal(awaiting.item.resonanceStatus, "waiting");
  assert.equal(awaiting.item.resonanceKey, feeder.note.resonanceKey);
  assert.equal(feeder.note.resonanceKey, "global:demo");

  const drawerEvents = [];
  store.on("drawer_updated", (payload) => drawerEvents.push(payload));

  const completed = await store.completeNote(1);
  assert.equal(completed.ok, true);
  assert.equal(completed.code, "NOTE_COMPLETED");
  assert.equal(completed.unlockedItems.length, 1);
  assert.equal(completed.unlockedItems[0].title, "等 Demo 后投递");
  assert.equal(completed.unlockedItems[0].resonanceStatus, "unlocked");
  assert.notEqual(completed.autoPulledNote, null);
  assert.equal(completed.autoPulledNote.title, "等 Demo 后投递");
  assert.equal(completed.autoPulledNote.pocketId, pocketId);
  assert.equal(completed.autoPulledNote.resonance.role, "awaits");
  assert.match(completed.agentMessage, /信物「Demo」/);
  assert.match(completed.spokenText, /等 Demo 后投递/);
  assert.ok(drawerEvents.length > 0);

  const drawerAfter = await store.listDrawer();
  assert.equal(drawerAfter.count, 1);
  assert.equal(drawerAfter.items[0].title, "等另一个信物");
  assert.equal(drawerAfter.items[0].resonanceStatus, "waiting");

  const notesAfter = await store.listNotes();
  assert.equal(notesAfter.notes[0].title, "等 Demo 后投递");
  assert.equal(notesAfter.notes[0].pocketId, pocketId);
  assert.equal(notesAfter.notes[0].resonanceStatus, "unlocked");

  await store.addNote({
    title: "整理指标口径",
    projectId,
    pocketId,
    slot: 2,
    resonance: { token: "指标", role: "feeds" },
  });
  const awaitsMetric = await store.addToDrawer({
    title: "等指标确认后写周报",
    projectId,
    pocketId,
    resonance: { token: "指标", role: "awaits" },
  });
  const eventsBefore = drawerEvents.length;
  const completedNoPull = await store.completeNote(2, { autoPull: false });
  assert.equal(completedNoPull.ok, true);
  assert.equal(completedNoPull.autoPulledNote, null);
  assert.equal(completedNoPull.unlockedItems.length, 1);
  assert.equal(
    completedNoPull.unlockedItems[0].title,
    "等指标确认后写周报",
  );
  assert.ok(drawerEvents.length > eventsBefore);

  const unlockedInDrawer = await store.listDrawer();
  const metricItem = unlockedInDrawer.items.find(
    (item) => item.id === awaitsMetric.item.id,
  );
  assert.equal(metricItem.resonanceStatus, "unlocked");
});

test("http: pocket endpoints, drawer/note pocket & resonance PATCH, and slice into pockets", async (t) => {
  const { base } = await startTestApi(t);

  const created = await postJson(`${base}/api/projects`, {
    title: "HTTP 奥德赛计划",
  });
  assert.equal(created.status, 201);
  const projectId = created.body.project.id;

  const pocket = await postJson(
    `${base}/api/projects/${projectId}/pockets`,
    { title: "改简历找公司" },
  );
  assert.equal(pocket.status, 201);
  assert.equal(pocket.body.code, "POCKET_ADDED");
  assert.match(pocket.body.pocket.id, /^pock_/);
  const pocketId = pocket.body.pocket.id;

  const duplicate = await postJson(
    `${base}/api/projects/${projectId}/pockets`,
    { title: "改简历找公司" },
  );
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.code, "POCKET_EXISTS");

  const badPocket = await postJson(
    `${base}/api/projects/${projectId}/pockets`,
    { title: "" },
  );
  assert.equal(badPocket.status, 400);
  assert.equal(badPocket.body.code, "INVALID_INPUT");

  const missingProject = await postJson(
    `${base}/api/projects/proj_nope/pockets`,
    { title: "x" },
  );
  assert.equal(missingProject.status, 404);
  assert.equal(missingProject.body.code, "PROJECT_NOT_FOUND");

  const renamed = await patchJson(
    `${base}/api/projects/${projectId}/pockets/${pocketId}`,
    { title: "改简历找公司·改" },
  );
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.code, "POCKET_UPDATED");
  assert.equal(renamed.body.pocket.title, "改简历找公司·改");

  const note = await postJson(`${base}/api/notes`, {
    title: "准备 Demo",
    projectId,
    pocketId,
    resonance: { token: "#Demo", role: "feeds" },
  });
  assert.equal(note.status, 201);
  assert.equal(note.body.note.pocketId, pocketId);
  assert.equal(note.body.note.pocketTitle, "改简历找公司·改");
  assert.equal(note.body.note.resonance.token, "Demo");
  const noteId = note.body.note.id;

  const drawer = await postJson(`${base}/api/drawer`, {
    title: "等 Demo 后投递",
    projectId,
    pocketTitle: "改简历找公司·改",
    resonance: { token: "Demo", role: "awaits" },
  });
  assert.equal(drawer.status, 201);
  assert.equal(drawer.body.item.pocketId, pocketId);
  assert.equal(drawer.body.item.pocketTitle, "改简历找公司·改");
  assert.equal(drawer.body.item.resonanceStatus, "waiting");
  const drawerId = drawer.body.item.id;

  const secondPocket = await postJson(
    `${base}/api/projects/${projectId}/pockets`,
    { title: "室内多智能体" },
  );
  assert.equal(secondPocket.body.code, "POCKET_ADDED");

  const patchedDrawer = await patchJson(`${base}/api/drawer/${drawerId}`, {
    pocketId: secondPocket.body.pocket.id,
    resonance: { token: "指标", role: "awaits" },
  });
  assert.equal(patchedDrawer.status, 200);
  assert.equal(patchedDrawer.body.item.pocketId, secondPocket.body.pocket.id);
  assert.equal(patchedDrawer.body.item.pocketTitle, "室内多智能体");
  assert.equal(patchedDrawer.body.item.resonance.token, "指标");

  const patchedNote = await patchJson(`${base}/api/notes/${noteId}`, {
    pocketTitle: "室内多智能体",
    resonance: { token: "指标", role: "feeds" },
  });
  assert.equal(patchedNote.status, 200);
  assert.equal(patchedNote.body.note.pocketId, secondPocket.body.pocket.id);
  assert.equal(patchedNote.body.note.pocketTitle, "室内多智能体");
  assert.equal(patchedNote.body.note.resonance.token, "指标");

  const sliced = await postJson(`${base}/api/notes/${noteId}/slice`, {
    projectTitle: "HTTP 奥德赛计划",
    pocketTitle: "默认袋",
    steps: [
      { title: "甲步", pocketTitle: "甲袋" },
      { title: "乙步", pocketTitle: "乙袋" },
      "丙步",
    ],
  });
  assert.equal(sliced.status, 200);
  assert.equal(sliced.body.code, "NOTE_SLICED");
  assert.equal(sliced.body.activeNote.pocketTitle, "甲袋");
  assert.equal(sliced.body.queuedItems.length, 2);
  assert.equal(sliced.body.queuedItems[0].pocketTitle, "乙袋");
  assert.equal(sliced.body.queuedItems[1].pocketTitle, "默认袋");

  const projects = await readJsonResponse(`${base}/api/projects`);
  const project = projects.body.projects.find(
    (entry) => entry.id === projectId,
  );
  assert.ok(project.pocketCount >= 5);
  assert.ok(project.pockets.some((entry) => entry.title === "甲袋"));
  assert.ok(project.pockets.some((entry) => entry.title === "乙袋"));
  assert.ok(project.pockets.some((entry) => entry.title === "默认袋"));

  const removed = await readJsonResponse(
    `${base}/api/projects/${projectId}/pockets/${secondPocket.body.pocket.id}`,
    { method: "DELETE" },
  );
  assert.equal(removed.status, 200);
  assert.equal(removed.body.code, "POCKET_REMOVED");
  const drawerAfterRemove = await readJsonResponse(`${base}/api/drawer`);
  assert.equal(drawerAfterRemove.body.items[0].pocketId, null);

  const missingPocketDelete = await readJsonResponse(
    `${base}/api/projects/${projectId}/pockets/pock_nope`,
    { method: "DELETE" },
  );
  assert.equal(missingPocketDelete.status, 404);
  assert.equal(missingPocketDelete.body.code, "POCKET_NOT_FOUND");

  const schema = await readJsonResponse(`${base}/api/schema`);
  for (const expectedPath of [
    "/api/projects/:id/pockets",
    "/api/projects/:id/pockets/:pocketId",
  ]) {
    assert.ok(
      schema.body.endpoints.some(
        (endpoint) => endpoint.path === expectedPath,
      ),
      `missing schema endpoint ${expectedPath}`,
    );
  }
  assert.ok(schema.body.models.pocket);
  assert.ok(schema.body.models.resonance);
  assert.equal(schema.body.models.note.pocketId.includes("pock_"), true);
});

test("cli: project pocket commands and --pocket / --feeds / --awaits flags work offline", async (t) => {
  const dir = await makeTempDir("focus-line-cli-pocket-");
  t.after(async () => {
    await removeDir(dir);
  });

  const baseArgs = ["--json", "--port", "1", "--data-dir", dir];

  const project = await spawnCli([
    ...baseArgs,
    "project",
    "add",
    "CLI 奥德赛计划",
  ]);
  assert.equal(project.code, 0, project.stderr);
  const projectId = parseJsonOutput(project, "project add").project.id;

  const pocket = await spawnCli([
    ...baseArgs,
    "project",
    "pocket",
    "add",
    projectId,
    "改简历找公司",
  ]);
  assert.equal(pocket.code, 0, pocket.stderr);
  const pocketBody = parseJsonOutput(pocket, "project pocket add");
  assert.equal(pocketBody.code, "POCKET_ADDED");
  assert.equal(pocketBody.pocket.title, "改简历找公司");
  const pocketId = pocketBody.pocket.id;

  const rename = await spawnCli([
    ...baseArgs,
    "project",
    "pocket",
    "rename",
    projectId,
    pocketId,
    "改简历",
  ]);
  assert.equal(rename.code, 0, rename.stderr);
  const renameBody = parseJsonOutput(rename, "project pocket rename");
  assert.equal(renameBody.code, "POCKET_UPDATED");
  assert.equal(renameBody.pocket.title, "改简历");

  const fed = await spawnCli([
    ...baseArgs,
    "add",
    "投递第一份简历",
    "--project",
    projectId,
    "--pocket",
    pocketId,
    "--feeds",
    "甲",
  ]);
  assert.equal(fed.code, 0, fed.stderr);
  const fedBody = parseJsonOutput(fed, "add --pocket --feeds");
  assert.equal(fedBody.note.pocketId, pocketId);
  assert.equal(fedBody.note.pocketTitle, "改简历");
  assert.deepEqual(fedBody.note.resonance, { token: "甲", role: "feeds" });

  const awaited = await spawnCli([
    ...baseArgs,
    "drawer",
    "add",
    "等甲信物",
    "--project",
    projectId,
    "--pocket",
    "改简历",
    "--awaits",
    "甲",
  ]);
  assert.equal(awaited.code, 0, awaited.stderr);
  const awaitedBody = parseJsonOutput(
    awaited,
    "drawer add --pocket --awaits",
  );
  assert.equal(awaitedBody.item.pocketTitle, "改简历");
  assert.deepEqual(awaitedBody.item.resonance, { token: "甲", role: "awaits" });

  const humanList = await spawnCli([
    "--port",
    "1",
    "--data-dir",
    dir,
    "project",
    "list",
  ]);
  assert.equal(humanList.code, 0, humanList.stderr);
  assert.match(humanList.stdout, /牌袋/);
  assert.match(humanList.stdout, /改简历/);

  const conflict = await spawnCli([
    ...baseArgs,
    "add",
    "冲突信物",
    "--feeds",
    "乙",
    "--awaits",
    "乙",
  ]);
  assert.equal(conflict.code, 1);
  assert.equal(
    parseJsonOutput(conflict, "feeds+awaits conflict").code,
    "INVALID_ARGUMENTS",
  );

  const projectSliced = await spawnCli([
    ...baseArgs,
    "project",
    "slice",
    "CLI 奥德赛计划",
    "步一",
    "步二",
    "--pocket",
    "并行袋",
    "--no-hang",
  ]);
  assert.equal(projectSliced.code, 0, projectSliced.stderr);
  const projectSlicedBody = parseJsonOutput(
    projectSliced,
    "project slice --pocket",
  );
  assert.equal(projectSlicedBody.code, "PROJECT_SLICED");
  assert.equal(projectSlicedBody.hungNote, null);
  assert.equal(projectSlicedBody.queuedItems.length, 2);
  assert.equal(projectSlicedBody.queuedItems[0].pocketTitle, "并行袋");
  assert.equal(projectSlicedBody.queuedItems[1].pocketTitle, "并行袋");

  const noteSliced = await spawnCli([
    ...baseArgs,
    "slice",
    "1",
    "拆一",
    "拆二",
    "--project",
    "CLI 奥德赛计划",
    "--pocket",
    "拆分袋",
  ]);
  assert.equal(noteSliced.code, 0, noteSliced.stderr);
  const noteSlicedBody = parseJsonOutput(noteSliced, "slice --pocket");
  assert.equal(noteSlicedBody.code, "NOTE_SLICED");
  assert.equal(noteSlicedBody.activeNote.pocketTitle, "拆分袋");
  assert.equal(noteSlicedBody.queuedItems[0].pocketTitle, "拆分袋");

  const removed = await spawnCli([
    ...baseArgs,
    "project",
    "pocket",
    "remove",
    projectId,
    pocketId,
  ]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(
    parseJsonOutput(removed, "project pocket remove").code,
    "POCKET_REMOVED",
  );

  const drawer = await spawnCli([...baseArgs, "drawer", "list"]);
  assert.equal(drawer.code, 0, drawer.stderr);
  const drawerBody = parseJsonOutput(
    drawer,
    "drawer list after pocket remove",
  );
  assert.equal(drawerBody.items[0].pocketId, null);
});

test("mcp: focus_project_pocket and resonance/pocketTitle on drawer & slice tools", async (t) => {
  const dir = await makeTempDir("focus-line-mcp-pocket-");
  const mcp = spawnMcp({ dataDir: dir, port: 1 });

  t.after(async () => {
    await mcp.close();
    await removeDir(dir);
  });

  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-mcp-pocket-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const tools = (await mcp.request("tools/list")).result.tools;
  assert.equal(tools.length, 22);
  const pocketTool = tools.find(
    (tool) => tool.name === "focus_project_pocket",
  );
  assert.ok(pocketTool);
  assert.deepEqual(
    pocketTool.inputSchema.properties.action.enum,
    ["add", "rename", "remove"],
  );
  assert.deepEqual(pocketTool.inputSchema.required, ["action", "projectId"]);

  const addTool = tools.find((tool) => tool.name === "focus_add_note");
  assert.ok(addTool.inputSchema.properties.pocketId);
  assert.ok(addTool.inputSchema.properties.pocketTitle);
  assert.ok(addTool.inputSchema.properties.resonance);
  const drawerAddTool = tools.find(
    (tool) => tool.name === "focus_drawer_add",
  );
  assert.ok(drawerAddTool.inputSchema.properties.resonance);

  const sliced = await mcp.request("tools/call", {
    name: "focus_project_slice",
    arguments: {
      projectTitle: "MCP 奥德赛计划",
      steps: ["步一"],
      hangFirst: false,
      pocketTitle: "默认袋",
    },
  });
  const slicedBody = JSON.parse(sliced.result.content[0].text);
  assert.equal(slicedBody.code, "PROJECT_SLICED");
  assert.equal(slicedBody.queuedItems[0].pocketTitle, "默认袋");
  const projectId = slicedBody.project.id;

  const pocket = await mcp.request("tools/call", {
    name: "focus_project_pocket",
    arguments: {
      action: "add",
      projectId,
      title: "改简历找公司",
    },
  });
  const pocketBody = JSON.parse(pocket.result.content[0].text);
  assert.equal(pocketBody.code, "POCKET_ADDED");
  assert.equal(pocketBody.pocket.title, "改简历找公司");
  const pocketId = pocketBody.pocket.id;

  const drawerAdded = await mcp.request("tools/call", {
    name: "focus_drawer_add",
    arguments: {
      title: "等 Demo 后投递",
      projectId,
      pocketTitle: "改简历找公司",
      resonance: { token: "Demo", role: "awaits" },
    },
  });
  const drawerBody = JSON.parse(drawerAdded.result.content[0].text);
  assert.equal(drawerBody.code, "DRAWER_ADDED");
  assert.equal(drawerBody.item.pocketId, pocketId);
  assert.equal(drawerBody.item.resonance.token, "Demo");
  assert.equal(drawerBody.item.resonanceStatus, "waiting");

  const noteAdded = await mcp.request("tools/call", {
    name: "focus_add_note",
    arguments: {
      title: "准备 Demo",
      projectId,
      pocketTitle: "改简历找公司",
      resonance: { token: "Demo", role: "feeds" },
      slot: 1,
    },
  });
  const noteBody = JSON.parse(noteAdded.result.content[0].text);
  assert.equal(noteBody.code, "NOTE_ADDED");
  assert.equal(noteBody.note.pocketId, pocketId);
  assert.equal(noteBody.note.pocketTitle, "改简历找公司");
  assert.equal(noteBody.note.resonance.token, "Demo");

  const renamed = await mcp.request("tools/call", {
    name: "focus_project_pocket",
    arguments: {
      action: "rename",
      projectId,
      pocketId,
      title: "改简历",
    },
  });
  const renamedBody = JSON.parse(renamed.result.content[0].text);
  assert.equal(renamedBody.code, "POCKET_UPDATED");
  assert.equal(renamedBody.pocket.title, "改简历");

  const noteSliced = await mcp.request("tools/call", {
    name: "focus_note_slice",
    arguments: {
      target: 1,
      steps: ["拆一", "拆二"],
      projectTitle: "MCP 奥德赛计划",
      pocketTitle: "拆分袋",
    },
  });
  const noteSlicedBody = JSON.parse(noteSliced.result.content[0].text);
  assert.equal(noteSlicedBody.code, "NOTE_SLICED");
  assert.equal(noteSlicedBody.activeNote.pocketTitle, "拆分袋");
  assert.equal(noteSlicedBody.queuedItems[0].pocketTitle, "拆分袋");

  const removed = await mcp.request("tools/call", {
    name: "focus_project_pocket",
    arguments: {
      action: "remove",
      projectId,
      pocketId,
    },
  });
  const removedBody = JSON.parse(removed.result.content[0].text);
  assert.equal(removedBody.code, "POCKET_REMOVED");

  const drawerList = await mcp.request("tools/call", {
    name: "focus_drawer_list",
    arguments: {},
  });
  const drawerListBody = JSON.parse(drawerList.result.content[0].text);
  const detached = drawerListBody.items.find(
    (item) => item.title === "等 Demo 后投递",
  );
  assert.equal(detached.pocketId, null);

  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

// ---------------------------------------------------------------------------
// Diagnostic State Snapshot (Bug Ticket Export & 1-Step Replay)
// ---------------------------------------------------------------------------

test("snapshot: store export -> full Linear Markdown bug ticket -> restore round-trip", async (t) => {
  const { store } = await makeStore(t);

  const projZero = await store.addProject({
    title: "奥德赛计划",
    color: "sage",
  });
  assert.equal(projZero.ok, true);

  const projWithPockets = await store.sliceProject({
    projectTitle: "FlowSet",
    color: "apricot",
    steps: [
      {
        title: "体验初版20题",
        pocketTitle: "评测支线",
        resonance: { token: "甲", role: "feeds" },
      },
      {
        title: "根据听感调权重",
        pocketTitle: "算法支线",
        resonance: { token: "甲", role: "awaits" },
      },
    ],
  });
  assert.equal(projWithPockets.ok, true);

  await store.addToDrawer({
    title: "验收Moss耳机版",
    color: "cream",
  });
  await store.addDaily({ title: "练习潮州话30分钟" });

  const exported = await store.exportSnapshot({
    note: "点击 0 牌袋主线格的 + 牌袋按钮无响应",
    app: { port: 17373, git: { shortCommit: "0fe5cc9", branch: "main", dirty: false } },
    uiState: {
      overlay: { isOpen: true, isDrawerOpen: true },
      renderer: { isDrawerOpen: true, creatingPocketProjectId: projZero.project.id },
    },
  });
  assert.equal(exported.ok, true);
  assert.equal(exported.code, "SNAPSHOT_EXPORTED");
  assert.equal(exported.snapshot.schema, SNAPSHOT_SCHEMA);
  assert.equal(exported.snapshot.summary.activeProjectCount, 2);
  assert.equal(exported.snapshot.summary.notesCount, 1);
  assert.equal(exported.snapshot.summary.drawerCount, 2);
  assert.equal(exported.snapshot.summary.dailyCount, 1);
  assert.match(exported.markdown, /\+\+\+ 诊断快照载荷/);
  assert.match(exported.markdown, /FOCUS_LINE_SNAPSHOT_START/);

  const fullLinearIssueMarkdown = [
    "## 现象描述",
    "点开五格主线木匣，在没有牌袋的主线格上点 `+ 牌袋` 没有任何输入框弹出。",
    "",
    "```json",
    '{ "unrelatedExampleBlock": true }',
    "```",
    "",
    "## 现场快照",
    exported.markdown,
  ].join("\n");

  const parsed = parseSnapshotInput(fullLinearIssueMarkdown);
  assert.equal(parsed.ok, true);
  assert.equal(
    parsed.snapshot.uiState.renderer.creatingPocketProjectId,
    projZero.project.id,
  );

  const { store: reproStore } = await makeStore(t);
  const restored = await reproStore.importSnapshot(fullLinearIssueMarkdown);
  assert.equal(restored.ok, true);
  assert.equal(restored.code, "SNAPSHOT_RESTORED");
  assert.equal(restored.summary.activeProjectCount, 2);

  const projectsAfter = await reproStore.listProjects();
  assert.equal(projectsAfter.projects.length, 2);
  assert.equal(projectsAfter.projects[0].title, "奥德赛计划");
  assert.equal(projectsAfter.projects[0].pocketCount, 0);
  assert.equal(projectsAfter.projects[1].title, "FlowSet");
  assert.equal(projectsAfter.projects[1].pocketCount, 2);

  const notesAfter = await reproStore.listNotes();
  assert.equal(notesAfter.notes.length, 1);
  assert.equal(notesAfter.notes[0].pocketTitle, "评测支线");
  assert.equal(notesAfter.notes[0].resonance.token, "甲");

  const drawerAfter = await reproStore.listDrawer();
  assert.equal(drawerAfter.count, 2);
  const waitingCard = drawerAfter.items.find((item) => item.title === "根据听感调权重");
  assert.equal(waitingCard.resonanceStatus, "waiting");

  const flatMarkdown = formatSnapshotMarkdown(exported.snapshot, {
    collapsible: false,
  });
  assert.doesNotMatch(flatMarkdown, /\+\+\+ 诊断快照载荷/);
  assert.equal(parseSnapshotInput(flatMarkdown).ok, true);
});

test("snapshot: HTTP GET /api/snapshot, CLI export/restore (with live-data guard) and MCP focus_snapshot", async (t) => {
  const dataDir = await makeTempDir("focus-line-snap-api-");
  const reproCliDir = await makeTempDir("focus-line-snap-cli-repro-");
  const reproMcpDir = await makeTempDir("focus-line-snap-mcp-repro-");
  const outDir = await makeTempDir("focus-line-snap-out-");
  const store = new FocusStore({ dataDir });
  const api = createApiServer({
    store,
    port: 0,
    onGetDiagnostics: async () => ({
      overlay: { isOpen: true, isDrawerOpen: true, reason: "edge_hover" },
      renderer: { mode: "overlay", isDrawerOpen: true, creatingPocketProjectId: "proj_demo" },
    }),
  });
  await api.start();
  const port = api.getPort();
  const base = `http://127.0.0.1:${port}`;

  const mcp = spawnMcp({ dataDir, port });

  t.after(async () => {
    await mcp.close();
    await api.stop();
    await removeDir(dataDir);
    await removeDir(reproCliDir);
    await removeDir(reproMcpDir);
    await removeDir(outDir);
  });

  await store.addProject({ title: "食堂大妈", color: "sage" });
  await store.addNote({ title: "周三发美食视频", slot: 3 });

  // 1) HTTP GET /api/snapshot includes live diagnostics + git meta + markdown
  const snapRes = await readJsonResponse(
    `${base}/api/snapshot?note=${encodeURIComponent("纸匣无法添加牌袋")}&historyLimit=10`,
  );
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.body.ok, true);
  assert.equal(snapRes.body.code, "SNAPSHOT_EXPORTED");
  assert.equal(snapRes.body.snapshot.note, "纸匣无法添加牌袋");
  assert.equal(
    snapRes.body.snapshot.uiState.renderer.creatingPocketProjectId,
    "proj_demo",
  );

  // 2) CLI export --markdown --out bug-ticket.md, then CLI restore into isolated dir
  const ticketFile = path.join(outDir, "bug-ticket.md");
  const cliExport = await spawnCli([
    "--port",
    String(port),
    "snapshot",
    "--markdown",
    "--note",
    "CLI 导出 Bug 快照",
    "--out",
    ticketFile,
  ]);
  assert.equal(cliExport.code, 0, cliExport.stderr);
  assert.match(cliExport.stdout, /FOCUS_LINE_SNAPSHOT_START/);

  const savedMarkdown = await fs.readFile(ticketFile, "utf8");
  await fs.writeFile(
    ticketFile,
    `# [Bug] 点击 + 牌袋无响应\n\n复现附件如下：\n\n${savedMarkdown}`,
    "utf8",
  );

  // Guard: CLI refuses to overwrite default live PROJECT_ROOT/data without --force-live
  const liveDataDir = path.join(PROJECT_ROOT, "data");
  const blockedLive = await spawnCli([
    "--json",
    "snapshot",
    "restore",
    ticketFile,
    "--into",
    liveDataDir,
  ]);
  assert.equal(blockedLive.code, 1);
  assert.equal(
    parseJsonOutput(blockedLive, "live guard").code,
    "LIVE_DATA_PROTECTED",
  );

  const cliRestore = await spawnCli([
    "--json",
    "snapshot",
    "restore",
    ticketFile,
    "--into",
    reproCliDir,
  ]);
  assert.equal(cliRestore.code, 0, cliRestore.stderr);
  const cliRestoreBody = parseJsonOutput(cliRestore, "cli restore");
  assert.equal(cliRestoreBody.code, "SNAPSHOT_RESTORED");
  assert.equal(cliRestoreBody.summary.activeProjectCount, 1);
  assert.equal(cliRestoreBody.summary.notesCount, 1);

  // 3) MCP focus_snapshot export + restore (and live data protection)
  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-snapshot-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const mcpExport = await mcp.request("tools/call", {
    name: "focus_snapshot",
    arguments: { action: "export", note: "MCP 抓取现场" },
  });
  assert.equal(mcpExport.result.isError, false);
  const mcpExportBody = JSON.parse(mcpExport.result.content[0].text);
  assert.equal(mcpExportBody.code, "SNAPSHOT_EXPORTED");
  assert.equal(mcpExportBody.snapshot.note, "MCP 抓取现场");

  const mcpBlocked = await mcp.request("tools/call", {
    name: "focus_snapshot",
    arguments: {
      action: "restore",
      snapshot: mcpExportBody.markdown,
      targetDataDir: liveDataDir,
    },
  });
  const mcpBlockedBody = JSON.parse(mcpBlocked.result.content[0].text);
  assert.equal(mcpBlockedBody.code, "LIVE_DATA_PROTECTED");

  const mcpRestore = await mcp.request("tools/call", {
    name: "focus_snapshot",
    arguments: {
      action: "restore",
      snapshot: mcpExportBody.markdown,
      targetDataDir: reproMcpDir,
    },
  });
  const mcpRestoreBody = JSON.parse(mcpRestore.result.content[0].text);
  assert.equal(mcpRestoreBody.code, "SNAPSHOT_RESTORED");
  assert.equal(mcpRestoreBody.summary.notesCount, 1);
  assert.equal(mcp.badLines.length, 0, mcp.badLines.join("\n"));
});

test("http & store: loose-slip drawer/note deposits accept explicit null/empty pocketId while rejecting non-empty pocket without project", async (t) => {
  const { base, store } = await startTestApi(t);

  const projectRes = await postJson(`${base}/api/projects`, {
    title: "拟人化",
    color: "cream",
  });
  assert.equal(projectRes.status, 201);
  const projectId = projectRes.body.project.id;

  // 1) Exact payload sent by rightmost 散笺 bay quick-input form: projectId=null, pocketId=null
  const looseNullPocket = await postJson(`${base}/api/drawer`, {
    title: "构建参数表配置器",
    projectId: null,
    pocketId: null,
    source: "manual",
  });
  assert.equal(
    looseNullPocket.status,
    201,
    `Expected 201 for loose drawer item with pocketId:null, got ${JSON.stringify(looseNullPocket.body)}`,
  );
  assert.equal(looseNullPocket.body.ok, true);
  assert.equal(looseNullPocket.body.item.projectId, null);
  assert.equal(looseNullPocket.body.item.pocketId, null);

  // 2) Empty-string pocketId / pocketTitle on loose drawer item also succeeds
  const looseEmptyPocket = await postJson(`${base}/api/drawer`, {
    title: "浩海预研跟进",
    projectId: "",
    pocketId: "",
    pocketTitle: "",
    source: "manual",
  });
  assert.equal(looseEmptyPocket.status, 201);
  assert.equal(looseEmptyPocket.body.item.projectId, null);
  assert.equal(looseEmptyPocket.body.item.pocketId, null);

  // 3) Project bay quick-input form: valid projectId + pocketId:null
  const projectStep = await postJson(`${base}/api/drawer`, {
    title: "反击前中后窗口",
    projectId,
    pocketId: null,
    source: "manual",
  });
  assert.equal(projectStep.status, 201);
  assert.equal(projectStep.body.item.projectId, projectId);
  assert.equal(projectStep.body.item.pocketId, null);

  // 4) Note creation with explicit projectId:null, pocketId:null also succeeds
  const looseNote = await postJson(`${base}/api/notes`, {
    title: "绳上临时散笺",
    projectId: null,
    pocketId: null,
    source: "manual",
  });
  assert.equal(
    looseNote.status,
    201,
    `Expected 201 for loose note with pocketId:null, got ${JSON.stringify(looseNote.body)}`,
  );
  assert.equal(looseNote.body.note.projectId, null);
  assert.equal(looseNote.body.note.pocketId, null);

  // 5) Genuine pocket assignment without a project still rejects with 400 INVALID_INPUT
  const orphanPocketId = await postJson(`${base}/api/drawer`, {
    title: "孤立牌袋项",
    projectId: null,
    pocketId: "pock_1234abcd",
  });
  assert.equal(orphanPocketId.status, 400);
  assert.equal(orphanPocketId.body.code, "INVALID_INPUT");

  const orphanPocketTitle = await postJson(`${base}/api/notes`, {
    title: "孤立牌袋便签",
    projectId: null,
    pocketTitle: "支线A",
  });
  assert.equal(orphanPocketTitle.status, 400);
  assert.equal(orphanPocketTitle.body.code, "INVALID_INPUT");

  // 6) Non-string pocketId is rejected cleanly even when projectId is null
  const invalidType = await store.addToDrawer({
    title: "类型错误",
    projectId: null,
    pocketId: 123,
  });
  assert.equal(invalidType.ok, false);
  assert.equal(invalidType.status, 400);
  assert.equal(invalidType.code, "INVALID_INPUT");
});

test("store: autoPull modes (off / same-project / any), waiting guard, and 4-tier suggestNext ranking", async (t) => {
  const { store } = await makeStore(t);

  const projA = (await store.addProject({ title: "奥德赛计划", color: "sage" }))
    .project;
  const projB = (await store.addProject({ title: "小红书外发", color: "apricot" }))
    .project;
  const projC = (await store.addProject({ title: "作品集整理", color: "cream" }))
    .project;
  const pockA1 = (await store.addPocket(projA.id, { title: "简历支线" })).pocket;
  const pockA2 = (await store.addPocket(projA.id, { title: "算法支线" })).pocket;

  // Old stale loose slip at drawer[0] — must NOT beat newer loose slips!
  await store.addToDrawer({ title: "半年前陈年旧债散笺" });

  // Blocked waiting item — must NEVER appear in suggestions or be auto-pulled!
  await store.addToDrawer({
    title: "等外部接口联调（阻塞中）",
    projectId: projA.id,
    pocketId: pockA1.id,
    resonance: { token: "未完信物", role: "awaits" },
  });

  // Item that WILL unlock when slot 1 finishes
  const willUnlock = await store.addToDrawer({
    title: "刚解锁的投递动作",
    projectId: projA.id,
    pocketId: pockA2.id,
    resonance: { token: "简历稿", role: "awaits" },
  });

  // Same project + same pocket next step
  await store.addToDrawer({
    title: "同牌袋下一步：导出PDF",
    projectId: projA.id,
    pocketId: pockA1.id,
  });

  // projB is already on the rope (slot 2), projC is NOT on the rope -> projC should rank ahead of projB!
  await store.addToDrawer({
    title: "已上绳主线B的候补步",
    projectId: projB.id,
  });
  await store.addToDrawer({
    title: "未上绳主线C的首步",
    projectId: projC.id,
  });

  // Newer loose slip added recently
  await store.addToDrawer({ title: "刚刚随手记的新散笺" });

  // Hang slot 1 (projA / pockA1, feeds "简历稿") and slot 2 (projB)
  await store.addNote({
    title: "写完两页简历初稿",
    projectId: projA.id,
    pocketId: pockA1.id,
    slot: 1,
    resonance: { token: "简历稿", role: "feeds" },
  });
  await store.addNote({
    title: "写小红书标题",
    projectId: projB.id,
    slot: 2,
  });

  // Invalid autoPull mode rejects with 400 INVALID_INPUT
  const badMode = await store.completeNote(1, { autoPull: "bogus" });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.status, 400);
  assert.equal(badMode.code, "INVALID_INPUT");

  // 1) autoPull: "off" leaves slot 1 empty and returns top 3 ranked suggestions:
  //    #1 unlocked ("刚解锁的投递动作")
  //    #2 same project & pocket ("同牌袋下一步：导出PDF")
  //    #3 unhung other active project ("未上绳主线C的首步")
  const doneOff = await store.completeNote(1, { autoPull: "off" });
  assert.equal(doneOff.ok, true);
  assert.equal(doneOff.autoPulledNote, null);
  assert.equal(doneOff.count, 1);
  assert.equal(doneOff.unlockedItems.length, 1);
  assert.equal(doneOff.unlockedItems[0].id, willUnlock.item.id);
  assert.deepEqual(
    doneOff.suggestions.map((item) => item.title),
    ["刚解锁的投递动作", "同牌袋下一步：导出PDF", "未上绳主线C的首步"],
  );
  assert.deepEqual(
    doneOff.suggestions.map((item) => item.suggestReason),
    ["unlocked", "same-project", "other-project"],
  );

  // Without unlockedIds context, Tier 3 picks 1 per active project (unhung A & C before hung B),
  // and Tier 4 picks the newest loose slip ("刚刚随手记的新散笺") ahead of stale "半年前陈年旧债散笺"!
  const looseCheck4 = await store.suggestNext({ limit: 4 });
  assert.equal(looseCheck4.ok, true);
  assert.equal(looseCheck4.suggestions[3].title, "刚刚随手记的新散笺");
  assert.equal(looseCheck4.suggestions[3].suggestReason, "recent-loose");
  assert.ok(
    !looseCheck4.suggestions.some(
      (item) => item.title === "半年前陈年旧债散笺",
    ),
  );
  assert.ok(
    !looseCheck4.suggestions.some((item) => item.title.includes("阻塞中")),
  );

  // 2) autoPull: "same-project" on a loose note does NOT cross-pull project or stale items
  await store.addNote({ title: "临时回个电话", slot: 3 });
  const looseSameProj = await store.completeNote(3, {
    autoPull: "same-project",
  });
  assert.equal(looseSameProj.ok, true);
  assert.equal(looseSameProj.autoPulledNote, null);

  // 3) autoPull: "same-project" on projB pulls projB's step, then when projB has no more steps, leaves slot empty!
  const projBSame1 = await store.completeNote(2, { autoPull: "same-project" });
  assert.equal(projBSame1.ok, true);
  assert.equal(projBSame1.autoPulledNote?.title, "已上绳主线B的候补步");
  assert.equal(projBSame1.autoPulledNote?.slot, 2);

  const projBSame2 = await store.completeNote(2, { autoPull: "same-project" });
  assert.equal(projBSame2.ok, true);
  assert.equal(projBSame2.autoPulledNote, null);
  // Now only projA and projC have drawer items -> top 3 suggestions include newest loose slip at #3!
  assert.equal(projBSame2.suggestions.length, 3);
  assert.equal(projBSame2.suggestions[2].title, "刚刚随手记的新散笺");
  assert.ok(
    !projBSame2.suggestions.some(
      (item) => item.title === "半年前陈年旧债散笺",
    ),
  );

  // 4) Even autoPull: "any" NEVER pulls a waiting/blocked resonance card!
  const { store: blockedStore } = await makeStore(t);
  await blockedStore.addNote({ title: "随手小事", slot: 1 });
  await blockedStore.addToDrawer({
    title: "唯一但阻塞中的步骤",
    resonance: { token: "未就绪", role: "awaits" },
  });
  const anyWithOnlyBlocked = await blockedStore.completeNote(1, {
    autoPull: "any",
  });
  assert.equal(anyWithOnlyBlocked.ok, true);
  assert.equal(anyWithOnlyBlocked.autoPulledNote, null);
  assert.deepEqual(anyWithOnlyBlocked.suggestions, []);
  assert.equal((await blockedStore.listDrawer()).count, 1);
});

test("store, http, cli & mcp: direct drawer completion + undo preserves rope, records history, unlocks resonance and restores exact index", async (t) => {
  const { base, store, api, dataDir } = await startTestApi(t);
  const port = api.getPort();

  const proj = (
    await postJson(`${base}/api/projects`, {
      title: "主线直完测试",
      color: "sage",
    })
  ).body.project;
  const pocket = (
    await postJson(`${base}/api/projects/${proj.id}/pockets`, {
      title: "数据支线",
    })
  ).body.pocket;

  // Fill all 3 slots on the clothesline so it's 3/3 full!
  for (let slot = 1; slot <= 3; slot += 1) {
    const added = await postJson(`${base}/api/notes`, {
      title: `绳上在忙任务 ${slot}`,
      slot,
    });
    assert.equal(added.status, 201);
  }

  // Add 3 drawer items: [0] loose item, [1] pocket feeder item, [2] pocket awaits item
  const looseItem = (
    await postJson(`${base}/api/drawer`, { title: "顺手回完的报销单" })
  ).body.item;
  const feederItem = (
    await postJson(`${base}/api/drawer`, {
      title: "木匣内已跑完的数据清洗",
      projectId: proj.id,
      pocketId: pocket.id,
      resonance: { token: "甲", role: "feeds" },
    })
  ).body.item;
  const awaitsItem = (
    await postJson(`${base}/api/drawer`, {
      title: "等清洗完跑评测",
      projectId: proj.id,
      pocketId: pocket.id,
      resonance: { token: "甲", role: "awaits" },
    })
  ).body.item;
  assert.equal(awaitsItem.resonanceStatus, "waiting");

  // Directly complete feederItem (index 1) via HTTP while clothesline is 3/3 full!
  const completedRes = await postJson(
    `${base}/api/drawer/${feederItem.id}/complete`,
    {},
  );
  assert.equal(completedRes.status, 200);
  assert.equal(completedRes.body.code, "DRAWER_COMPLETED");
  assert.equal(completedRes.body.originalIndex, 1);
  assert.equal(completedRes.body.count, 3);
  assert.equal(completedRes.body.unlockedItems.length, 1);
  assert.equal(completedRes.body.unlockedItems[0].id, awaitsItem.id);

  // Clothesline is completely untouched (still the exact 3 notes)
  const notesDuring = await readJsonResponse(`${base}/api/notes`);
  assert.equal(notesDuring.body.count, 3);
  assert.deepEqual(
    notesDuring.body.notes.map((n) => n.title),
    ["绳上在忙任务 1", "绳上在忙任务 2", "绳上在忙任务 3"],
  );

  // History contains feederItem with completedFrom: "drawer", slot: null
  const historyDuring = await readJsonResponse(`${base}/api/history`);
  assert.equal(historyDuring.body.history[0].id, feederItem.id);
  assert.equal(historyDuring.body.history[0].completedFrom, "drawer");
  assert.equal(historyDuring.body.history[0].slot, null);

  // Awaits item in drawer is now unlocked!
  const drawerDuring = await readJsonResponse(`${base}/api/drawer`);
  assert.equal(drawerDuring.body.count, 2);
  const refreshedAwaits = drawerDuring.body.items.find(
    (item) => item.id === awaitsItem.id,
  );
  assert.equal(refreshedAwaits.resonanceStatus, "unlocked");

  // Undo via HTTP: restores feederItem back to index 1, removes from history, and re-locks awaitsItem!
  const undoRes = await postJson(
    `${base}/api/drawer/${feederItem.id}/uncomplete`,
    {},
  );
  assert.equal(undoRes.status, 200);
  assert.equal(undoRes.body.code, "DRAWER_UNCOMPLETED");
  assert.equal(undoRes.body.restoredIndex, 1);

  const drawerRestored = await readJsonResponse(`${base}/api/drawer`);
  assert.deepEqual(
    drawerRestored.body.items.map((item) => item.id),
    [looseItem.id, feederItem.id, awaitsItem.id],
  );
  assert.equal(
    drawerRestored.body.items[2].resonanceStatus,
    "waiting",
  );
  const historyAfterUndo = await readJsonResponse(`${base}/api/history`);
  assert.equal(
    historyAfterUndo.body.history.some((entry) => entry.id === feederItem.id),
    false,
  );

  // Test CLI `drawer done` & `drawer undo` + `history` formatting
  const cliDone = await spawnCli([
    "--port",
    String(port),
    "drawer",
    "done",
    looseItem.id,
  ]);
  assert.equal(cliDone.code, 0, cliDone.stderr);
  const cliHistory = await spawnCli(["--port", String(port), "history"]);
  assert.equal(cliHistory.code, 0);
  assert.match(cliHistory.stdout, /\[木匣\] 顺手回完的报销单/);

  const cliUndo = await spawnCli([
    "--port",
    String(port),
    "drawer",
    "undo",
    looseItem.id,
  ]);
  assert.equal(cliUndo.code, 0, cliUndo.stderr);
  assert.equal((await store.listDrawer()).items[0].id, looseItem.id);

  // Test MCP `focus_drawer_complete` (complete + undo) and `focus_complete_note` with `autoPull: "off"`
  const mcp = spawnMcp({ dataDir, port });
  t.after(async () => {
    await mcp.close();
  });
  await mcp.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "focus-line-drawer-complete-test", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized");

  const mcpDrawerDone = await mcp.request("tools/call", {
    name: "focus_drawer_complete",
    arguments: { id: looseItem.id },
  });
  assert.equal(mcpDrawerDone.result.isError, false);
  assert.equal(
    JSON.parse(mcpDrawerDone.result.content[0].text).code,
    "DRAWER_COMPLETED",
  );

  const mcpDrawerUndo = await mcp.request("tools/call", {
    name: "focus_drawer_complete",
    arguments: { id: looseItem.id, action: "undo" },
  });
  assert.equal(mcpDrawerUndo.result.isError, false);
  assert.equal(
    JSON.parse(mcpDrawerUndo.result.content[0].text).code,
    "DRAWER_UNCOMPLETED",
  );

  const mcpNoteCompleteOff = await mcp.request("tools/call", {
    name: "focus_complete_note",
    arguments: { target: 1, autoPull: "off" },
  });
  const mcpNoteCompleteBody = JSON.parse(
    mcpNoteCompleteOff.result.content[0].text,
  );
  assert.equal(mcpNoteCompleteBody.code, "NOTE_COMPLETED");
  assert.equal(mcpNoteCompleteBody.autoPulledNote, null);
  assert.ok(Array.isArray(mcpNoteCompleteBody.suggestions));
  assert.ok(mcpNoteCompleteBody.suggestions.length >= 1);
});
