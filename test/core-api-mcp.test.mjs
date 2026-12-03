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

import { FocusStore } from "../src/core/store.mjs";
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
  assert.equal(tools.length, 10);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      "focus_add_note",
      "focus_check_capacity",
      "focus_complete_note",
      "focus_drawer_add",
      "focus_drawer_list",
      "focus_drawer_pull",
      "focus_list_notes",
      "focus_park_note",
      "focus_peek_clothesline",
      "focus_remove_note",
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
