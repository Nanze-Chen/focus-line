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
  "electron-bay-input-runner.cjs",
);
const ELECTRON_BIN = path.join(
  ROOT_DIR,
  "node_modules",
  "electron",
  "dist",
  process.platform === "win32" ? "electron.exe" : "electron",
);

async function runElectronBayScenario(url, scenario, userDataDir) {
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
      reject(new Error(`Electron bay runner timed out.\nstderr:\n${stderr}`));
    }, 25000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const marker = "__FOCUS_BAY_TEST_RESULT__";
      const idx = stdout.indexOf(marker);
      if (code !== 0 || idx === -1) {
        reject(
          new Error(
            `Electron bay runner exited with code ${code}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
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

test("renderer UI: 散笺 and 主线 bay quick-inputs support focus, Chinese IME Enter, Enter submit, and ↵ button click", async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "focus-line-bay-"));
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

  const projectRes = await store.addProject({
    title: "tapd修复流水线",
    color: "apricot",
  });
  assert.equal(projectRes.ok, true);
  const projectId = projectRes.project.id;

  const domResult = await runElectronBayScenario(
    `${base}/?mode=overlay&apiPort=${port}`,
    { projectId },
    userDataDir,
  );

  assert.equal(
    domResult.ok,
    true,
    `Expected bay input scenario to pass, got: ${JSON.stringify(domResult)}`,
  );
  assert.deepEqual(domResult.consoleErrors, []);
  assert.equal(domResult.focusViaEmptyBtn, true);
  assert.equal(domResult.focusViaFormClick, true);
  assert.equal(domResult.cardsDuringIme, 0);
  assert.equal(domResult.cardsAfterImeCommitEnter, 0);
  assert.equal(domResult.valueKeptAfterImeCommit, "混元 harness");
  assert.equal(domResult.looseClearedAfterEnter, true);
  assert.equal(domResult.looseRefocusedAfterEnter, true);
  assert.equal(domResult.looseClearedAfterClick, true);
  assert.equal(domResult.projPrematureCards, 0);
  assert.ok(
    (domResult.bridgeCalls?.focusWindow ?? 0) >= 1,
    "Expected Electron overlay bridge.focusWindow() to be invoked on input focus",
  );

  const drawer = await store.listDrawer();
  const looseItems = drawer.items.filter((item) => !item.projectId);
  const projectItems = drawer.items.filter(
    (item) => item.projectId === projectId,
  );

  assert.deepEqual(
    looseItems.map((item) => item.title),
    ["混元 harness 接入基座", "构建参数表配置器"],
  );
  assert.ok(looseItems.every((item) => item.pocketId === null));

  assert.deepEqual(
    projectItems.map((item) => item.title),
    ["tapd流水线联调", "补充回归验收"],
  );
  assert.ok(projectItems.every((item) => item.pocketId === null));
});
