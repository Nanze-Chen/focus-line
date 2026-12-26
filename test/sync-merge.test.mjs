/**
 * Cross-device private Git sync & deterministic structured JSON merge tests.
 *
 * Covers:
 * - 3-way & 2-way field-level structured JSON merging & commutativity
 * - Hard 3-note clothesline limit with gentle overflow back to wooden case (zero task loss)
 * - Completion-state-wins rule (across direct notes & parked/pulled taskId lineage) + history dedup
 * - Projects/pockets/daily merge invariants
 * - Security guardrails blocking public `focus-line` code repo URLs & root collisions
 * - End-to-end dual-device offline Git sync (Windows <-> bare remote <-> MacBook) with zero conflict markers
 * - Debounced local auto-sync, silent offline degradation, automatic network recovery, SSE `sync_applied` UI refresh, and CLI `sync` commands
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FocusStore, MAX_SLOTS } from "../src/core/store.mjs";
import {
  FocusSyncManager,
  OVERFLOW_DRAWER_REASON,
  SYNC_DATA_FILES,
  isForbiddenCodeRepoRemote,
  mergeFocusData,
} from "../src/core/sync.mjs";
import { createApiServer } from "../src/server/api.mjs";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CLI_PATH = path.join(PROJECT_ROOT, "bin", "focus-line.mjs");

async function makeTempDir(prefix = "focus-line-sync-test-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function removeDir(dir) {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 60,
  });
}

function execGit(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args.join(" ")} failed: ${stderr || stdout || error.message}`));
          return;
        }
        resolve(String(stdout || "").trim());
      },
    );
  });
}

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("merge engine: 3-way field-level merge preserves independent edits and is strictly commutative", () => {
  const base = {
    notes: [
      {
        id: "note_shared01",
        taskId: "note_shared01",
        slot: 1,
        title: "初版方案",
        detail: "写提纲",
        color: "cream",
        source: "manual",
        resonance: null,
        createdAt: "2026-12-26T09:00:00.000Z",
        updatedAt: "2026-12-26T09:00:00.000Z",
      },
    ],
    drawer: [],
    history: [],
    projects: [],
    daily: [],
  };

  // Windows changed title + color at 09:10
  const windowsLocal = {
    ...base,
    notes: [
      {
        ...base.notes[0],
        title: "终版跨端同步方案",
        color: "sage",
        updatedAt: "2026-12-26T09:10:00.000Z",
        fieldAt: {
          title: "2026-12-26T09:10:00.000Z",
          color: "2026-12-26T09:10:00.000Z",
        },
      },
    ],
  };

  // MacBook changed detail + resonance at 09:15
  const macRemote = {
    ...base,
    notes: [
      {
        ...base.notes[0],
        detail: "补齐断网合并与 3 张上限回落木匣",
        resonance: { token: "甲", role: "feeds" },
        updatedAt: "2026-12-26T09:15:00.000Z",
        fieldAt: {
          detail: "2026-12-26T09:15:00.000Z",
          resonance: "2026-12-26T09:15:00.000Z",
        },
      },
    ],
  };

  const winToMac = mergeFocusData({
    base,
    local: windowsLocal,
    remote: macRemote,
  });
  const macToWin = mergeFocusData({
    base,
    local: macRemote,
    remote: windowsLocal,
  });

  assert.deepEqual(winToMac.data, macToWin.data);
  assert.equal(winToMac.data.notes.length, 1);
  const mergedNote = winToMac.data.notes[0];
  assert.equal(mergedNote.title, "终版跨端同步方案");
  assert.equal(mergedNote.color, "sage");
  assert.equal(mergedNote.detail, "补齐断网合并与 3 张上限回落木匣");
  assert.deepEqual(mergedNote.resonance, { token: "甲", role: "feeds" });
});

test("merge engine: >3 offline rope notes keep newest 3 on rope and gently return overflow to wooden case without losing tasks", () => {
  const windowsSide = {
    notes: [
      {
        id: "note_w1",
        taskId: "note_w1",
        slot: 1,
        title: "Win 便签 1（最早）",
        detail: "不应丢失",
        color: "cream",
        createdAt: "2026-12-26T08:00:00.000Z",
        updatedAt: "2026-12-26T08:00:00.000Z",
      },
      {
        id: "note_w2",
        taskId: "note_w2",
        slot: 2,
        title: "Win 便签 2（第3新）",
        detail: "",
        color: "sage",
        createdAt: "2026-12-26T10:00:00.000Z",
        updatedAt: "2026-12-26T10:00:00.000Z",
      },
      {
        id: "note_w3",
        taskId: "note_w3",
        slot: 3,
        title: "Win 便签 3（最新）",
        detail: "",
        color: "apricot",
        createdAt: "2026-12-26T12:00:00.000Z",
        updatedAt: "2026-12-26T12:00:00.000Z",
      },
    ],
    drawer: [
      {
        id: "drawer_old",
        taskId: "drawer_old",
        title: "原本在木匣里的旧待办",
        detail: "",
        parkedAt: "2026-12-25T10:00:00.000Z",
        updatedAt: "2026-12-25T10:00:00.000Z",
      },
    ],
    history: [],
    projects: [],
    daily: [],
  };

  const macSide = {
    notes: [
      {
        id: "note_m1",
        taskId: "note_m1",
        slot: 1,
        title: "Mac 便签 1（次早）",
        detail: "也绝不能丢",
        color: "sage",
        createdAt: "2026-12-26T09:00:00.000Z",
        updatedAt: "2026-12-26T09:00:00.000Z",
      },
      {
        id: "note_m2",
        taskId: "note_m2",
        slot: 3, // Collides with note_w3 on slot 3!
        title: "Mac 便签 2（第2新）",
        detail: "",
        color: "cream",
        createdAt: "2026-12-26T11:00:00.000Z",
        updatedAt: "2026-12-26T11:00:00.000Z",
      },
    ],
    drawer: [],
    history: [],
    projects: [],
    daily: [],
  };

  const outcome = mergeFocusData({
    base: null,
    local: windowsSide,
    remote: macSide,
  });

  // 1. Strictly 3 notes on rope with unique slots [1, 2, 3]
  assert.equal(outcome.data.notes.length, MAX_SLOTS);
  assert.deepEqual(
    outcome.data.notes.map((n) => n.slot),
    [1, 2, 3],
  );
  const ropeTitles = new Set(outcome.data.notes.map((n) => n.title));
  assert.deepEqual(
    ropeTitles,
    new Set([
      "Win 便签 3（最新）",
      "Mac 便签 2（第2新）",
      "Win 便签 2（第3新）",
    ]),
  );

  // 2. Both overflow notes sit gently at the front of the wooden case before older backlog items
  assert.equal(outcome.summary.overflowToDrawerCount, 2);
  assert.equal(outcome.data.drawer.length, 3);
  assert.deepEqual(
    outcome.data.drawer.map((d) => d.title),
    [
      "Mac 便签 1（次早）",
      "Win 便签 1（最早）",
      "原本在木匣里的旧待办",
    ],
  );
  assert.equal(outcome.data.drawer[0].reason, OVERFLOW_DRAWER_REASON);
  assert.equal(outcome.data.drawer[1].detail, "不应丢失");
});

test("merge engine: completion state wins over concurrent edits or park transitions, and history deduplicates by id/taskId", () => {
  const base = {
    notes: [
      {
        id: "note_a",
        taskId: "note_a",
        slot: 1,
        title: "回复审稿意见",
        detail: "初稿",
        color: "cream",
        createdAt: "2026-12-26T08:00:00.000Z",
        updatedAt: "2026-12-26T08:00:00.000Z",
      },
      {
        id: "note_b",
        taskId: "note_b",
        slot: 2,
        title: "提交报销单",
        detail: "",
        color: "sage",
        createdAt: "2026-12-26T08:05:00.000Z",
        updatedAt: "2026-12-26T08:05:00.000Z",
      },
    ],
    drawer: [],
    history: [
      {
        id: "note_old",
        taskId: "note_old",
        title: "昨天已完成事项",
        completedAt: "2026-12-25T18:00:00.000Z",
      },
    ],
    projects: [],
    daily: [],
  };

  // Windows: edited note_a detail at 09:30 (later timestamp!) and parked note_b into drawer_b99
  const winLocal = {
    notes: [
      {
        ...base.notes[0],
        detail: "附补充实验表 3",
        updatedAt: "2026-12-26T09:30:00.000Z",
        fieldAt: { detail: "2026-12-26T09:30:00.000Z" },
      },
    ],
    drawer: [
      {
        id: "drawer_b99",
        taskId: "note_b",
        title: "提交报销单",
        detail: "",
        color: "sage",
        parkedAt: "2026-12-26T09:20:00.000Z",
        updatedAt: "2026-12-26T09:20:00.000Z",
      },
    ],
    history: [...base.history],
    projects: [],
    daily: [],
  };

  // MacBook: completed both note_a (at 09:10) and note_b (at 09:25)
  const macRemote = {
    notes: [],
    drawer: [],
    history: [
      ...base.history,
      {
        ...base.notes[0],
        completedAt: "2026-12-26T09:10:00.000Z",
      },
      {
        ...base.notes[1],
        completedAt: "2026-12-26T09:25:00.000Z",
      },
    ],
    projects: [],
    daily: [],
  };

  const merged = mergeFocusData({
    base,
    local: winLocal,
    remote: macRemote,
  });

  // Neither note_a nor parked drawer_b99 resurrects!
  assert.equal(merged.data.notes.length, 0);
  assert.equal(merged.data.drawer.length, 0);
  assert.equal(merged.data.history.length, 3);

  const histA = merged.data.history.find((h) => h.id === "note_a");
  assert.ok(histA);
  // Windows's offline detail refinement is preserved on the completed history record
  assert.equal(histA.detail, "附补充实验表 3");
});

test("security guardrails: strictly forbids syncing personal data to public focus-line code repository or project root", async (t) => {
  assert.equal(
    isForbiddenCodeRepoRemote(
      "https://github.com/Nanze-Chen/focus-line.git",
      "https://github.com/Nanze-Chen/focus-line.git",
    ),
    true,
  );
  assert.equal(
    isForbiddenCodeRepoRemote("git@github.com:Nanze-Chen/focus-line.git"),
    true,
  );
  assert.equal(
    isForbiddenCodeRepoRemote(
      "https://github.com/Nanze-Chen/focus-line-sync-data.git",
      "https://github.com/Nanze-Chen/focus-line.git",
    ),
    false,
  );

  const dir = await makeTempDir();
  t.after(() => removeDir(dir));

  const store = new FocusStore({ dataDir: path.join(dir, "data") });
  const sync = new FocusSyncManager({ store, projectRoot: PROJECT_ROOT });

  const forbidden = await sync.initSync({
    remoteUrl: "https://github.com/Nanze-Chen/focus-line.git",
    verifyGitHubPrivate: false,
  });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.code, "SYNC_PUBLIC_REPO_FORBIDDEN");

  const collisionStore = new FocusStore({ dataDir: dir });
  const collisionSync = new FocusSyncManager({
    store: collisionStore,
    projectRoot: dir,
  });
  const collision = await collisionSync.initSync({
    remoteUrl: path.join(dir, "other.git"),
    verifyGitHubPrivate: false,
  });
  assert.equal(collision.ok, false);
  assert.equal(collision.code, "SYNC_DATA_DIR_COLLISION");
});

test("end-to-end Git sync: Windows & MacBook offline concurrent edits merge cleanly via bare repo with zero conflict markers, debounced auto-sync, SSE UI refresh, offline degradation & CLI", async (t) => {
  const root = await makeTempDir("focus-line-dual-e2e-");
  const bareRemote = path.join(root, "focus-line-sync-data.git");
  const winDataDir = path.join(root, "win-data");
  const macDataDir = path.join(root, "mac-data");

  t.after(async () => {
    await removeDir(root);
  });

  await fs.mkdir(bareRemote, { recursive: true });
  await execGit(bareRemote, ["init", "--bare"]);

  const winStore = new FocusStore({ dataDir: winDataDir });
  const macStore = new FocusStore({ dataDir: macDataDir });

  // 1. Windows seeds initial tasks & initializes sync via CLI offline
  await winStore.addProject({ title: "跨端发布", color: "sage" });
  const sharedAdd = await winStore.addNote({
    title: "联调双端同步",
    detail: "初版说明",
  });
  assert.equal(sharedAdd.ok, true);

  const cliInit = await runCli([
    "--json",
    "--data-dir",
    winDataDir,
    "sync",
    "init",
    "--remote",
    bareRemote,
    "--device",
    "Windows-PC",
  ]);
  assert.equal(cliInit.code, 0, cliInit.stderr);
  const cliInitBody = JSON.parse(cliInit.stdout);
  assert.equal(cliInitBody.ok, true);
  assert.equal(cliInitBody.pushed, true);

  // 2. MacBook starts live API + SSE client (simulating open Electron desktop overlay!)
  const macSync = new FocusSyncManager({
    store: macStore,
    projectRoot: PROJECT_ROOT,
    debounceMs: 120,
    intervalMs: 60_000,
  });
  const macApi = createApiServer({
    store: macStore,
    syncManager: macSync,
    port: 0,
  });
  await macApi.start();
  t.after(() => macApi.stop());
  const macPort = macApi.getPort();

  // Open live SSE stream on MacBook desktop to verify `sync_applied` auto-refreshes UI!
  const sseEvents = [];
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`http://127.0.0.1:${macPort}/api/events`, {
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  (async () => {
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const rawFrame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const eventLine = rawFrame
            .split("\n")
            .find((line) => line.startsWith("event: "));
          const dataLine = rawFrame
            .split("\n")
            .find((line) => line.startsWith("data: "));
          if (eventLine && dataLine) {
            sseEvents.push({
              event: eventLine.slice("event: ".length).trim(),
              data: JSON.parse(dataLine.slice("data: ".length)),
            });
          }
        }
      }
    } catch {
      // Aborted at end of test.
    }
  })();

  // MacBook joins the same private sync repo via HTTP API / CLI online mode
  const macInitCli = await runCli([
    "--json",
    "--port",
    String(macPort),
    "sync",
    "init",
    "--remote",
    bareRemote,
    "--device",
    "MacBook-Pro",
  ]);
  assert.equal(macInitCli.code, 0, macInitCli.stderr);

  const macNotesAfterJoin = await macStore.listNotes();
  assert.equal(macNotesAfterJoin.count, 1);
  assert.equal(macNotesAfterJoin.notes[0].title, "联调双端同步");
  assert.ok(
    sseEvents.some((e) => e.event === "sync_applied"),
    "MacBook desktop SSE should receive sync_applied immediately upon pull",
  );

  // 3. Simulate BOTH devices going offline and making heavy concurrent mutations!
  await macSync.setEnabled(false);

  // Windows offline: completes "联调双端同步", and hangs 3 brand-new focus notes
  await winStore.completeNote(sharedAdd.note.id, { autoPull: "off" });
  await winStore.addNote({ title: "Win 离线任务 A" });
  await sleep(15);
  await winStore.addNote({ title: "Win 离线任务 B" });
  await sleep(15);
  await winStore.addNote({ title: "Win 离线任务 C" });

  // MacBook offline: edits "联调双端同步" detail (while Windows completed it!), and hangs 2 brand-new focus notes
  await macStore.updateNote(sharedAdd.note.id, {
    detail: "Mac 离线补充的验收细节",
  });
  await sleep(15);
  await macStore.addNote({ title: "Mac 离线任务 D" });
  await sleep(15);
  await macStore.addNote({ title: "Mac 离线任务 E" });

  // Verify silent offline degradation when remote is temporarily unreachable
  const winSync = new FocusSyncManager({
    store: winStore,
    projectRoot: PROJECT_ROOT,
    offlineProbeMs: 80,
    probeConnectivity: async () => false,
  });
  await winSync.reloadConfig();
  winSync.config.remoteUrl = path.join(root, "temporarily-disconnected.git");
  const degraded = await winSync.syncNow({ reason: "offline_test" });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.offline, true);
  assert.equal(degraded.code, "SYNC_OFFLINE_DEGRADED");
  await winSync.stop();

  // 4. Both devices come back online and sync!
  const winOnlineSync = new FocusSyncManager({
    store: winStore,
    projectRoot: PROJECT_ROOT,
  });
  const winPushRes = await winOnlineSync.syncNow({ reason: "win_reconnect" });
  assert.equal(winPushRes.ok, true);

  sseEvents.length = 0;
  const macResumeRes = await macSync.setEnabled(true); // Resumes & runs structured merge + push!
  assert.equal(macResumeRes.ok, true);
  assert.equal(macResumeRes.code, "SYNC_MERGED_AND_PUSHED");
  assert.equal(macResumeRes.summary.overflowToDrawerCount, 2);

  // Windows pulls the merged commit
  const winPullMerged = await winOnlineSync.syncNow({ reason: "win_pull_merged" });
  assert.equal(winPullMerged.ok, true);

  // 5. Verify BOTH devices converged to identical 3-note rope + 2 overflow in drawer + 1 deduplicated completed history!
  const [winFinalNotes, macFinalNotes, winFinalDrawer, macFinalDrawer, winHist, macHist] =
    await Promise.all([
      winStore.listNotes(),
      macStore.listNotes(),
      winStore.listDrawer(),
      macStore.listDrawer(),
      winStore.getHistory(20),
      macStore.getHistory(20),
    ]);

  assert.equal(winFinalNotes.count, 3);
  assert.equal(macFinalNotes.count, 3);
  assert.deepEqual(
    winFinalNotes.notes.map((n) => n.title),
    macFinalNotes.notes.map((n) => n.title),
  );
  // Newest 3 tasks (C, D, E) are on the rope; older 2 (A, B) gently parked in drawer!
  assert.deepEqual(
    new Set(macFinalNotes.notes.map((n) => n.title)),
    new Set(["Win 离线任务 C", "Mac 离线任务 D", "Mac 离线任务 E"]),
  );
  assert.equal(winFinalDrawer.count, 2);
  assert.equal(macFinalDrawer.count, 2);
  assert.deepEqual(
    new Set(macFinalDrawer.items.map((d) => d.title)),
    new Set(["Win 离线任务 A", "Win 离线任务 B"]),
  );

  // Completed shared note won over Mac's edit, never resurrected, and kept Mac's detail in history!
  assert.equal(winHist.history.length, 1);
  assert.equal(macHist.history.length, 1);
  assert.equal(macHist.history[0].title, "联调双端同步");
  assert.equal(macHist.history[0].detail, "Mac 离线补充的验收细节");

  // MacBook live SSE received `sync_applied` with overflowToDrawerCount: 2
  assert.ok(
    sseEvents.some(
      (e) =>
        e.event === "sync_applied" &&
        e.data?.meta?.overflowToDrawerCount === 2,
    ),
  );

  // 6. Verify ZERO git conflict markers exist in any JSON file on either device, and every file parses cleanly
  for (const dir of [winDataDir, macDataDir]) {
    for (const filename of SYNC_DATA_FILES) {
      const raw = await fs.readFile(path.join(dir, filename), "utf8");
      assert.doesNotMatch(raw, /<<<<<<<|=======|>>>>>>>/);
      assert.ok(Array.isArray(JSON.parse(raw)));
    }
  }

  // 7. Verify debounced local change auto-sync on MacBook automatically pushes to bare remote!
  const syncedAfterDebounce = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for debounced macSync push")),
      5000,
    );
    const onStatus = (st) => {
      if (st.state === "synced" && st.lastReason?.startsWith("store:")) {
        clearTimeout(timer);
        macSync.off("status", onStatus);
        resolve(st);
      }
    };
    macSync.on("status", onStatus);
  });

  await macStore.completeNote(1, { autoPull: "off" });
  await syncedAfterDebounce;

  await winOnlineSync.syncNow({ reason: "verify_debounced_push" });
  const winAfterAuto = await winStore.listNotes();
  assert.equal(winAfterAuto.count, 2);

  // 8. Verify automatic network recovery watcher: offline -> network restored -> auto-pushes without manual trigger!
  let networkOnline = false;
  const recoverySync = new FocusSyncManager({
    store: winStore,
    projectRoot: PROJECT_ROOT,
    offlineProbeMs: 60,
    probeConnectivity: async () => networkOnline,
  });
  await recoverySync.start();
  t.after(() => recoverySync.stop());

  // Point temporarily at missing path to force offline state while adding an offline note
  await winStore.addNote({ title: "断网重连自动恢复便签" });
  recoverySync.config.remoteUrl = path.join(root, "unplugged-router.git");
  recoverySync._repoInitializedKey = null;
  await recoverySync._ensureIsolatedGitRepoInitialized();
  const offlineAttempt = await recoverySync.syncNow({ reason: "wifi_down" });
  assert.equal(offlineAttempt.offline, true);

  const recoveredPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for automatic network_recovered sync")),
      5000,
    );
    const onStatus = (st) => {
      if (st.state === "synced" && st.lastReason === "network_recovered") {
        clearTimeout(timer);
        recoverySync.off("status", onStatus);
        resolve(st);
      }
    };
    recoverySync.on("status", onStatus);
  });

  // Restore remote URL & simulate Wi-Fi coming back online
  recoverySync.config.remoteUrl = bareRemote;
  recoverySync._repoInitializedKey = null;
  await recoverySync._ensureIsolatedGitRepoInitialized();
  networkOnline = true;
  await recoveredPromise;

  // MacBook pulls the automatically recovered note!
  await macSync.syncNow({ reason: "mac_check_recovery" });
  const macAfterRecovery = await macStore.listNotes();
  assert.equal(macAfterRecovery.count, 3);
  assert.ok(
    macAfterRecovery.notes.some((n) => n.title === "断网重连自动恢复便签"),
  );

  // 9. Verify CLI `sync status` output
  const statusCli = await runCli(["--port", String(macPort), "sync", "status"]);
  assert.equal(statusCli.code, 0);
  assert.match(statusCli.stdout, /已同步/);

  await recoverySync.stop();
  await winOnlineSync.stop();
});

test("merge engine: duplicate-title offline projects unify cleanly, >4 active bays gently archive overflow, and daily dates merge with completion priority", () => {
  const local = {
    notes: [
      {
        id: "note_p1",
        taskId: "note_p1",
        slot: 1,
        title: "本地步骤",
        projectId: "proj_local_same",
        pocketId: "pock_local_same",
        createdAt: "2026-12-26T09:00:00.000Z",
        updatedAt: "2026-12-26T09:00:00.000Z",
      },
    ],
    drawer: [],
    history: [],
    projects: [
      {
        id: "proj_local_same",
        title: "年度复盘",
        color: "sage",
        status: "active",
        createdAt: "2026-12-26T08:00:00.000Z",
        updatedAt: "2026-12-26T08:00:00.000Z",
        pockets: [
          {
            id: "pock_local_same",
            title: "数据收集",
            createdAt: "2026-12-26T08:05:00.000Z",
          },
        ],
      },
      {
        id: "proj_2",
        title: "主线二",
        color: "cream",
        status: "active",
        createdAt: "2026-12-26T08:10:00.000Z",
        updatedAt: "2026-12-26T08:10:00.000Z",
        pockets: [],
      },
      {
        id: "proj_3",
        title: "主线三",
        color: "apricot",
        status: "active",
        createdAt: "2026-12-26T08:20:00.000Z",
        updatedAt: "2026-12-26T08:20:00.000Z",
        pockets: [],
      },
    ],
    daily: [
      {
        id: "daily_1",
        title: "晨间阅读",
        createdAt: "2026-12-20T08:00:00.000Z",
        completedDates: ["2026-12-25"],
        skippedDates: ["2026-12-26"],
      },
    ],
  };

  const remote = {
    notes: [],
    drawer: [
      {
        id: "drawer_p2",
        taskId: "drawer_p2",
        title: "远端步骤",
        projectId: "proj_remote_same",
        pocketId: "pock_remote_same",
        parkedAt: "2026-12-26T09:10:00.000Z",
        updatedAt: "2026-12-26T09:10:00.000Z",
      },
    ],
    history: [],
    projects: [
      {
        id: "proj_remote_same",
        title: "年度复盘",
        color: "sage",
        status: "active",
        createdAt: "2026-12-26T08:30:00.000Z",
        updatedAt: "2026-12-26T08:30:00.000Z",
        pockets: [
          {
            id: "pock_remote_same",
            title: "数据收集",
            createdAt: "2026-12-26T08:35:00.000Z",
          },
        ],
      },
      {
        id: "proj_4",
        title: "主线四",
        color: "sage",
        status: "active",
        createdAt: "2026-12-26T08:40:00.000Z",
        updatedAt: "2026-12-26T08:40:00.000Z",
        pockets: [],
      },
      {
        id: "proj_5",
        title: "主线五",
        color: "cream",
        status: "active",
        createdAt: "2026-12-26T08:50:00.000Z",
        updatedAt: "2026-12-26T08:50:00.000Z",
        pockets: [],
      },
    ],
    daily: [
      {
        id: "daily_1",
        title: "晨间阅读",
        createdAt: "2026-12-20T08:00:00.000Z",
        completedDates: ["2026-12-26"], // Completed on remote beats skipped on local!
        skippedDates: [],
      },
    ],
  };

  const merged = mergeFocusData({ base: null, local, remote });

  // Same-title offline projects unified -> 5 distinct projects total, max 4 active + 1 gently archived
  assert.equal(merged.data.projects.length, 5);
  const activeCount = merged.data.projects.filter(
    (p) => p.status === "active",
  ).length;
  assert.equal(activeCount, 4);

  // Both tasks now point to the unified project & pocket ID!
  assert.equal(
    merged.data.notes[0].projectId,
    merged.data.drawer[0].projectId,
  );
  assert.equal(
    merged.data.notes[0].pocketId,
    merged.data.drawer[0].pocketId,
  );

  // Daily date 2026-12-26 resolved to completed (done beats skipped)
  assert.deepEqual(merged.data.daily[0].completedDates, [
    "2026-12-25",
    "2026-12-26",
  ]);
  assert.deepEqual(merged.data.daily[0].skippedDates, []);
});
