import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ELECTRON_BIN from "electron";

import { FocusStore } from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const RENDERER_DIR = path.join(ROOT_DIR, "src", "renderer");
const RUNNER_PATH = path.join(__dirname, "helpers", "electron-dom-runner.cjs");

async function runElectronDomScenario(
  url,
  scenario,
  userDataDir,
  { mockBridge = false } = {},
) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      FOCUS_TEST_URL: url,
      FOCUS_TEST_SCENARIO: JSON.stringify(scenario),
      FOCUS_TEST_MOCK_BRIDGE: mockBridge ? "1" : "0",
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
      reject(new Error(`Electron DOM runner timed out.\nstderr:\n${stderr}`));
    }, 25000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const marker = "__FOCUS_TEST_RESULT__";
      const idx = stdout.indexOf(marker);
      if (code !== 0 || idx === -1) {
        reject(
          new Error(
            `Electron DOM runner exited with code ${code}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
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

test("renderer UI: clicking + 牌袋 in a 0-pocket project bay opens form, creates pockets cleanly, and preserves 3-note limit", async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "focus-line-ui-"));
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
  const base = `http://127.0.0.1:${api.getPort()}`;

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

  // Seed 3 active notes on the clothesline + 1 active project with 0 pockets + 1 unassigned step
  const projectRes = await store.addProject({
    title: "奥德赛计划",
    color: "sage",
  });
  assert.equal(projectRes.ok, true);
  const projectId = projectRes.project.id;
  assert.deepEqual(projectRes.project.pockets, []);

  await store.addToDrawer({
    title: "整理大纲",
    projectId,
    source: "manual",
  });

  await store.addNote({ title: "便签一", projectId });
  await store.addNote({ title: "便签二" });
  await store.addNote({ title: "便签三" });

  const domResult = await runElectronDomScenario(
    `${base}/?mode=overlay&apiPort=${api.getPort()}`,
    { projectId },
    userDataDir,
    { mockBridge: true },
  );

  assert.equal(
    domResult.ok,
    true,
    `Expected + 牌袋 interaction to succeed, got: ${JSON.stringify(domResult)}`,
  );
  assert.deepEqual(domResult.consoleErrors, []);
  assert.equal(domResult.step1.hasForm, true);
  assert.equal(domResult.step1.hasInput, true);
  assert.equal(domResult.step1.isInputFocused, true);
  assert.equal(domResult.step1.ariaExpanded, "true");

  assert.equal(domResult.step2.hasFormAfterEmptyToggle, false);
  assert.equal(domResult.step2.ariaExpanded, "false");
  assert.equal(domResult.step2.creatingPocketProjectId, null);
  assert.equal(domResult.moveTrayOpenedPocketForm, true);
  assert.equal(domResult.step1.snapshot.mode, "overlay");
  assert.ok(domResult.bridgeCalls.focusWindow >= 2);
  assert.ok(domResult.bridgeCalls.setDrawerOpen.includes(true));
  assert.ok(domResult.bridgeCalls.setInteractive.includes(true));

  assert.equal(domResult.step3.hasFormWithDraft, true);
  assert.equal(domResult.step3.preservedValue, "改简历");
  assert.equal(domResult.step3.isInputFocused, true);

  assert.deepEqual(domResult.pocketTitlesAfterFirstSubmit, [
    "主脉 · 未入袋",
    "改简历",
  ]);

  assert.equal(domResult.step5.hasSecondForm, true);
  assert.equal(domResult.step5.secondInputInitialValue, "");
  assert.deepEqual(domResult.pocketTitlesAfterSecondSubmit, [
    "主脉 · 未入袋",
    "改简历",
    "找公司",
  ]);

  // Verify persisted backend state and 3-note clothesline hard limit
  const projectsState = await store.listProjects();
  const updatedProject = projectsState.projects.find((p) => p.id === projectId);
  assert.deepEqual(
    updatedProject.pockets.map((p) => p.title),
    ["改简历", "找公司"],
  );

  const fourthAttempt = await store.addNote({
    title: "第四张超限测试",
    projectId,
    pocketId: updatedProject.pockets[0].id,
  });
  assert.equal(fourthAttempt.ok, false);
  assert.equal(fourthAttempt.status, 409);
  assert.equal(fourthAttempt.code, "CLOTHESLINE_FULL");
  assert.equal((await store.listNotes()).count, 3);
});

test("first pocket retains a lone rope task, and only same-column drops move the original cards", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),"focus-pocket-drag-"));
  const store = new FocusStore({ dataDir:path.join(temp,"data") });
  const api = createApiServer({store, port:0, rendererDir:RENDERER_DIR, syncManager:null});
  await api.start();
  t.after(async () => {
    await api.stop();
    await fs.rm(temp,{recursive:true,force:true,maxRetries:5});
  });
  const projectId = (await store.addProject({ title:"比赛" })).project.id;
  const foreignProject = (await store.addProject({ title:"野餐" })).project.id;
  const rope = (await store.addNote({ title:"试飞纸飞机", slot:2, projectId })).note;
  const basket = (await store.addPocket(foreignProject,{ title:"餐篮" })).pocket.id;
  const existing = (await store.addToDrawer({ title:"带杯子", projectId:foreignProject, pocketId:basket })).item;
  const spare = (await store.addToDrawer({ title:"带餐巾", projectId:foreignProject })).item;
  const result = await runElectronDomScenario(
    `http://127.0.0.1:${api.getPort()}/?mode=overlay&apiPort=${api.getPort()}`,
    { projectId, move:{rope,spare,foreignProject} }, path.join(temp,"profile"), {mockBridge:true},
  );
  assert.deepEqual(result,{before:true,during:true,after:true,stayed:true,stable:true,consoleErrors:[]});
  const pocket = (await store.listProjects()).projects.find(p=>p.id===projectId).pockets[0];
  assert.deepEqual((await store.listNotes()).notes.map(n=>[n.id,n.slot,n.pocketId]),[[rope.id,2,pocket.id]]);
  assert.deepEqual((await store.listDrawer()).items.map(d=>[d.id,d.pocketId]),[[existing.id,basket],[spare.id,basket]]);
});
