"use strict";

/**
 * Hidden BrowserWindow runner for testing the two core UX pain-point fixes:
 * 1) Smart empty-clip completion & recommendations + corner auto-pull switch
 *    ("留空自己挑" default vs "自动接同主线" + 1-click "放回留空").
 * 2) Direct 1-click completion inside the wooden case (pocket cards & loose
 *    slips) without touching the clothesline + 3-second bottom undo toast.
 */

const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const targetUrl = process.env.FOCUS_TEST_URL;
const scenarioJson = process.env.FOCUS_TEST_SCENARIO || "{}";
const useMockBridge = process.env.FOCUS_TEST_MOCK_BRIDGE === "1";

if (!targetUrl) {
  process.stderr.write("Missing FOCUS_TEST_URL\n");
  process.exit(2);
}

app.disableHardwareAcceleration();

async function run() {
  await app.whenReady();

  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
  if (useMockBridge) {
    webPreferences.preload = path.join(__dirname, "electron-mock-preload.cjs");
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 760,
    show: false,
    webPreferences,
  });

  const consoleErrors = [];
  win.webContents.on("console-message", (_event, level, message) => {
    if (level >= 3) {
      consoleErrors.push(message);
    }
  });
  win.webContents.on("page-error", (err) => {
    consoleErrors.push(String(err?.stack || err));
  });

  await win.loadURL(targetUrl);

  const scenario = JSON.parse(scenarioJson);
  const result = await win.webContents.executeJavaScript(
    `(${clientScenario.toString()})(${JSON.stringify(scenario)})`,
    true,
  );

  result.consoleErrors = consoleErrors;
  process.stdout.write(
    `__FOCUS_COMPLETION_TEST_RESULT__${JSON.stringify(result)}\n`,
  );
  win.destroy();
  app.quit();
}

