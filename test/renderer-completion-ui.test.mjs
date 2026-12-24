import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FocusStore } from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const RENDERER_DIR = path.join(ROOT_DIR, "src", "renderer");
const RUNNER_PATH = path.join(
  __dirname,
  "helpers",
  "electron-completion-runner.cjs",
);
const ELECTRON_BIN = path.join(
  ROOT_DIR,
  "node_modules",
  "electron",
  "dist",
  process.platform === "win32" ? "electron.exe" : "electron",
);

async function runElectronCompletionScenario(url, scenario, userDataDir) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      FOCUS_TEST_URL: url,
      FOCUS_TEST_SCENARIO: JSON.stringify(scenario),
      FOCUS_TEST_MOCK_BRIDGE: "1",
    };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(
      ELECTRON_BIN,
      [`--user-data-dir=${userDataDir}`, RUNNER_PATH],
      {
        cwd: ROOT_DIR,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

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
      reject(
        new Error(`Electron completion runner timed out.\nstderr:\n${stderr}`),
      );
    }, 30000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const marker = "__FOCUS_COMPLETION_TEST_RESULT__";
      const idx = stdout.indexOf(marker);
      if (code !== 0 || idx === -1) {
        reject(
          new Error(
            `Electron completion runner exited with code ${code}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      const line = stdout.slice(idx + marker.length).trim().split(/\r?\n/)[0];
      try {
        resolve(JSON.parse(line));
      } catch (err) {
        reject(err);
      }
    });
  });
}

test("renderer UI: empty-clip smart suggestions, auto-pull switch + park-back button, and direct wooden-case completion + 3s undo", async (t) => {
  const tempRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "focus-line-completion-ui-"),
  );
  const dataDir = path.join(tempRoot, "data");
  const userDataDir = path.join(tempRoot, "electron-user-data");
  await fs.mkdir(userDataDir, { recursive: true });

  const store = new FocusStore({ dataDir });
  const api = createApiServer({
    store,
    port: 0,
    rendererDir: RENDERER_DIR,
  });
  await api.start();
  const port = api.getPort();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await api.stop();
    await fs
      .rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      })
      .catch(() => {});
  });

  const projA = (
    await store.addProject({ title: "核心发布主线", color: "sage" })
  ).project;
  const projB = (
    await store.addProject({ title: "日常运营主线", color: "apricot" })
  ).project;
  const projC = (
    await store.addProject({ title: "技术博客主线", color: "cream" })
  ).project;
  const pockRelease = (
    await store.addPocket(projA.id, { title: "发版支线" })
  ).pocket;
  const pockEval = (
    await store.addPocket(projA.id, { title: "评测支线" })
  ).pocket;

  // Drawer items:
  // 1) Old stale loose slip (at drawer[0])
  const oldLoose = (await store.addToDrawer({ title: "陈年老账散笺" })).item;
  // 2) Blocked waiting step (must never be suggested)
  await store.addToDrawer({
    title: "等外部审批后签字",
    projectId: projA.id,
    pocketId: pockRelease.id,
    resonance: { token: "审批", role: "awaits" },
  });
  // 3) Step that unlocks when slot 1 completes
  const unlockedPocketItem = (
    await store.addToDrawer({
      title: "刚解锁的写评测报告",
      projectId: projA.id,
      pocketId: pockEval.id,
      resonance: { token: "基准跑完", role: "awaits" },
    })
  ).item;
  // 4) Same-project + same-pocket next steps
  await store.addToDrawer({
    title: "同袋下一步：发内测包",
    projectId: projA.id,
    pocketId: pockRelease.id,
  });
  await store.addToDrawer({
    title: "同主线收尾：整理归档",
    projectId: projA.id,
    pocketId: pockRelease.id,
  });
  // 5) Unhung project C first step
  await store.addToDrawer({
    title: "未上绳博客主线：定提纲",
    projectId: projC.id,
  });
  // 6) Recent loose slip
  await store.addToDrawer({ title: "刚刚记下的顺手小事" });

  // Active clothesline notes on slot 1 (projA) & slot 2 (projB)
  await store.addNote({
    title: "跑通基准测试",
    projectId: projA.id,
    pocketId: pockRelease.id,
    slot: 1,
    resonance: { token: "基准跑完", role: "feeds" },
  });
  await store.addNote({
    title: "回复用户私信",
    projectId: projB.id,
    slot: 2,
  });

  const domResult = await runElectronCompletionScenario(
    `${base}/?mode=overlay&apiPort=${port}`,
    {
      projAId: projA.id,
      oldLooseId: oldLoose.id,
      unlockedPocketItemId: unlockedPocketItem.id,
    },
    userDataDir,
  );

  assert.equal(
    domResult.ok,
    true,
    `Expected completion UI scenario to pass, got: ${JSON.stringify(domResult)}`,
  );
  assert.deepEqual(domResult.consoleErrors, []);
  assert.equal(domResult.defaultAutoPullMode, "off");
  assert.deepEqual(domResult.pickTitles, [
    "刚解锁的写评测报告",
    "同袋下一步：发内测包",
    "未上绳博客主线：定提纲",
  ]);
  assert.equal(domResult.firstPickHasUnlockedBadge, true);
  assert.equal(domResult.hasComposeEntry, true);
  assert.equal(domResult.hasOpenDrawerEntry, true);
  assert.equal(domResult.hungNoteTitleOnSlot1, "同袋下一步：发内测包");

  // Direct completion + 3s undo checks
  assert.match(domResult.undoBarText1, /已完成「陈年老账散笺」/);
  assert.equal(domResult.looseTopDuringUndoWindow, "刚刚记下的顺手小事");
  assert.equal(domResult.looseRestoredAfterUndo, "陈年老账散笺");
  assert.deepEqual(domResult.ropeTitlesAfterDirectDone, [
    "同袋下一步：发内测包",
    "回复用户私信",
  ]);

  // Same-project toggle + 1-click park back checks
  assert.equal(domResult.savedAutoPullPref, "same-project");
  assert.equal(domResult.autoPulledSameProjTitle, "同主线收尾：整理归档");
  assert.equal(domResult.reminderActionLabel, "放回留空");
  assert.equal(domResult.parkedBackToEmptyClip, true);

  // Verify final persisted history includes both rope completions and direct drawer completion,
  // and does NOT include the undone loose slip!
  const history = (await store.getHistory(20)).history;
  const historyTitles = history.map((entry) => entry.title);
  assert.ok(historyTitles.includes("跑通基准测试"));
  assert.ok(historyTitles.includes("刚解锁的写评测报告"));
  assert.ok(historyTitles.includes("同袋下一步：发内测包"));
  assert.equal(historyTitles.includes("陈年老账散笺"), false);
});
