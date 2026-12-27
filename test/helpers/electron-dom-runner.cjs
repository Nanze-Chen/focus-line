"use strict";

/**
 * Hidden BrowserWindow runner for deterministic renderer DOM integration tests.
 * Uses an isolated --user-data-dir passed by the parent test process so it
 * never touches the user's live Focus-Line instance or single-instance lock.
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
  process.stdout.write(`__FOCUS_TEST_RESULT__${JSON.stringify(result)}\n`);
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

  // Wait until initial bootstrap populated projects into the renderer
  await waitFor(
    () => document.getElementById("drawer-trigger"),
    4000,
    "drawer-trigger",
  );

  // Open the 5-bay Card-Deck case ("主线木匣")
  const drawerTrigger = document.getElementById("drawer-trigger");
  drawerTrigger.click();

  const projectId = scenario.projectId;
  const baySelector = `[data-bay-key="${projectId}"]`;

  await waitFor(
    () => document.querySelector(`${baySelector} .bay-add-pocket-btn`),
    4000,
    "+ 牌袋 button in 0-pocket project bay",
  );
  // Let openDrawer()'s background refreshDrawer/refreshProjects settle
  await sleep(120);

  const getBay = () => document.querySelector(baySelector);
  const getAddBtn = () =>
    document.querySelector(`${baySelector} .bay-add-pocket-btn`);

  if (scenario.move) {
    const { rope, spare, foreignProject } = scenario.move;
    const item = id => getBay().querySelector(`[data-drag-item="${id}"]`);
    const named = () => getBay().querySelector(".card-pocket:not(.card-pocket--unassigned)");
    const visible = id => {
      const card = item(id);
      if (!card || !card.draggable) return false;
      const rect = card.getBoundingClientRect();
      const area = getBay().getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top >= area.top && rect.bottom <= area.bottom;
    };
    const before = getBay().innerText.includes(rope.title);
    getAddBtn().click();
    await nextFrame();
    const during = getBay().innerText.includes(rope.title);
    const input = getBay().querySelector(".pocket-create-input");
    input.value = "折纸";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.form.requestSubmit();
    await waitFor(() => named() && item(rope.id), 4000, "unassigned rope card after new pocket");
    await sleep(300);
    const after = visible(rope.id);
    const drag = (card, target) => {
      const dataTransfer = new DataTransfer();
      const dispatch = (node, name) => node.dispatchEvent(new DragEvent(name, {
        dataTransfer, bubbles:true, cancelable:true,
      }));
      dispatch(card, "dragstart");
      dispatch(target, "dragover");
      const accepted = !dispatch(target, "drop");
      dispatch(card, "dragend");
      return accepted;
    };
    const foreign = document.querySelector(`[data-bay-key="${foreignProject}"] .card-pocket:not(.card-pocket--unassigned)`);
    drag(item(rope.id), foreign);
    await sleep(100);
    const stayed = !!item(rope.id)?.closest(".card-pocket--unassigned");
    drag(item(rope.id), named());
    await waitFor(() => named()?.contains(item(rope.id)), 4000, "move rope note");
    const stable = item(rope.id).innerText.includes(rope.title);
    const card = document.querySelector(`[data-drag-item="${spare.id}"]`);
    drag(card, document.querySelector(`[data-bay-key="${foreignProject}"] .card-pocket:not(.card-pocket--unassigned)`));
    await waitFor(() => document.querySelector(`[data-bay-key="${foreignProject}"] .card-pocket:not(.card-pocket--unassigned) [data-drag-item="${spare.id}"]`),
      4000, "move queued card");
    return { before, during, after, stayed, stable };
  }

  // Step 1: Click "+ 牌袋" on a project that currently has 0 pockets
  getAddBtn().click();
  await nextFrame();
  await nextFrame();

  const formAfterFirstClick = getBay()?.querySelector(".pocket-create-form");
  const inputAfterFirstClick = getBay()?.querySelector(".pocket-create-input");
  const step1 = {
    hasForm: Boolean(formAfterFirstClick),
    hasInput: Boolean(inputAfterFirstClick),
    isInputFocused:
      Boolean(inputAfterFirstClick) &&
      document.activeElement === inputAfterFirstClick,
    ariaExpanded: getAddBtn()?.getAttribute("aria-expanded") || null,
    snapshot: window.__focusLineGetUiSnapshot?.() || null,
  };

  if (!formAfterFirstClick || !inputAfterFirstClick) {
    return { ok: false, failedAt: "step1_open_on_zero_pocket_bay", step1 };
  }

  // Step 2: Clicking "+ 牌袋" again while draft is empty toggles the inline form closed
  getAddBtn().click();
  await nextFrame();
  const step2 = {
    hasFormAfterEmptyToggle: Boolean(
      getBay()?.querySelector(".pocket-create-form"),
    ),
    ariaExpanded: getAddBtn()?.getAttribute("aria-expanded") || null,
    creatingPocketProjectId:
      window.__focusLineGetUiSnapshot?.()?.creatingPocketProjectId ?? null,
  };

  // Step 2b: In a 0-pocket bay with an unassigned card, clicking "袋" offers "+ 添牌袋" which opens the form
  const moveToggleBtn = getBay()?.querySelector("[data-toggle-move]");
  let moveTrayOpenedPocketForm = false;
  if (moveToggleBtn) {
    moveToggleBtn.click();
    await nextFrame();
    const trayAddPocketBtn = getBay()?.querySelector(
      ".pocket-move-tray [data-open-pocket-create]",
    );
    if (trayAddPocketBtn) {
      trayAddPocketBtn.click();
      await nextFrame();
      moveTrayOpenedPocketForm = Boolean(
        getBay()?.querySelector(".pocket-create-form"),
      );
      // Close via cancel button "×" before Step 3
      getBay()?.querySelector("[data-cancel-pocket-create]")?.click();
      await nextFrame();
    }
  }

  // Step 3: Re-open "+ 牌袋", type "改简历", click "+ 牌袋" again -> draft must be preserved!
  getAddBtn().click();
  await nextFrame();
  const input3 = getBay()?.querySelector(".pocket-create-input");
  input3.value = "改简历";
  input3.dispatchEvent(new Event("input", { bubbles: true }));
  getAddBtn().click();
  await nextFrame();

  const inputAfterDraftClick = getBay()?.querySelector(".pocket-create-input");
  const step3 = {
    hasFormWithDraft: Boolean(inputAfterDraftClick),
    preservedValue: inputAfterDraftClick?.value ?? null,
    isInputFocused:
      Boolean(inputAfterDraftClick) &&
      document.activeElement === inputAfterDraftClick,
  };

  // Step 4: Submit the pocket creation form ("改简历")
  const formToSubmit = getBay()?.querySelector(".pocket-create-form");
  formToSubmit.dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  );

  await waitFor(
    () =>
      getBay()?.querySelectorAll(".card-pocket:not(.card-pocket--unassigned)")
        .length === 1,
    4000,
    "first created card-pocket in rail",
  );
  // The SSE update can render the pocket before the submit handler finishes
  // refreshing the drawer. Wait for its success announcement before reopening.
  await waitFor(
    () => document.getElementById("sr-status")?.textContent.includes("改简历"),
    4000,
    "first pocket creation confirmation",
  );

  const pocketTitlesAfterFirstSubmit = Array.from(
    getBay().querySelectorAll(".card-pocket .pocket-title"),
  ).map((el) => el.textContent.trim());

  // Step 5: Click "+ 牌袋" again to add a 2nd pocket -> input must NOT contain stale "改简历"
  getAddBtn().click();
  await nextFrame();
  await nextFrame();

  const secondInput = getBay()?.querySelector(".pocket-create-input");
  const step5 = {
    hasSecondForm: Boolean(secondInput),
    secondInputInitialValue: secondInput?.value ?? null,
  };

  secondInput.value = "找公司";
  secondInput.dispatchEvent(new Event("input", { bubbles: true }));
  getBay()
    .querySelector(".pocket-create-form")
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

  await waitFor(
    () =>
      getBay()?.querySelectorAll(".card-pocket:not(.card-pocket--unassigned)")
        .length === 2,
    4000,
    "second created card-pocket in rail",
  );

  const pocketTitlesAfterSecondSubmit = Array.from(
    getBay().querySelectorAll(".card-pocket .pocket-title"),
  ).map((el) => el.textContent.trim());

  return {
    ok: true,
    step1,
    step2,
    moveTrayOpenedPocketForm,
    step3,
    pocketTitlesAfterFirstSubmit,
    step5,
    pocketTitlesAfterSecondSubmit,
    bridgeCalls: window.focusLineBridge?.__getCalls?.() || null,
  };
}

run().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