async function clientScenario(scenario) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate, timeoutMs = 5000, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await sleep(25);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  await waitFor(
    () =>
      document.querySelector('.slot[data-slot="1"] .note') &&
      document.querySelector('.slot[data-slot="2"] .note'),
    5000,
    "initial notes mounted on slots 1 and 2",
  );

  // Verify default auto-pull mode is "off" ("留空自己挑")
  const initialSnap = window.__focusLineGetUiSnapshot();
  const defaultAutoPullMode = initialSnap.autoPullMode;

  // -------------------------------------------------------------------------
  // Pain Point 1A: Complete slot 1 in default "off" mode -> slot 1 turns into
  // an empty clip with 3 ranked recommendations (never force-pulls stale debt!)
  // -------------------------------------------------------------------------
  const slot1CompleteBtn = document.querySelector(
    '.slot[data-slot="1"] .note [data-action="complete"]',
  );
  slot1CompleteBtn.click();

  const ghostWithPicks = await waitFor(
    () =>
      document.querySelector(
        '.slot[data-slot="1"] .ghost-slot--with-picks',
      ),
    5000,
    "slot 1 empty clip with recommendations",
  );

  const pickButtons = Array.from(
    ghostWithPicks.querySelectorAll("[data-ghost-pull]"),
  );
  const pickTitles = pickButtons.map((btn) =>
    btn.querySelector(".ghost-pick-title")?.textContent?.trim(),
  );
  const firstPickHasUnlockedBadge = Boolean(
    pickButtons[0]?.classList.contains("is-unlocked") &&
      pickButtons[0]?.querySelector(".ghost-pick-tag"),
  );
  const hasComposeEntry = Boolean(
    ghostWithPicks.querySelector('[data-ghost-compose="1"]'),
  );
  const hasOpenDrawerEntry = Boolean(
    ghostWithPicks.querySelector('[data-ghost-open-drawer="1"]'),
  );

  // Click the 2nd recommendation ("同袋下一步：发内测包") -> hangs directly into slot 1!
  pickButtons[1].click();

  const hungNoteTitleOnSlot1 = await waitFor(() => {
    const title = document
      .querySelector('.slot[data-slot="1"] .note .note-title')
      ?.textContent?.trim();
    return title === "同袋下一步：发内测包" ? title : null;
  }, 5000, "clicked recommendation hung onto slot 1");

  // -------------------------------------------------------------------------
  // Pain Point 2: Open wooden case -> direct complete pocket item & loose slip
  // + 3-second undo toast (without disturbing slots 1 & 2!)
  // -------------------------------------------------------------------------
  document.getElementById("drawer-trigger").click();
  await waitFor(
    () =>
      document.getElementById("holding-drawer")?.classList.contains("is-open") &&
      document.querySelector(
        `[data-bay-key="${scenario.projAId}"] .pocket-top-card`,
      ) &&
      document.querySelector('[data-bay-key="loose"] .deck-top-card'),
    5000,
    "wooden case opened with pocket card and loose card",
  );

  // 2A) Direct complete the loose slip top card ("陈年老账散笺") and THEN undo it!
  const looseDirectDoneBtn = document.querySelector(
    `[data-drawer-complete="${scenario.oldLooseId}"]`,
  );
  looseDirectDoneBtn.click();

  await waitFor(() => {
    const undoBar = document.getElementById("case-undo-bar");
    return undoBar && !undoBar.hidden && undoBar.classList.contains("is-visible");
  }, 4000, "case undo bar visible after loose direct complete");

  const undoBarText1 =
    document.getElementById("case-undo-text")?.textContent?.trim() || "";
  const looseTopDuringUndoWindow = document
    .querySelector('[data-bay-key="loose"] .deck-top-card .deck-card-title')
    ?.textContent?.trim();

  // Click Undo within 3s -> restores "陈年老账散笺" right back to top of loose bay!
  document.getElementById("case-undo-btn").click();
  const looseRestoredAfterUndo = await waitFor(() => {
    const title = document
      .querySelector('[data-bay-key="loose"] .deck-top-card .deck-card-title')
      ?.textContent?.trim();
    return title === "陈年老账散笺" ? title : null;
  }, 4000, "loose slip restored to original top spot after undo");

  // 2B) Direct complete a pocket card ("刚解锁的写评测报告") and keep it completed!
  const pocketDirectDoneBtn = document.querySelector(
    `[data-drawer-complete="${scenario.unlockedPocketItemId}"]`,
  );
  pocketDirectDoneBtn.click();

  await waitFor(
    () =>
      !document.querySelector(
        `[data-drawer-complete="${scenario.unlockedPocketItemId}"]`,
      ),
    4000,
    "pocket card removed after direct completion",
  );

  // Ensure clothesline notes on slots 1 & 2 were NOT touched at all!
  const ropeTitlesAfterDirectDone = [1, 2].map((s) =>
    document
      .querySelector(`.slot[data-slot="${s}"] .note .note-title`)
      ?.textContent?.trim(),
  );

  // -------------------------------------------------------------------------
  // Pain Point 1B: Switch corner toggle to "自动接同主线", close drawer,
  // complete slot 1 -> auto-pulls same-project step + shows "放回留空" button!
  // -------------------------------------------------------------------------
  const sameProjToggleBtn = document.querySelector(
    '#auto-pull-switch [data-auto-pull-mode="same-project"]',
  );
  sameProjToggleBtn.click();
  const savedAutoPullPref = window.localStorage.getItem(
    "focus-line:auto-pull-mode",
  );

  document.getElementById("drawer-close").click();
  await sleep(80);

  document
    .querySelector('.slot[data-slot="1"] .note [data-action="complete"]')
    .click();

  const autoPulledSameProjTitle = await waitFor(() => {
    const title = document
      .querySelector('.slot[data-slot="1"] .note .note-title')
      ?.textContent?.trim();
    return title === "同主线收尾：整理归档" ? title : null;
  }, 5000, "auto-pulled same-project step onto slot 1");

  const reminderActionBtn = await waitFor(() => {
    const btn = document.getElementById("reminder-action");
    return btn && !btn.hidden ? btn : null;
  }, 4000, "放回留空 button on reminder pill");
  const reminderActionLabel = reminderActionBtn.textContent.trim();

  // Click "放回留空" -> parks note back into drawer and leaves slot 1 as an empty clip!
  reminderActionBtn.click();
  const parkedBackToEmptyClip = await waitFor(
    () =>
      Boolean(
        document.querySelector(
          '.slot[data-slot="1"] .ghost-slot--with-picks',
        ),
      ),
    5000,
    "slot 1 returned to empty clip after clicking 放回留空",
  );

  return {
    ok: true,
    defaultAutoPullMode,
    pickTitles,
    firstPickHasUnlockedBadge,
    hasComposeEntry,
    hasOpenDrawerEntry,
    hungNoteTitleOnSlot1,
    undoBarText1,
    looseTopDuringUndoWindow,
    looseRestoredAfterUndo,
    ropeTitlesAfterDirectDone,
    savedAutoPullPref,
    autoPulledSameProjTitle,
    reminderActionLabel,
    parkedBackToEmptyClip,
  };
}

run().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
