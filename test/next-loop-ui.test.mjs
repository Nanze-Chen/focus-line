import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import electron from "electron";
import { FocusStore } from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

// Runs in an isolated BrowserWindow. Only the temporary store below is used.
async function scenario({ first, later }) {
  const find = (selector) => document.querySelector(selector);
  const waitFor = async (predicate, step) => {
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out at " + step);
  };
  const slot = (n) => `.slot[data-slot="${n}"]`;
  const action = (n, name) => `${slot(n)} .note:not([data-busy]) [data-action="${name}"]`;
  const click = async (selector) => {
    await waitFor(() => find(selector), selector);
    find(selector).click();
  };
  const next = action(1, "pick-next");
  const pick = `[data-next-choice="${first.taskId || first.id}"]`;
  const defer = `[data-defer-item="${later.id}"]`;
  const restore = `[data-restore-item="${later.id}"]`;
  await waitFor(() => find(`.ghost-picks ${defer}`), "drawer candidates");
  await click(next);
  await click(`.next-picker ${defer}`);
  await waitFor(() => !find(defer), "hide deferred candidate");
  await click(pick);
  await waitFor(() => find(next)?.textContent.includes(first.title), "preview");
  if (find(`[data-ghost-pull="${first.id}"]`)) throw new Error("Reserved task suggested twice");
  await click(next);
  await click('[data-next-choice=""]');
  await waitFor(() => find(next)?.textContent === "预选下一张", "clear");
  await click(next);
  await click(pick);
  await waitFor(() => find(next)?.textContent.includes(first.title), "choose again");
  await click(action(1, "complete"));
  await waitFor(() => find(`${slot(1)} .note-title`)?.textContent === first.title, "handoff");
  await click(action(2, "wait-agent"));
  await waitFor(() => find(`${slot(2)} .ghost-slot`), "free clip");
  await click(action(1, "defer-today"));
  await waitFor(() => find(`${slot(1)} .ghost-slot`), "defer active");
  await click("#drawer-trigger");
  await waitFor(() => find('[data-bay-fan="loose"]'), "loose drawer stack");
  await click('[data-bay-fan="loose"]');
  await click(restore);
  await waitFor(() => find(`[data-ghost-pull="${later.id}"]`), "restore");
  if (document.querySelectorAll(`${slot(3)} [data-ghost-pull]`).length !== 1) {
    throw new Error("Paused tasks should stay out of suggested next steps");
  }
}

async function runWindow() {
  const { app, BrowserWindow } = require("electron");
  app.disableHardwareAcceleration();
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1280, height: 760, show: false,
    webPreferences: { preload: process.env.TEST_PRELOAD, contextIsolation: true, sandbox: true },
  });
  await win.loadURL(process.env.TEST_URL);
  await win.webContents.executeJavaScript(`(${scenario})(${process.env.TEST_FIXTURE})`, true);
  win.destroy();
  app.quit();
}

test("manual clips reserve, clear, advance, wait, defer and restore via the paper drawer", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "focus-line-next-ui-"));
  const store = new FocusStore({ dataDir: path.join(root, "data") });
  const api = createApiServer({
    store, port: 0, rendererDir: path.resolve(import.meta.dirname, "../src/renderer"),
  });
  await api.start();
  t.after(async () => {
    await api.stop();
    await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  const first = (await store.addToDrawer({ title: "校对标题" })).item;
  const later = (await store.addToDrawer({ title: "画两张草图" })).item;
  await store.addNote({ slot: 1, title: "写一行说明" });
  await store.addNote({ slot: 2, title: "等待样例" });
  const runner = path.join(root, "test-next.cjs");
  await fs.writeFile(runner, `${scenario}\n(${runWindow})().catch(e => { console.error(e); process.exit(1); });`);
  const port = api.getPort();
  const env = {
    ...process.env,
    TEST_PRELOAD: path.join(import.meta.dirname, "helpers/electron-mock-preload.cjs"),
    TEST_URL: `http://127.0.0.1:${port}/?mode=overlay&apiPort=${port}`,
    TEST_FIXTURE: JSON.stringify({ first, later }),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  await promisify(execFile)(electron, [`--user-data-dir=${path.join(root, "profile")}`, runner], {
    env, timeout: 30000,
  });
  assert.equal((await store.listNotes()).count, 0);
  const { items } = await store.listDrawer();
  assert.equal(items.length, 3);
  assert.ok(items.find((item) => item.title === "等待样例")?.waitingForAgent);
  assert.ok(Date.parse(items.find((item) => item.title === first.title)?.deferredUntil) > Date.now());
  assert.ok(!items.find((item) => item.id === later.id)?.deferredUntil);
});
