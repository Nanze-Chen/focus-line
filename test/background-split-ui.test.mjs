import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import electron from "electron";

// This preload talks only to the temporary test main process.
function preload() {
  const { contextBridge, ipcRenderer } = require("electron");
  let checked = false;
  contextBridge.exposeInMainWorld("focusLineBridge", {
    isElectron: true,
    getConfig: async () => ({ isOpen: true, showHandle: true, showLanes: true }),
    setInteractive() {}, setComposing() {}, setDrawerOpen() {}, focusWindow() {},
    ropeDrag() {}, requestPeek() {}, requestRetract() {}, onStateChange() {},
    async splitAvailable() {
      const enabled = await ipcRenderer.invoke("test:available");
      checked = true;
      return enabled;
    },
    checked: () => checked,
    suggestSteps: goal => ipcRenderer.invoke("test:suggest", goal),
    cancelSplit: () => ipcRenderer.invoke("test:cancel"),
  });
}

// No HTTP listener, disk store, model or production preload is involved.
function setupFixture() {
  const note = {
    id: "synthetic-manual", slot: 1, source: "manual", color: "cream",
    title: "样例便签原题", detail: "这段备注不能自动发送",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
  window.writes = [];
  window.fetch = async (url, options = {}) => {
    const route = new URL(url).pathname;
    if (options.method && options.method !== "GET") {
      window.writes.push([route, options.method]);
      return Response.json({ ok: false }, { status: 409 });
    }
    return Response.json(route === "/api/notes"
      ? { ok: true, notes: [note] }
      : { ok: true, projects: [], items: [] });
  };
  window.EventSource = class { addEventListener() {} close() {} };
}

async function exercise(stage) {
  const find = s => document.querySelector(s);
  const visible = s => {
    const el = find(s);
    return el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  };
  const wait = async (condition, label) => {
    const until = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() >= until) throw new Error("Timed out at " + label);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const click = async s => {
    await wait(() => visible(s) && !find(s).disabled, s);
    find(s).click();
  };
  const draft = '.composer--slice textarea[name="steps"]';
  const badge = '.note[data-note-id="synthetic-manual"] .split-badge';
  const use = '.split-agent [data-split="use"]';
  if (stage === "ready") {
    await wait(() => visible(badge + '[data-state="ready"]'), "ready badge");
    if (visible(".composer--slice")) throw new Error("Result unexpectedly opened a composer");
    await click(badge);
    await click(use);
    await wait(() => visible(draft), "editable draft");
    if (find(draft).disabled || find(draft).readOnly) throw new Error("Cannot edit adopted draft");
    return { draft: find(draft).value, writes: window.writes };
  }

  await click('.note[data-note-id="synthetic-manual"] [data-action="slice"]');
  await wait(() => visible(draft) && window.focusLineBridge.checked(), "available manual editor");
  if (stage === "offline") {
    if (visible(".split-agent")) throw new Error("Agent UI shown when unavailable");
    if (find(draft).disabled || find(draft).readOnly) throw new Error("Cannot split manually");
    find(draft).value = "先写一句话";
    find(draft).dispatchEvent(new Event("input", { bubbles: true }));
    return { draft: find(draft).value, writes: window.writes };
  }

  await click(".split-agent > button");
  const target = ".split-agent textarea";
  await wait(() => visible(target), "blank goal");
  if (find(target).value !== "") throw new Error("A private note was prefilled");
  find(target).value = "拟一个通用提纲";
  find(target).dispatchEvent(new Event("input", { bubbles: true }));
  await click('.split-agent [data-split="send"]');
  await click('.split-agent [data-split="hide"]');
  await wait(() => !visible(".composer--slice") && visible(badge + '[data-state="pending"]'), "pending badge");
  if (find(".note .note-title").textContent !== "样例便签原题") throw new Error("Replaced original note");
  return window.writes;
}

async function main() {
  const { app, BrowserWindow, ipcMain, session } = require("electron");
  const assert = require("node:assert/strict");
  const path = require("node:path");
  app.disableHardwareAcceleration();
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !/^(file|data|about):/.test(url) });
  });
  let available = false, resolveReply, cancels = 0;
  const goals = [];
  ipcMain.handle("test:available", () => available);
  ipcMain.handle("test:suggest", (_event, goal) => {
    goals.push(goal);
    return new Promise(resolve => { resolveReply = resolve; });
  });
  ipcMain.handle("test:cancel", () => {
    cancels++;
    resolveReply?.({ cancelled: true });
  });
  const win = new BrowserWindow({
    show: false, width: 1280, height: 760,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"), sandbox: true,
      contextIsolation: true, backgroundThrottling: false,
    },
  });
  const run = stage => win.webContents.executeJavaScript(`(${exercise})(${JSON.stringify(stage)})`, true);
  const index = path.join(__dirname, "fixture.html");
  await win.loadFile(index);
  assert.deepEqual(await run("offline"), { draft: "先写一句话", writes: [] });
  assert.equal(goals.length, 0);
  available = true;
  await win.loadFile(index);
  assert.deepEqual(await run("pending"), []);
  assert.deepEqual(goals, ["拟一个通用提纲"]);
  assert.equal(cancels, 0, "hiding must not cancel");
  const steps = ["写下第一行标题", "列出两个例子"];
  resolveReply({ steps });
  assert.deepEqual(await run("ready"), { draft: steps.join("\n"), writes: [] });
  assert.equal(goals.length, 1, "restoring a result must not resend the goal");
  assert.equal(cancels, 0);
  console.log("BACKGROUND_SPLIT_OK");
  win.destroy();
  app.quit();
}

test("split UI keeps manual mode offline and restores a background suggestion as an unsaved draft", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "focus-split-ui-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const renderer = path.resolve(import.meta.dirname, "../src/renderer");
  const html = await fs.readFile(path.join(renderer, "index.html"), "utf8");
  await fs.writeFile(path.join(dir, "fixture.html"), html
    .replaceAll('"/renderer/', '"' + pathToFileURL(renderer).href + "/")
    .replace("<head>", `<head><script>(${setupFixture})()</script>`));
  await fs.writeFile(path.join(dir, "preload.cjs"), `(${preload})();`);
  const runner = path.join(dir, "runner.cjs");
  await fs.writeFile(runner, `${exercise}\n(${main})().catch(e => { console.error(e); process.exit(1); });`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(electron, [
    `--user-data-dir=${path.join(dir, "profile")}`, runner,
  ], { env, cwd: dir, timeout: 30000 });
  assert.match(stdout, /BACKGROUND_SPLIT_OK/);
});
