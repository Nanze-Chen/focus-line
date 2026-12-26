"use strict";

/**
 * Hidden BrowserWindow runner for testing bay quick-input forms:
 * - rightmost 散笺 bay ("＋ 散笺 · 回车收入…")
 * - left project bays ("＋ 下一步 · 回车收入…")
 * Covers focus/bridge calls, typing, Chinese IME Enter (active composition +
 * synchronous compositionend->Enter quirk + real Enter submit), and clicking
 * the right-side "↵" (.bay-form-submit) button.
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
    height: 720,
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
  process.stdout.write(`__FOCUS_BAY_TEST_RESULT__${JSON.stringify(result)}\n`);
  win.destroy();
  app.quit();
}

async function clientScenario(scenario) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextFrame = () =>
    new Promise((resolve) => window.requestAnimationFrame(() => resolve()));

  async function waitFor(predicate, timeoutMs = 4000, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await sleep(25);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  await waitFor(
    () => document.getElementById("drawer-trigger"),
    4000,
    "drawer-trigger",
  );

  // Open 主线木匣
  document.getElementById("drawer-trigger").click();

  const projectId = scenario.projectId;
  await waitFor(
    () =>
      document.querySelector('[data-bay-key="loose"] .bay-input') &&
      document.querySelector(`[data-bay-key="${projectId}"] .bay-input`),
    4000,
    "loose and project bay inputs",
  );
  await sleep(120);

  const getLooseBay = () => document.querySelector('[data-bay-key="loose"]');
  const getProjectBay = () =>
    document.querySelector(`[data-bay-key="${projectId}"]`);

  // SSE can display a card before submitBayForm clears and refocuses the input.
  // Its success announcement runs after the final refresh and focus callback.
  const waitForSubmission = (title) =>
    waitFor(
      () => document.getElementById("sr-status")?.textContent.includes(`「${title}」`),
      4000,
      `submission confirmation for ${title}`,
    );

  // 1) Empty loose bay CTA button ("写一张散笺") focuses the loose .bay-input
  const emptyLooseBtn = getLooseBay()?.querySelector(
    '[data-bay-focus-input="loose"]',
  );
  if (emptyLooseBtn) {
    emptyLooseBtn.click();
    await nextFrame();
  }
  let looseInput = getLooseBay()?.querySelector(".bay-input");
  const focusViaEmptyBtn =
    Boolean(looseInput) && document.activeElement === looseInput;

  // Also test clicking the .bay-form container itself focuses .bay-input
  looseInput.blur();
  getLooseBay()?.querySelector(".bay-form")?.click();
  await nextFrame();
  looseInput = getLooseBay()?.querySelector(".bay-input");
  const focusViaFormClick =
    Boolean(looseInput) && document.activeElement === looseInput;

  // 2) Chinese IME composition + Enter on loose bay input:
  //    2a) Active IME composition (isComposing: true / keyCode: 229) must NOT submit
  looseInput.focus();
  looseInput.dispatchEvent(
    new CompositionEvent("compositionstart", { bubbles: true, data: "hunyuan" }),
  );
  looseInput.value = "混元 ";
  looseInput.dispatchEvent(new Event("input", { bubbles: true }));
  looseInput.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await sleep(60);
  const cardsDuringIme = getLooseBay()?.querySelectorAll(".deck-top-card").length || 0;

  //    2b) Quirky Windows IME order: compositionend fires synchronously right
  //        before keydown(Enter, isComposing:false) in the same turn to commit "harness"
  looseInput.value = "混元 harness";
  looseInput.dispatchEvent(new Event("input", { bubbles: true }));
  looseInput.dispatchEvent(
    new CompositionEvent("compositionend", { bubbles: true, data: "harness" }),
  );
  const quirkEnterEvent = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    isComposing: false,
    bubbles: true,
    cancelable: true,
  });
  looseInput.dispatchEvent(quirkEnterEvent);
  await sleep(60);
  const cardsAfterImeCommitEnter =
    getLooseBay()?.querySelectorAll(".deck-top-card").length || 0;
  const valueKeptAfterImeCommit =
    getLooseBay()?.querySelector(".bay-input")?.value || "";

  //    2c) Finish typing Chinese and press real Enter -> MUST submit into 散笺!
  looseInput = getLooseBay()?.querySelector(".bay-input");
  looseInput.value = "混元 harness 接入基座";
  looseInput.dispatchEvent(new Event("input", { bubbles: true }));
  looseInput.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }),
  );

  await waitFor(
    () =>
      getLooseBay()
        ?.querySelector(".deck-top-card .deck-card-title")
        ?.textContent?.trim() === "混元 harness 接入基座",
    4000,
    "first loose card added via Enter key",
  );
  await waitForSubmission("混元 harness 接入基座");

  const looseInputAfterEnter = getLooseBay()?.querySelector(".bay-input");
  const looseClearedAfterEnter = looseInputAfterEnter?.value === "";
  const looseRefocusedAfterEnter =
    document.activeElement === looseInputAfterEnter;

  // 3) Submit second loose item by clicking the right-side "↵" (.bay-form-submit) button
  looseInputAfterEnter.value = "构建参数表配置器";
  looseInputAfterEnter.dispatchEvent(new Event("input", { bubbles: true }));
  getLooseBay()?.querySelector(".bay-form-submit")?.click();

  await waitFor(
    () =>
      getLooseBay()
        ?.querySelector(".deck-peek-card .deck-peek-title")
        ?.textContent?.trim() === "构建参数表配置器",
    4000,
    "second loose card added via clicking ↵ submit button",
  );
  await waitForSubmission("构建参数表配置器");
  const looseClearedAfterClick =
    getLooseBay()?.querySelector(".bay-input")?.value === "";

  // 4) Left project bay ("＋ 下一步 · 回车收入…"): verify IME guard, Enter submit, and ↵ button click
  let projInput = getProjectBay()?.querySelector(".bay-input");
  projInput.focus();
  projInput.dispatchEvent(
    new CompositionEvent("compositionstart", { bubbles: true, data: "tapd" }),
  );
  projInput.value = "tapd";
  projInput.dispatchEvent(new Event("input", { bubbles: true }));
  projInput.dispatchEvent(
    new CompositionEvent("compositionend", { bubbles: true, data: "tapd" }),
  );
  projInput.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }),
  );
  await sleep(60);
  const projPrematureCards =
    getProjectBay()?.querySelectorAll(".deck-top-card").length || 0;

  projInput = getProjectBay()?.querySelector(".bay-input");
  projInput.value = "tapd流水线联调";
  projInput.dispatchEvent(new Event("input", { bubbles: true }));
  projInput.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }),
  );

  await waitFor(
    () =>
      getProjectBay()
        ?.querySelector(".deck-top-card .deck-card-title")
        ?.textContent?.trim() === "tapd流水线联调",
    4000,
    "first project step added via Enter",
  );
  await waitForSubmission("tapd流水线联调");

  projInput = getProjectBay()?.querySelector(".bay-input");
  projInput.value = "补充回归验收";
  projInput.dispatchEvent(new Event("input", { bubbles: true }));
  getProjectBay()?.querySelector(".bay-form-submit")?.click();

  await waitFor(
    () =>
      getProjectBay()
        ?.querySelector(".deck-peek-card .deck-peek-title")
        ?.textContent?.trim() === "补充回归验收",
    4000,
    "second project step added via clicking ↵ submit button",
  );
  await waitForSubmission("补充回归验收");

  return {
    ok: true,
    focusViaEmptyBtn,
    focusViaFormClick,
    cardsDuringIme,
    cardsAfterImeCommitEnter,
    valueKeptAfterImeCommit,
    looseClearedAfterEnter,
    looseRefocusedAfterEnter,
    looseClearedAfterClick,
    projPrematureCards,
    bridgeCalls: window.focusLineBridge?.__getCalls?.() || null,
  };
}

run().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
