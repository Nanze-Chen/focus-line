"use strict";

/**
 * Focus-Line renderer.
 *
 * One self-contained vanilla ES2022 script draws the braided hemp line, hangs
 * three washi notes from hand-drawn wooden pegs, and runs the tiny spring /
 * pendulum simulation that makes the whole scene feel physically suspended.
 *
 * The exact same file renders:
 *  - the transparent Electron overlay at /?mode=overlay
 *  - the browser preview studio at /preview (and /)
 *  - the local-file fallback opened by Electron if the HTTP server is busy
 */

(() => {
  const bridge =
    window.focusLineBridge && window.focusLineBridge.isElectron === true
      ? window.focusLineBridge
      : null;
  const isElectron = Boolean(bridge);

  const app = document.getElementById("app");
  const stage = document.getElementById("clothesline-stage");
  const ropeSvg = document.getElementById("rope-svg");
  const ropeShadow = document.getElementById("rope-shadow");
  const ropeBase = document.getElementById("rope-base");
  const ropeBraid = document.getElementById("rope-braid");
  const ropeGrip = document.getElementById("rope-grip");
  let dragPointer = null;
  const eyeletsRoot = document.getElementById("eyelets");
  const slotsRoot = document.getElementById("slots");
  const topHandle = document.getElementById("top-handle");
  const pill = document.getElementById("reminder-pill");
  const pillMain = document.getElementById("reminder-main");
  const pillSub = document.getElementById("reminder-sub");
  const reminderAction = document.getElementById("reminder-action");
  const srStatus = document.getElementById("sr-status");
  const previewBar = document.getElementById("preview-bar");
  const toggleButton = document.getElementById("btn-toggle");
  const mossButton = document.getElementById("btn-moss");
  const agyButton = document.getElementById("btn-agy");
  const fullButton = document.getElementById("btn-full");
  const refreshButton = document.getElementById("btn-refresh");
  const drawerAddButton = document.getElementById("btn-drawer-add");
  const projectSliceButton = document.getElementById("btn-project-slice");
  const drawerTrigger = document.getElementById("drawer-trigger");
  const drawerBadge = document.getElementById("drawer-badge");
  const holdingDrawer = document.getElementById("holding-drawer");
  const drawerClose = document.getElementById("drawer-close");
  const drawerLip = document.getElementById("drawer-lip");
  const drawerBackdrop = document.getElementById("drawer-backdrop");
  const drawerMeta = document.getElementById("drawer-meta");
  const deckBays = document.getElementById("deck-bays");
  const autoPullSwitch = document.getElementById("auto-pull-switch");
  const caseUndoBar = document.getElementById("case-undo-bar");
  const caseUndoText = document.getElementById("case-undo-text");
  const caseUndoBtn = document.getElementById("case-undo-btn");
  const dailyTrigger = document.getElementById("daily-trigger");
  const dailyBadge = document.getElementById("daily-badge");
  const dailyDrawer = document.getElementById("daily-drawer");
  const dailyClose = document.getElementById("daily-close");
  const dailyLip = document.getElementById("daily-lip");
  const dailyMeta = document.getElementById("daily-meta");
  const dailyForm = document.getElementById("daily-form");
  const dailyList = document.getElementById("daily-list");
  const dailyEmpty = document.getElementById("daily-empty");
  const dailyOpenButton = document.getElementById("btn-daily-open");
  const inspector = document.getElementById("inspector");
  const inspectorTitle = document.getElementById("inspector-title");
  const inspectorSpoken = document.getElementById("inspector-spoken");
  const inspectorAgent = document.getElementById("inspector-agent");
  const inspectorJson = document.getElementById("inspector-json");
  const inspectorDetails = document.getElementById("inspector-details");
  const inspectorClose = document.getElementById("inspector-close");

  if (!app || !stage || !slotsRoot || !pill || !ropeSvg) return;

  const params = new URLSearchParams(window.location.search);
  const queryPort = Number.parseInt(params.get("apiPort") || "", 10);
  let configPort =
    Number.isInteger(queryPort) && queryPort > 0 ? queryPort : 17373;
  let apiBase = /^https?:$/.test(window.location.protocol)
    ? window.location.origin
    : `http://127.0.0.1:${configPort}`;

  const MAX_SLOTS = 3;
  const TOP_ANCHOR_Y = 6;
  const EDGE_ANCHOR = 48;
  const BASE_SAG = 26;
  const REMINDER_LIFETIME_MS = 4800;
  const reduceMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;

  const SLOT_CONFIG = [
    {
      slot: 1,
      t: 0.23,
      restTilt: -2.2,
      color: "cream",
    },
    {
      slot: 2,
      t: 0.5,
      restTilt: 0.6,
      color: "sage",
    },
    {
      slot: 3,
      t: 0.77,
      restTilt: 2.1,
      color: "apricot",
    },
  ];

  const VALID_COLORS = new Set(["cream", "sage", "apricot"]);
  const slotRecords = new Map();

  let model = {
    notes: [],
    count: 0,
    maxSlots: MAX_SLOTS,
    remainingSlots: MAX_SLOTS,
    isFull: false,
    canAdd: true,
  };

  let sceneWidth = 0;
  let lastFrameTime = 0;
  let rafId = 0;
  let destroyed = false;
  let overlayOpen = !isElectron;
  let overlayPinned = false;
  let showHandle = true;
  let isDrawerOpen = false;
  let drawerModel = { items: [], count: 0 };
  let projectsModel = {
    projects: [],
    activeCount: 0,
    needsNextStepCount: 0,
    maxProjectBays: 4,
    isBaysFull: false,
  };
  let expandedBayKey = null;
  let creatingBaySlot = null;
  let creatingBayColor = "sage";
  const expandedPocketKeys = new Set();
  const bayScrollPositions = new Map();
  let creatingPocketProjectId = null;
  let openPocketInputKey = null;
  let activeStampTarget = null;
  let activeMoveDrawerId = null;
  let activeMoveKind = "drawer";
  let pocketDrag = null;
  const movingItems = new Set();
  let activeResonanceKey = "";
  const bayDrafts = new Map();
  let focusedBayDraft = null;
  let isDailyOpen = false;
  let dailyModel = {
    dateKey: "",
    items: [],
    totalCount: 0,
    doneCount: 0,
    skippedCount: 0,
    settledCount: 0,
    pendingCount: 0,
    allSettled: false,
  };
  let lastDailyDateKey = "";
  let lastDailyRolloverCheckAt = 0;
  let composerSlot = null;
  let editingNoteId = null;
  let composerMode = "create";
  let quietSyncNoteId = null;
  let composerPosting = false;
  let lastInteractive = null;
  let reminderTimer = null;
  let currentReminderAction = null;
  let caseUndoTimer = null;
  let pendingDrawerUndo = null;
  let lastCompletionContext = null;
  // Explicitly empty clips should stay available for a manual choice.
  const keepEmptySlots = new Set();
  let nextWakeAt = Infinity;
  const AUTO_PULL_STORAGE_KEY = "focus-line:auto-pull-mode";
  const CASE_UNDO_DURATION_MS = 3200;
  let autoPullMode = (() => {
    try {
      const saved = window.localStorage?.getItem(AUTO_PULL_STORAGE_KEY);
      return saved === "same-project" ? "same-project" : "off";
    } catch {
      return "off";
    }
  })();
  let timestampTimer = null;
  let sse = null;
  let sseReconnectTimer = null;
  let sseAttempt = 0;
  let previewDwellTimer = null;
  let previewGraceTimer = null;
  let manualPreviewClosed = false;
  let previewHoverArmed = false;
  let preservedInputState = null;
  let sampleIndex = 0;
  let drawerSampleIndex = 0;
  let lastFullKey = "";
  let lastFullAt = 0;

  const physics = new Map();
  const timers = new Set();
  const spring = {
    value: BASE_SAG,
    velocity: 0,
    target: BASE_SAG,
  };

  // ---------------------------------------------------------------------------
  // Tiny utilities
  // ---------------------------------------------------------------------------

  function later(callback, delayMs) {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (!destroyed) callback();
    }, delayMs);
    timers.add(id);
    return id;
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      later(resolve, ms);
    });
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function announce(text) {
    if (!srStatus) return;
    srStatus.textContent = "";
    window.requestAnimationFrame(() => {
      if (!destroyed) srStatus.textContent = text;
    });
  }

  function parseEventData(event) {
    try {
      return event && event.data ? JSON.parse(event.data) : null;
    } catch {
      return null;
    }
  }

  function updateApiBase() {
    apiBase = /^https?:$/.test(window.location.protocol)
      ? window.location.origin
      : `http://127.0.0.1:${configPort}`;
  }

  function syncAutoPullSwitchUi() {
    if (!autoPullSwitch) return;
    for (const btn of autoPullSwitch.querySelectorAll("[data-auto-pull-mode]")) {
      const active = btn.dataset.autoPullMode === autoPullMode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function setAutoPullMode(nextMode, { announceChange = false } = {}) {
    const normalized = nextMode === "same-project" ? "same-project" : "off";
    autoPullMode = normalized;
    try {
      window.localStorage?.setItem(AUTO_PULL_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage write errors in private/sandboxed contexts.
    }
    syncAutoPullSwitchUi();
    if (announceChange) {
      announce(
        normalized === "same-project"
          ? "已切到「干完后：自动接同主线」，完成步骤后会自动挂上同一条主线的下一步。"
          : "已切到「干完后：留空自己挑」，完成便签后先留出空夹子并展示顺手推荐。",
      );
    }
  }

  function isDrawerItemWaiting(item) {
    if (!item || !item.resonance || item.resonance.role !== "awaits") {
      return false;
    }
    return item.resonanceStatus !== "unlocked";
  }

  function reservation(item) {
    return model.notes.find((note) => note.nextTaskId === (item.taskId || item.id));
  }

  function canChooseNext(item, note = null) {
    const owner = reservation(item);
    return (!owner || owner.id === note?.id) && !item.waitingForAgent &&
      !(Date.parse(item.deferredUntil) > Date.now()) && !isDrawerItemWaiting(item);
  }

  function deferButton(item) {
    return `<button type="button" data-defer-item="${escapeHtml(item.id)}"
      aria-label="今天先不做「${escapeHtml(item.title)}」" title="明天起再推荐">今天先不做</button>`;
  }

  function decorateDrawerPull(button, item) {
    const paused = item.waitingForAgent || Date.parse(item.deferredUntil) > Date.now();
    const owner = reservation(item);
    if (!paused && !owner) return;
    delete button.dataset.drawerPull;
    if (paused) {
      button.dataset.restoreItem = item.id;
      button.textContent = item.waitingForAgent ? "等 Agent · 恢复" : "暂缓 · 恢复";
      button.title = "恢复到纸匣候选，不会自动挂上";
    } else {
      button.disabled = true;
      button.textContent = `${pad(owner.slot)} 已预选`;
      button.title = `先到第 ${owner.slot} 张便签取消预选`;
    }
    button.setAttribute("aria-label", `${button.textContent}「${item.title}」`);
  }

  function updateNextControls(element, note) {
    const pick = element.querySelector('[data-action="pick-next"]');
    const choice = note.nextTaskId && drawerModel.items.find(
      (item) => (item.taskId || item.id) === note.nextTaskId,
    );
    pick.textContent = !note.nextTaskId ? "预选下一张"
      : choice && canChooseNext(choice, note) ? `下一张 · ${choice.title}` : "预选已失效";
    pick.title = !note.nextTaskId ? "选好后，完成这张便签就会自动接上"
      : `${pick.textContent}，点击更换或取消预选`;
    for (const button of element.querySelectorAll(".next-tools button:not(:first-child)")) {
      button.hidden = Boolean(note.dailyId);
    }
    const picker = element.querySelector(".next-picker");
    if (picker) renderNextPicker(picker, note);
  }

  function renderNextPicker(picker, note) {
    const choices = drawerModel.items.filter((item) => canChooseNext(item, note));
    const markup = `
      <div class="next-picker-head">
        <strong>完成后接上</strong>
        <button type="button" data-action="close-next">返回</button>
      </div>
      <div class="next-options">
        ${choices.map((item) => {
          const key = item.taskId || item.id;
          const chosen = key === note.nextTaskId;
          const context = [item.projectTitle, item.pocketTitle].filter(Boolean).join(" / ");
          return `<div class="next-option">
            <button type="button" data-action="choose-next" data-next-choice="${escapeHtml(key)}"
              aria-pressed="${chosen}" title="${escapeHtml([context, item.title].filter(Boolean).join(" · "))}">
              ${context ? `<small>${escapeHtml(context)}</small>` : ""}
              <span>${chosen ? "✓ " : ""}${escapeHtml(item.title)}</span>
            </button>
            ${deferButton(item)}
          </div>`;
        }).join("") || '<p>纸匣里暂时没有可接上的下一步。</p>'}
      </div>
      ${note.nextTaskId ? '<button type="button" data-action="choose-next" data-next-choice="">取消预选</button>' : ""}
    `;
    // Polls and SSE may arrive while scrolling or navigating by keyboard.
    if (picker.renderedChoices === markup) return;
    const scrollTop = picker.querySelector(".next-options")?.scrollTop || 0;
    const active = document.activeElement;
    const activeKey = picker.contains(active) ? JSON.stringify(active.dataset) : "";
    picker.renderedChoices = markup;
    picker.innerHTML = markup;
    picker.querySelector(".next-options").scrollTop = scrollTop;
    if (activeKey) {
      const buttons = [...picker.querySelectorAll("button")];
      const next = buttons.find((button) => JSON.stringify(button.dataset) === activeKey);
      (next || buttons[0]).focus({ preventScroll: true });
    }
  }

  function openNextPicker(element, note) {
    closeNextPicker();
    const picker = document.createElement("section");
    picker.className = "next-picker";
    picker.setAttribute("aria-label", "预选下一张");
    renderNextPicker(picker, note);
    element.querySelector('[data-action="pick-next"]').setAttribute("aria-expanded", "true");
    element.querySelector(".next-tools").inert = true;
    element.querySelector(".note-actions").inert = true;
    element.append(picker);
    picker.querySelector("button").focus({ preventScroll: true });
  }

  function closeNextPicker(restoreFocus = false) {
    const picker = slotsRoot.querySelector(".next-picker");
    if (!picker) return false;
    const element = picker.closest(".note");
    picker.remove();
    element.querySelector(".next-tools").inert = false;
    element.querySelector(".note-actions").inert = false;
    const opener = element.querySelector('[data-action="pick-next"]');
    opener.setAttribute("aria-expanded", "false");
    if (restoreFocus) opener.focus({ preventScroll: true });
    return true;
  }

  async function chooseNext(element, note, nextTaskId) {
    element.dataset.busy = "1";
    try {
      const result = await apiRequest(`/api/notes/${encodeURIComponent(note.id)}`, {
        method: "PATCH", body: { nextTaskId, expectedUpdatedAt: note.updatedAt },
      });
      if (!result.response.ok || !result.data.ok) throw new Error(result.data.error || "请重新选择");
      if (element.querySelector(".next-picker")) closeNextPicker(true);
      const message = nextTaskId ? "已预选，完成后自动接上" : "预选已取消";
      showCalmReminder(message, nextTaskId ? "随时可以更换下一张" : "将按当前补位设置继续");
      announce(message);
    } catch (error) {
      showCalmReminder("预选未保存", error.message);
      announce(error.message);
    } finally {
      await Promise.all([refreshNotes(), refreshDrawer()]);
      delete element.dataset.busy;
    }
  }

  async function setDrawerPause(button, id, pause) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await apiRequest(`/api/drawer/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: pause ? { deferToday: true } : { deferToday: false, waitingForAgent: false },
      });
      if (!result.response.ok || !result.data.ok) throw new Error(result.data.error || "请稍后重试");
      const message = pause ? "今天先不做，明天恢复推荐" : "已恢复到纸匣";
      showCalmReminder(message, pause ? "需要时可在纸匣提前恢复" : "可手动挂上或预选");
      announce(message);
    } catch (error) {
      showCalmReminder("纸匣未更新", error.message);
      announce(error.message);
    } finally {
      await Promise.all([refreshNotes(), refreshDrawer()]);
      button.disabled = false;
    }
  }

  function computeSuggestionsForSlot(slot, limit = 3) {
    const safeLimit = Math.max(0, Number(limit) || 0);
    const items = drawerModel.items || [];
    if (safeLimit === 0 || items.length === 0) return [];

    const readyItems = items.filter((item) => canChooseNext(item));
    if (readyItems.length === 0) return [];

    const context =
      lastCompletionContext &&
      (lastCompletionContext.slot === slot || !lastCompletionContext.slot)
        ? lastCompletionContext
        : null;
    const completedProjectId = context?.projectId || "";
    const completedPocketId = context?.pocketId || "";
    const unlockedIds = new Set(context?.unlockedIds || []);

    const picked = [];
    const seenIds = new Set();
    const tryPick = (candidate, suggestReason) => {
      if (!candidate || seenIds.has(candidate.id) || picked.length >= safeLimit) {
        return false;
      }
      seenIds.add(candidate.id);
      picked.push({ ...candidate, suggestReason });
      return true;
    };

    // 1. Just-unlocked resonance step.
    if (unlockedIds.size > 0) {
      const firstUnlocked =
        (completedProjectId &&
          readyItems.find(
            (item) =>
              unlockedIds.has(item.id) &&
              (item.projectId || "") === completedProjectId,
          )) ||
        readyItems.find((item) => unlockedIds.has(item.id));
      if (firstUnlocked) tryPick(firstUnlocked, "unlocked");
    }

    // 2. Same project (preferring same pocket first).
    if (completedProjectId && picked.length < safeLimit) {
      const samePocket = completedPocketId
        ? readyItems.find(
            (item) =>
              !seenIds.has(item.id) &&
              (item.projectId || "") === completedProjectId &&
              (item.pocketId || "") === completedPocketId,
          )
        : null;
      const sameProj =
        samePocket ||
        readyItems.find(
          (item) =>
            !seenIds.has(item.id) &&
            (item.projectId || "") === completedProjectId,
        );
      if (sameProj) tryPick(sameProj, "same-project");
    }

    // 3. First step of other active projects (preferring projects not currently on the rope).
    if (picked.length < safeLimit) {
      const onRopeProjectIds = new Set(
        (model.notes || []).map((note) => note.projectId).filter(Boolean),
      );
      const otherProjects = activeProjects()
        .filter((project) => project.id !== completedProjectId)
        .sort((a, b) => {
          const aOnRope = onRopeProjectIds.has(a.id) ? 1 : 0;
          const bOnRope = onRopeProjectIds.has(b.id) ? 1 : 0;
          return aOnRope - bOnRope;
        });
      for (const project of otherProjects) {
        if (picked.length >= safeLimit) break;
        const firstStep = readyItems.find(
          (item) => !seenIds.has(item.id) && item.projectId === project.id,
        );
        if (firstStep) tryPick(firstStep, "other-project");
      }
    }

    // 4. Most recent loose slip (reverse order: newest first, never oldest stale debt).
    const looseReversed = [];
    for (let cursor = readyItems.length - 1; cursor >= 0; cursor -= 1) {
      if (!readyItems[cursor].projectId) {
        looseReversed.push(readyItems[cursor]);
      }
    }
    if (picked.length < safeLimit && looseReversed.length > 0) {
      const newestLoose = looseReversed.find((item) => !seenIds.has(item.id));
      if (newestLoose) tryPick(newestLoose, "recent-loose");
    }

    // Backfill remaining slots up to limit if fewer tiers matched.
    if (picked.length < safeLimit && unlockedIds.size > 0) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        if (unlockedIds.has(item.id)) tryPick(item, "unlocked");
      }
    }
    if (picked.length < safeLimit && completedProjectId) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        if ((item.projectId || "") === completedProjectId) {
          tryPick(item, "same-project");
        }
      }
    }
    if (picked.length < safeLimit) {
      for (const item of looseReversed) {
        if (picked.length >= safeLimit) break;
        tryPick(item, "recent-loose");
      }
    }
    if (picked.length < safeLimit) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        tryPick(item, item.projectId ? "other-project" : "recent-loose");
      }
    }

    return picked;
  }

  // ---------------------------------------------------------------------------
  // Mode / fabric of the stage
  // ---------------------------------------------------------------------------

  function applyMode() {
    document.body.classList.toggle("overlay-mode", isElectron);
    document.body.classList.toggle("preview-mode", !isElectron);

    if (isElectron) {
      overlayOpen = false;
      app.classList.remove("is-open");
      app.classList.add("is-retracted", "show-handle");
    } else {
      overlayOpen = true;
      app.classList.add("is-open");
      app.classList.remove("is-retracted");
      app.classList.add("show-handle");
    }
  }

  function rememberPreservedInputState() {
    const active = document.activeElement;
    const isTextField =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement;
    if (isTextField) {
      const insideDraftSurface =
        Boolean(active.closest(".composer")) ||
        Boolean(holdingDrawer && holdingDrawer.contains(active)) ||
        Boolean(dailyDrawer && dailyDrawer.contains(active));
      if (insideDraftSurface) {
        preservedInputState = {
          input: active,
          start: active.selectionStart,
          end: active.selectionEnd,
          draftKey: active.dataset.draftKey || "",
        };
        active.blur();
        return;
      }
    }

    const surfaces = [];
    if (isDrawerOpen && holdingDrawer) surfaces.push(holdingDrawer);
    if (isDailyOpen && dailyDrawer) surfaces.push(dailyDrawer);
    if (composerSlot !== null) {
      const composer = document.querySelector(".composer");
      if (composer) {
        const newProjectInput = composer.querySelector(
          'input[name="newProjectTitle"]',
        );
        if (
          newProjectInput &&
          !newProjectInput.hidden &&
          newProjectInput.value
        ) {
          preservedInputState = {
            input: newProjectInput,
            start: newProjectInput.value.length,
            end: newProjectInput.value.length,
            draftKey: newProjectInput.dataset.draftKey || "",
          };
          return;
        }
        surfaces.push(composer);
      }
    }
    for (const surface of surfaces) {
      for (const input of surface.querySelectorAll("input, textarea")) {
        if (input.value) {
          preservedInputState = {
            input,
            start: input.value.length,
            end: input.value.length,
            draftKey: input.dataset.draftKey || "",
          };
          return;
        }
      }
    }
    preservedInputState = null;
  }

  function setOpenState(open) {
    const next = Boolean(open);
    const wasOpen = overlayOpen;
    if (!next) closeNextPicker();
    if (next && Date.now() >= nextWakeAt) applyDrawer(drawerModel);
    overlayOpen = next;
    app.classList.toggle("is-open", next);
    app.classList.toggle("is-retracted", !next);
    app.classList.toggle("show-handle", showHandle);

    if (next && !wasOpen) {
      spring.velocity += reduceMotion ? 0 : 1.15;
      if (!isElectron) {
        manualPreviewClosed = false;
        previewHoverArmed = true;
      }
      if (isDrawerOpen || isDailyOpen || composerSlot !== null) {
        if (bridge) setInteractive(true, true);
        const saved = preservedInputState;
        if (saved) {
          window.requestAnimationFrame(() => {
            if (destroyed || !overlayOpen) return;
            let input = saved.input;
            if (
              saved.draftKey &&
              (!input || !input.isConnected)
            ) {
              renderDeckBays();
              input = findBayDraftInput(saved.draftKey);
              saved.input = input;
            }
            if (!input || !input.isConnected) return;
            if (bridge) bridge.focusWindow();
            input.focus({ preventScroll: true });
            if (
              typeof saved.start === "number" &&
              typeof saved.end === "number"
            ) {
              try {
                input.setSelectionRange(saved.start, saved.end);
              } catch {
                // Some input types do not support selection ranges.
              }
            }
          });
        }
      }
    }

    if (!next) {
      previewHoverArmed = false;
      captureBayDrafts();
      rememberPreservedInputState();
      if (bridge) setInteractive(false, true);
    }
  }

  function applyOverlayState(state) {
    if (!state || typeof state !== "object") return;
    overlayPinned = Boolean(state.isPinned);
    showHandle = state.showHandle !== false;
    app.classList.toggle("show-handle", showHandle);
    if (state.payload?.state && Array.isArray(state.payload.state.notes)) {
      applyModel(state.payload.state);
    }
    if (state.payload?.drawer) {
      applyDrawerPayload(state.payload);
    }
    if (state.payload?.daily) {
      applyDaily(state.payload.daily);
    }
    if (
      state.reason === "limit_rejected" &&
      state.payload?.reminder &&
      state.isOpen
    ) {
      triggerFull(state.payload);
    }
    setOpenState(Boolean(state.isOpen));
  }

  // ---------------------------------------------------------------------------
  // Slots and pins
  // ---------------------------------------------------------------------------

  function pinMarkup() {
    return `
      <svg class="pin-svg" viewBox="0 0 20 44" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
        <ellipse cx="10" cy="41.7" rx="6.6" ry="1.45" fill="rgba(55, 38, 21, 0.27)" filter="url(#pin-soft-shadow)"></ellipse>
        <path d="M8.8 2.75 C6.4 2.75 5.15 4.42 5.04 6.7 L4.34 24.98 C4.29 26.08 4.86 26.95 5.78 27.4 L6.24 36.82 C6.35 39.2 6.92 40.62 7.9 41.24 C8.74 41.78 9.48 41.33 9.46 40.27 L9.4 26.31 L10.06 5.54 C10.12 3.72 9.75 2.75 8.8 2.75 Z" fill="url(#pin-wood)" stroke="#A97B48" stroke-width="0.35" stroke-linejoin="round"></path>
        <path d="M11.32 3.08 C13.66 3.08 14.9 4.7 15.0 6.98 L15.76 25.0 C15.82 26.03 15.29 26.86 14.42 27.33 L13.97 36.96 C13.84 39.2 13.28 40.6 12.3 41.22 C11.48 41.74 10.75 41.28 10.78 40.26 L10.9 26.38 L10.15 5.83 C10.09 3.94 10.42 3.08 11.32 3.08 Z" fill="url(#pin-wood)" stroke="#A97B48" stroke-width="0.35" stroke-linejoin="round"></path>
        <path d="M6.8 5.1 C6.35 9.8 5.86 16.1 6.03 23.2" fill="none" stroke="#8D6439" stroke-width="0.42" stroke-linecap="round" opacity="0.42"></path>
        <path d="M7.75 7.2 C7.4 12.6 7.15 18.1 7.36 24.1" fill="none" stroke="#F1D6AE" stroke-width="0.42" stroke-linecap="round" opacity="0.48"></path>
        <path d="M12.55 6.5 C12.95 12.4 13.22 19.2 13.05 25.1" fill="none" stroke="#8C6237" stroke-width="0.4" stroke-linecap="round" opacity="0.38"></path>
        <path d="M13.75 8.0 C13.95 13.3 14.18 19.2 14.1 24.45" fill="none" stroke="#F0D5AC" stroke-width="0.38" stroke-linecap="round" opacity="0.43"></path>
        <path d="M5.2 7.05 C5.16 8.4 5.12 9.5 5.15 10.6" fill="none" stroke="#FFE8C5" stroke-width="0.62" stroke-linecap="round" opacity="0.46"></path>
        <path d="M15.74 7.9 C15.78 9.15 15.79 10.2 15.76 11.18" fill="none" stroke="#7E5630" stroke-width="0.5" stroke-linecap="round" opacity="0.27"></path>
        <path d="M4.55 25.9 C6.1 28.15 13.9 28.1 15.45 25.85" fill="none" stroke="#6A645B" stroke-width="0.82" stroke-linecap="round"></path>
        <path d="M4.36 26.55 C6.15 28.8 13.85 28.75 15.64 26.5" fill="none" stroke="#6A645B" stroke-width="0.7" stroke-linecap="round" opacity="0.86"></path>
        <path d="M4.86 24.95 C6.28 27.2 13.72 27.2 15.14 24.95" fill="none" stroke="#514C45" stroke-width="0.52" stroke-linecap="round" opacity="0.72"></path>
        <circle cx="10" cy="26.5" r="0.92" fill="#504B44"></circle>
        <circle cx="9.78" cy="26.23" r="0.28" fill="#9C968C" opacity="0.7"></circle>
        <path d="M10.4 40.05 C11.08 40.12 11.62 40.02 12.06 39.78" fill="none" stroke="#F2D7B0" stroke-width="0.4" stroke-linecap="round" opacity="0.44"></path>
      </svg>
    `;
  }

  function buildSlots() {
    for (const config of SLOT_CONFIG) {
      const el = document.createElement("div");
      el.className = "slot";
      el.dataset.slot = String(config.slot);
      el.style.left = "50%";
      el.style.top = "46px";
      el.innerHTML = `
        <div class="pin-wrap" aria-hidden="true">${pinMarkup()}</div>
        <div class="card-mount"></div>
      `;
      slotsRoot.appendChild(el);

      const record = {
        slot: config.slot,
        t: config.t,
        restTilt: config.restTilt,
        color: config.color,
        el,
        pinWrap: el.querySelector(".pin-wrap"),
        mount: el.querySelector(".card-mount"),
        noteEl: null,
        ghostEl: null,
        ghostSig: "",
        composerEl: null,
      };
      slotRecords.set(config.slot, record);
    }
  }

  function ensureEyelets() {
    if (!eyeletsRoot || eyeletsRoot.childElementCount > 0) return;
    eyeletsRoot.innerHTML = `
      <g class="eyelet">
        <circle class="eyelet-glow" r="10.5"></circle>
        <circle class="eyelet-plate" r="7"></circle>
        <circle class="eyelet-rim" r="5.25"></circle>
        <circle class="eyelet-hole" r="2.05"></circle>
      </g>
      <g class="eyelet">
        <circle class="eyelet-glow" r="10.5"></circle>
        <circle class="eyelet-plate" r="7"></circle>
        <circle class="eyelet-rim" r="5.25"></circle>
        <circle class="eyelet-hole" r="2.05"></circle>
      </g>
    `;
  }

  // ---------------------------------------------------------------------------
  // Paper objects
  // ---------------------------------------------------------------------------

  function sourceMeta(rawSource) {
    const source = typeof rawSource === "string" ? rawSource.trim() : "";
    const normalized = source.toLowerCase();
    if (normalized === "moss") {
      return { label: "Moss", key: "moss" };
    }
    if (
      normalized === "antigravity" ||
      normalized === "anti-gravity" ||
      normalized === "agy"
    ) {
      return { label: "AGY", key: "antigravity" };
    }
    if (
      normalized === "manual" ||
      normalized === "hand" ||
      normalized === "handwritten" ||
      normalized === ""
    ) {
      return { label: "手写", key: "manual" };
    }
    if (normalized === "daily" || normalized === "ritual") {
      return { label: "日课", key: "daily" };
    }
    return {
      label: source.length > 8 ? source.slice(0, 8).toUpperCase() : source.toUpperCase(),
      key: "other",
    };
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getNoteAgeInfo(createdAt, now = Date.now()) {
    const timestamp = new Date(createdAt).getTime();
    if (!Number.isFinite(timestamp)) {
      return { tier: "fresh", days: 0, label: null };
    }

    const hours = (now - timestamp) / 3_600_000;
    const days = Math.max(0, Math.floor(hours / 24));

    if (hours >= 96) {
      return {
        tier: "deep",
        days,
        label: "挂了 " + days + " 天 · 拆小一步或先入匣？",
      };
    }
    if (hours >= 48) {
      return {
        tier: "warm",
        days,
        label: "挂了 " + days + " 天 · 拆小一步或先入匣？",
      };
    }
    return { tier: "fresh", days: 0, label: null };
  }

  function formatTimestamp(isoString, now = Date.now()) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return "刚刚";

    const diff = Math.max(0, now - date.getTime());
    if (diff < 45_000) return "刚刚";
    if (diff < 60 * 60_000) {
      return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
    }

    const today = new Date(now);
    const sameDay =
      today.getFullYear() === date.getFullYear() &&
      today.getMonth() === date.getMonth() &&
      today.getDate() === date.getDate();
    if (sameDay) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const wasYesterday =
      yesterday.getFullYear() === date.getFullYear() &&
      yesterday.getMonth() === date.getMonth() &&
      yesterday.getDate() === date.getDate();
    if (wasYesterday) return `昨天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;

    return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${pad(
      date.getHours(),
    )}:${pad(date.getMinutes())}`;
  }

  function grainMarkup() {
    return `
      <div class="paper-grain" aria-hidden="true">
        <svg xmlns="http://www.w3.org/2000/svg">
          <rect width="100%" height="100%" filter="url(#washi-grain)"></rect>
        </svg>
      </div>
    `;
  }

  function formatResonanceLabel(resonance, status) {
    if (!resonance || !resonance.token) return "";
    if (resonance.role === "feeds") return `产出 ▸ ${resonance.token}`;
    if (status === "unlocked") return `✦〔${resonance.token}〕已备`;
    return `待〔${resonance.token}〕`;
  }

  function createResonanceSeal(entry, { interactive = true } = {}) {
    const resonance = entry?.resonance || null;
    if (!resonance) return null;
    const canInteract = Boolean(interactive && entry.id);
    const seal = document.createElement(canInteract ? "button" : "span");
    if (canInteract) seal.type = "button";
    seal.className = "resonance-seal";
    seal.dataset.role = resonance.role === "awaits" ? "awaits" : "feeds";
    seal.dataset.status =
      entry.resonanceStatus ||
      (resonance.role === "awaits" ? "waiting" : "ready");
    if (entry.resonanceKey) seal.dataset.resonanceKey = entry.resonanceKey;
    const label = formatResonanceLabel(resonance, seal.dataset.status);
    seal.textContent = label;
    seal.title = label;
    if (canInteract) {
      seal.dataset.toggleStamp = entry.id;
      seal.setAttribute("aria-label", `${label} · 点开合符印盘`);
    }
    return seal;
  }

  function createNoteElement(note) {
    const source = sourceMeta(note.source);
    const element = document.createElement("article");
    element.className = "note";
    element.dataset.noteId = note.id;
    element.dataset.color = VALID_COLORS.has(note.color) ? note.color : "cream";
    element.dataset.createdAt = note.createdAt || new Date().toISOString();
    element.setAttribute("aria-label", `第 ${note.slot} 号位专注便签`);
    element.innerHTML = `
      ${grainMarkup()}
      <header class="note-head">
        <span class="note-lane">
          <span class="slot-stamp">${pad(note.slot)}</span>
          <span class="project-crumb" hidden></span>
        </span>
        <span class="note-tags">
          <span class="source-pill"></span>
          <span class="note-daily-tag" hidden>日课</span>
        </span>
      </header>
      <h2 class="note-title"></h2>
      <p class="note-detail"></p>
      <time class="note-time"></time>
      <div class="note-resonance-row" hidden></div>
      <div class="next-tools">
        <button type="button" data-action="pick-next" aria-expanded="false">预选下一张</button>
        <button type="button" data-action="defer-today" title="收进纸匣，明天起再推荐">今天先不做</button>
        <button type="button" data-action="wait-agent" title="只标记等待并收进纸匣，不会自动发送">等 Agent</button>
      </div>
      <div class="note-actions">
        <button class="note-action note-action--complete" type="button" data-action="complete" aria-label="完成这张便签">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.4 6.3l2.4 2.4 4.8-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>完成</span>
        </button>
        <button class="note-action note-action--slice" type="button" data-action="slice" title="把粗任务拆成主线与最细下一步" aria-label="把这张便签裁纸拆细">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><circle cx="3.2" cy="8.8" r="1.55" stroke="currentColor" stroke-width="1.25"/><circle cx="8.8" cy="8.8" r="1.55" stroke="currentColor" stroke-width="1.25"/><path d="M2.1 7.7L9.4 1.3M9.9 7.7L2.6 1.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>
          <span>拆细</span>
        </button>
        <button class="note-action note-action--edit" type="button" data-action="edit" aria-label="编辑这张便签">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M8.6 1.9a1.2 1.2 0 0 1 1.7 1.7L4.2 9.7l-2.3.6.6-2.3 6.1-6.1Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>
          <span>编辑</span>
        </button>
        <button class="note-action note-action--park" type="button" data-action="park" title="先收进暂存纸匣" aria-label="先收进暂存纸匣">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.1 7.2h2.2l.7 1.2h2l.7-1.2h2.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 1.7v3.4M4.6 3.9L6 5.4l1.4-1.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>入匣</span>
        </button>
        <button class="note-action note-action--remove" type="button" data-action="remove" aria-label="移除这张便签">
          <svg viewBox="0 0 10 10" width="10" height="10" fill="none" aria-hidden="true" focusable="false"><path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        </button>
      </div>
    `;

    const sourcePill = element.querySelector(".source-pill");
    sourcePill.textContent = source.label;
    sourcePill.dataset.source = source.key;

    updateNoteElement(element, note);
    return element;
  }

  function updateNoteElement(element, note) {
    const sourcePill = element.querySelector(".source-pill");
    updateNextControls(element, note);
    const dailyTag = element.querySelector(".note-daily-tag");
    const source = sourceMeta(note.source);
    element.dataset.color = VALID_COLORS.has(note.color) ? note.color : "cream";
    element.dataset.createdAt = note.createdAt || new Date().toISOString();
    element.setAttribute("aria-label", `第 ${note.slot} 号位专注便签`);

    const title = element.querySelector(".note-title");
    const detail = element.querySelector(".note-detail");
    const time = element.querySelector(".note-time");
    const stamp = element.querySelector(".slot-stamp");
    const projectCrumb = element.querySelector(".project-crumb");
    const iso = note.createdAt || new Date().toISOString();
    const ageInfo = getNoteAgeInfo(iso);

    if (stamp) stamp.textContent = pad(note.slot);
    if (projectCrumb) {
      const projectTitle =
        typeof note.projectTitle === "string" ? note.projectTitle.trim() : "";
      const pocketTitle =
        typeof note.pocketTitle === "string" ? note.pocketTitle.trim() : "";
      projectCrumb.textContent = projectTitle
        ? `· ${projectTitle}${pocketTitle ? " / " + pocketTitle : ""}`
        : "";
      projectCrumb.title = pocketTitle
        ? `${projectTitle} / ${pocketTitle}`
        : projectTitle;
      projectCrumb.hidden = !projectTitle;
    }
    if (note.resonanceKey) {
      element.dataset.resonanceKey = note.resonanceKey;
    } else {
      delete element.dataset.resonanceKey;
    }
    const resonanceRow = element.querySelector(".note-resonance-row");
    if (resonanceRow) {
      const seal = note.resonance
        ? createResonanceSeal(note, { interactive: false })
        : null;
      if (seal) {
        resonanceRow.replaceChildren(seal);
        resonanceRow.hidden = false;
      } else {
        resonanceRow.replaceChildren();
        resonanceRow.hidden = true;
      }
    }
    if (title) {
      title.textContent = note.title || "未命名专注便签";
      title.title = note.title || "";
    }
    if (detail) {
      detail.textContent = note.detail || "";
    }
    if (sourcePill) {
      sourcePill.textContent = source.label;
      sourcePill.dataset.source = source.key;
    }
    if (dailyTag) {
      const linked = Boolean(note.dailyId);
      dailyTag.hidden = !linked;
      dailyTag.title = linked ? "这项日课已挂到晾衣绳上" : "";
    }

    element.dataset.ageTier = ageInfo.tier;
    element.classList.toggle("is-aging", ageInfo.tier !== "fresh");

    if (time) {
      time.dateTime = iso;
      time.textContent = ageInfo.label || formatTimestamp(iso);
      time.title = new Date(iso).toLocaleString("zh-CN");
    }

    window.focusLineSplit?.decorate(element, note);
    const completeButton = element.querySelector('[data-action="complete"]');
    const sliceButton = element.querySelector('[data-action="slice"]');
    const editButton = element.querySelector('[data-action="edit"]');
    const parkButton = element.querySelector('[data-action="park"]');
    const removeButton = element.querySelector('[data-action="remove"]');
    if (completeButton) {
      completeButton.setAttribute("aria-label", `完成「${note.title || "这张便签"}」`);
    }
    if (sliceButton) {
      sliceButton.setAttribute(
        "aria-label",
        `把「${note.title || "这张便签"}」裁纸拆细`,
      );
    }
    if (editButton) {
      editButton.setAttribute("aria-label", `编辑「${note.title || "这张便签"}」`);
    }
    if (parkButton) {
      parkButton.setAttribute(
        "aria-label",
        `将「${note.title || "这张便签"}」先收进暂存纸匣`,
      );
    }
    if (removeButton) {
      removeButton.setAttribute("aria-label", `移除「${note.title || "这张便签"}」`);
    }
  }

  function computeGhostSignature(slot, suggestions) {
    const pickSig = suggestions
      .map(
        (item) =>
          `${item.id}:${item.title}:${item.projectColor || item.color || ""}:${item.suggestReason || ""}`,
      )
      .join("|");
    return `${slot}::${keepEmptySlots.has(slot)}::${drawerModel.count}::${pickSig}`;
  }

  function createGhostElement(record, precomputedSuggestions = null) {
    const suggestions =
      precomputedSuggestions || computeSuggestionsForSlot(record.slot, 3);

    if (suggestions.length === 0 && drawerModel.count === 0) {
      const ghost = document.createElement("button");
      ghost.type = "button";
      ghost.className = "ghost-slot";
      ghost.dataset.slot = String(record.slot);
      ghost.setAttribute(
        "aria-label",
        `第 ${record.slot} 号空位，夹上一张专注便签`,
      );
      ghost.innerHTML = `
        <span class="ghost-label">${pad(record.slot)} · 空位</span>
        <span class="ghost-hint">+ 夹上一张最细的下一步</span>
        <span class="ghost-whisper">坐下就能动手的具体小事</span>
      `;
      return ghost;
    }

    const ghost = document.createElement("div");
    ghost.className = "ghost-slot ghost-slot--with-picks";
    ghost.dataset.slot = String(record.slot);
    ghost.setAttribute("role", "region");
    ghost.setAttribute(
      "aria-label",
      suggestions.length > 0
        ? `第 ${record.slot} 号空夹子，可选顺手推荐或手写新便签`
        : `第 ${record.slot} 号空夹子`,
    );

    const picksMarkup =
      suggestions.length > 0
        ? `<div class="ghost-picks" role="list">
            ${suggestions
              .map((item) => {
                const dotColor = VALID_COLORS.has(item.projectColor)
                  ? item.projectColor
                  : VALID_COLORS.has(item.color)
                    ? item.color
                    : "cream";
                const isUnlocked = item.suggestReason === "unlocked";
                const contextHint = item.projectTitle
                  ? `${item.projectTitle}${item.pocketTitle ? " / " + item.pocketTitle : ""}：${item.title}`
                  : `散笺：${item.title}`;
                return `
                  <div class="next-ghost-row" role="listitem">
                  <button
                    type="button"
                    class="ghost-pick${isUnlocked ? " is-unlocked" : ""}"
                    data-ghost-pull="${escapeHtml(item.id)}"
                    data-slot="${record.slot}"
                    title="点一下挂入 ${pad(record.slot)} 号夹 · ${escapeHtml(contextHint)}"
                    aria-label="把「${escapeHtml(item.title)}」挂入第 ${record.slot} 号空夹"
                  >
                    <span class="tab-color-dot ghost-pick-dot" data-color="${escapeHtml(dotColor)}"></span>
                    <span class="ghost-pick-title">${escapeHtml(item.title)}</span>
                    ${isUnlocked ? '<span class="ghost-pick-tag">已解锁</span>' : ""}
                  </button>
                  ${deferButton(item)}
                  </div>
                `;
              })
              .join("")}
          </div>`
        : `<p class="ghost-waiting-note">暂无可推荐的下一步，可到纸匣查看</p>`;

    ghost.innerHTML = `
      <div class="ghost-head">
        <span class="ghost-label">${pad(record.slot)} · 空夹</span>
        <span class="ghost-pick-caption">${suggestions.length > 0 ? "顺手挑一件" : "留白喘口气"}</span>
      </div>
      ${picksMarkup}
      <div class="ghost-foot">
        <button
          type="button"
          class="ghost-foot-btn"
          data-ghost-compose="${record.slot}"
          aria-label="在第 ${record.slot} 号空位手写一张新便签"
        >手写新便签</button>
        <span class="ghost-foot-sep" aria-hidden="true">·</span>
        <button
          type="button"
          class="ghost-foot-btn"
          data-ghost-open-drawer="${record.slot}"
          aria-label="打开主线木匣自己翻看"
        >打开木匣</button>
      </div>
    `;
    return ghost;
  }

  function composerProjectChoices(form, existingNote = null) {
    const note =
      existingNote ||
      (form.dataset.noteId
        ? model.notes.find(
            (candidate) => candidate.id === form.dataset.noteId,
          ) || null
        : null);
    const choices = activeProjects().map((project) => ({
      id: project.id,
      title: project.title,
      color: project.color,
    }));

    const noteProjectId = note?.projectId || "";
    if (
      noteProjectId &&
      !choices.some((project) => project.id === noteProjectId)
    ) {
      const known = projectsModel.projects.find(
        (project) => project.id === noteProjectId,
      );
      choices.push(
        known
          ? { id: known.id, title: known.title, color: known.color }
          : {
              id: noteProjectId,
              title: note.projectTitle || "原主线",
              color: VALID_COLORS.has(note.projectColor)
                ? note.projectColor
                : form.dataset.color,
            },
      );
    }
    return choices;
  }

  function syncComposerProjectChips(form, existingNote = null) {
    if (!form) return;
    const strip = form.querySelector(".composer-project-chips");
    if (!strip) return;

    const selected = form.dataset.projectId || "";
    const chips = [
      `<button type="button" class="composer-project-chip${selected === "" ? " is-active" : ""}" data-select-project="" aria-pressed="${selected === "" ? "true" : "false"}">散笺</button>`,
    ];

    for (const project of composerProjectChoices(form, existingNote)) {
      const active = selected === project.id;
      chips.push(
        `<button type="button" class="composer-project-chip${active ? " is-active" : ""}" data-select-project="${escapeHtml(project.id)}" data-project-color="${escapeHtml(project.color)}" aria-pressed="${active ? "true" : "false"}"><span class="tab-color-dot" data-color="${escapeHtml(project.color)}"></span><span class="chip-label">${escapeHtml(project.title)}</span></button>`,
      );
    }

    const isNew = selected === "__new__";
    const baysFull =
      projectsModel.isBaysFull || activeProjects().length >= 4;
    if (baysFull) {
      chips.push(
        `<button type="button" class="composer-project-chip composer-project-chip--new${isNew ? " is-active" : ""}" data-select-project="__new__" aria-pressed="${isNew ? "true" : "false"}" disabled aria-disabled="true" title="4 个主线木格已占满，请选已有主线、散笺，或先在木匣结项一条主线">+ 新主线</button>`,
      );
    } else {
      chips.push(
        `<button type="button" class="composer-project-chip composer-project-chip--new${isNew ? " is-active" : ""}" data-select-project="__new__" aria-pressed="${isNew ? "true" : "false"}">+ 新主线</button>`,
      );
    }
    strip.innerHTML = chips.join("");

    const newInput = form.querySelector('input[name="newProjectTitle"]');
    if (newInput) newInput.hidden = !isNew || baysFull;
  }

  function resonanceTokensInBay(projectId = "", excludeId = "") {
    const tokens = new Set();
    const entries = [...(drawerModel.items || []), ...(model.notes || [])];
    for (const entry of entries) {
      if (!entry || !entry.resonance || !entry.resonance.token) continue;
      if (excludeId && entry.id === excludeId) continue;
      if ((entry.projectId || "") !== (projectId || "")) continue;
      tokens.add(entry.resonance.token);
    }
    return tokens;
  }

  function selectedComposerProject(form, existingNote = null) {
    const selected = form.dataset.projectId || "";
    if (!selected || selected === "__new__") return null;
    const known = projectsModel.projects.find(
      (project) => project.id === selected && project.status === "active",
    );
    if (known) return known;
    if (existingNote && existingNote.projectId === selected) {
      return {
        id: selected,
        title: existingNote.projectTitle || "原主线",
        color: existingNote.projectColor || existingNote.color,
        pockets: [],
      };
    }
    return null;
  }

  function syncComposerPocketChips(form, existingNote = null) {
    if (!form) return;
    const wrap = form.querySelector(".composer-pockets");
    const strip = form.querySelector(".composer-pocket-chips");
    if (!wrap || !strip) return;
    const project = selectedComposerProject(form, existingNote);
    const pockets = project?.pockets || [];
    if (!project || pockets.length === 0) {
      wrap.classList.remove("is-visible");
      strip.replaceChildren();
      form.dataset.pocketId = "";
      return;
    }

    const current = form.dataset.pocketId || "";
    const knownPocket = pockets.some((pocket) => pocket.id === current);
    form.dataset.pocketId = knownPocket ? current : "";
    wrap.classList.add("is-visible");

    const chips = [
      `<button type="button" class="composer-pocket-chip${form.dataset.pocketId === "" ? " is-active" : ""}" data-select-pocket="" aria-pressed="${form.dataset.pocketId === "" ? "true" : "false"}">未入袋</button>`,
    ];
    for (const pocket of pockets) {
      const active = form.dataset.pocketId === pocket.id;
      chips.push(
        `<button type="button" class="composer-pocket-chip${active ? " is-active" : ""}" data-select-pocket="${escapeHtml(pocket.id)}" aria-pressed="${active ? "true" : "false"}" title="${escapeHtml(pocket.title)}">${escapeHtml(pocket.title)}</button>`,
      );
    }
    strip.innerHTML = chips.join("");
  }

  function syncComposerResonance(form) {
    if (!form) return;
    const bar = form.querySelector(".composer-resonance");
    if (!bar) return;

    const role = form.dataset.resonanceRole === "awaits"
      ? "awaits"
      : form.dataset.resonanceRole === "feeds"
        ? "feeds"
        : "";
    const token = (form.dataset.resonanceToken || "").slice(0, 8);
    const projectId = form.dataset.projectId || "";
    const used = resonanceTokensInBay(projectId, form.dataset.noteId || "");

    const roleChips = [
      ["", "无"],
      ["feeds", "产出 ▸"],
      ["awaits", "待 ◂"],
    ]
      .map(
        ([value, label]) =>
          `<button type="button" class="composer-resonance-chip${role === value ? " is-active" : ""}" data-resonance-role="${value}" aria-pressed="${role === value ? "true" : "false"}">${label}</button>`,
      )
      .join("");

    const tokenChips = ["甲", "乙", "丙", "丁"]
      .map((value) => {
        const active = token === value;
        const isUsed = used.has(value);
        return `<button type="button" class="composer-resonance-chip composer-resonance-token${active ? " is-active" : ""}${isUsed ? " is-used" : ""}" data-resonance-token="${value}" aria-pressed="${active ? "true" : "false"}" title="${isUsed ? "木匣里已存在这枚信物" : "落这枚信物印"}">${value}${isUsed ? '<i class="stamp-used-dot"></i>' : ""}</button>`;
      })
      .join("");

    bar.innerHTML = `
      <span class="composer-resonance-label">信物印</span>
      ${roleChips}
      <span class="composer-resonance-sep" aria-hidden="true"></span>
      ${tokenChips}
      <input class="composer-resonance-input" type="text" maxlength="8" autocomplete="off" spellcheck="false" placeholder="自定义" aria-label="自定义信物短印" value="${escapeHtml(token)}" />
    `;
  }

  function syncOpenComposerProjects() {
    for (const record of slotRecords.values()) {
      if (!record.composerEl) continue;
      if (record.composerEl.dataset.mode === "slice") continue;
      syncComposerProjectChips(record.composerEl);
      syncComposerPocketChips(record.composerEl);
      syncComposerResonance(record.composerEl);
    }
  }

  function buildComposer(slot, existingNote = null) {
    const isEdit = Boolean(existingNote);
    const form = document.createElement("form");
    form.className = "composer";
    form.dataset.slot = String(slot);
    form.dataset.mode = isEdit ? "edit" : "create";
    form.dataset.projectId = isEdit ? existingNote.projectId || "" : "";
    form.dataset.color = isEdit
      ? VALID_COLORS.has(existingNote.color)
        ? existingNote.color
        : "cream"
      : SLOT_CONFIG[slot - 1]?.color || "cream";
    if (isEdit) form.dataset.noteId = existingNote.id;
    form.dataset.pocketId = isEdit ? existingNote.pocketId || "" : "";
    form.dataset.resonanceRole =
      isEdit && existingNote.resonance ? existingNote.resonance.role : "";
    form.dataset.resonanceToken =
      isEdit && existingNote.resonance ? existingNote.resonance.token : "";
    form.setAttribute("novalidate", "novalidate");

    const swatchMarkup = isEdit
      ? `
        <div class="composer-swatches" role="group" aria-label="选择纸张颜色">
          ${[
            ["cream", "奶油和纸"],
            ["sage", "鼠尾草和纸"],
            ["apricot", "杏色和纸"],
          ]
            .map(
              ([color, label]) => `
            <button
              class="composer-swatch${form.dataset.color === color ? " is-active" : ""}"
              type="button"
              data-color-choice="${color}"
              data-color="${color}"
              aria-label="${label}"
              aria-pressed="${form.dataset.color === color ? "true" : "false"}"
              title="${label}"
            ></button>`,
            )
            .join("")}
        </div>
      `
      : "";

    form.innerHTML = `
      <div class="composer-head">
        <span class="composer-lane">
          <span>${pad(slot)} · ${isEdit ? "编辑" : "手写"}</span>
        </span>
        ${isEdit ? `<button class="composer-slice-switch" type="button" data-composer-switch-slice title="把粗任务拆成主线与最细下一步">拆细</button>` : ""}
        ${swatchMarkup}
        <button class="composer-close" type="button" data-composer-close aria-label="${isEdit ? "取消编辑" : "收起手写便签"}">×</button>
      </div>
      <label class="composer-field">
        <span>此刻最重要的一件事</span>
        <input class="composer-input" name="title" type="text" maxlength="80" autocomplete="off" spellcheck="false" placeholder="写下一件真正要紧的事" required />
      </label>
      <label class="composer-field">
        <span>留一句给自己的说明（可选）</span>
        <input class="composer-input" name="detail" type="text" maxlength="200" autocomplete="off" spellcheck="false" placeholder="例如：只做 25 分钟" />
      </label>
      <div class="composer-projects">
        <span class="composer-projects-label">归入主线</span>
        <div class="composer-project-chips" role="group" aria-label="归入主线"></div>
        <input class="composer-input composer-new-project-input" name="newProjectTitle" type="text" maxlength="60" autocomplete="off" spellcheck="false" placeholder="输入新主线名（如：奥德赛计划）…" hidden />
      </div>
      <div class="composer-pockets">
        <span class="composer-projects-label">归入牌袋</span>
        <div class="composer-pocket-chips" role="group" aria-label="归入并行牌袋"></div>
      </div>
      <div class="composer-resonance" role="group" aria-label="成对合符信物印"></div>
      <div class="composer-foot">
        <span class="composer-hint">${isEdit ? "Enter 保存 · Esc 取消" : "Enter 挂上 · Esc 收起"}</span>
        <button class="composer-submit" type="submit">${isEdit ? "保存" : "夹上"}</button>
      </div>
      <p class="composer-error" role="alert"></p>
    `;

    if (isEdit) {
      const titleInput = form.querySelector('input[name="title"]');
      const detailInput = form.querySelector('input[name="detail"]');
      if (titleInput) titleInput.value = existingNote.title || "";
      if (detailInput) detailInput.value = existingNote.detail || "";
    }

    syncComposerProjectChips(form, existingNote);
    syncComposerPocketChips(form, existingNote);
    syncComposerResonance(form);

    return form;
  }

  function buildSlicer(slot, note) {
    const form = document.createElement("form");
    form.className = "composer composer--slice";
    form.dataset.slot = String(slot);
    form.dataset.mode = "slice";
    form.dataset.noteId = note.id;
    form.dataset.color = VALID_COLORS.has(note.color) ? note.color : "cream";
    form.setAttribute("novalidate", "novalidate");

    const color = form.dataset.color;
    const swatchMarkup = [
      ["cream", "奶油和纸"],
      ["sage", "鼠尾草和纸"],
      ["apricot", "杏色和纸"],
    ]
      .map(
        ([value, label]) => `
          <button
            class="composer-swatch${color === value ? " is-active" : ""}"
            type="button"
            data-color-choice="${value}"
            data-color="${value}"
            aria-label="${label}"
            aria-pressed="${color === value ? "true" : "false"}"
            title="${label}"
          ></button>`,
      )
      .join("");

    form.innerHTML = `
      <div class="composer-head composer-slice-head">
        <span class="composer-lane"><span>${pad(slot)} · 裁纸拆细</span></span>
        <div class="composer-swatches" role="group" aria-label="选择纸张颜色">
          ${swatchMarkup}
        </div>
        <button class="composer-close" type="button" data-composer-close aria-label="取消裁纸拆细">×</button>
      </div>
      <label class="composer-field composer-slice-project">
        <span>归入长期主线（纸匣隔板）</span>
        <input class="composer-input" name="projectTitle" type="text" maxlength="60" autocomplete="off" spellcheck="false" placeholder="例如：奥德赛计划" />
      </label>
      <div class="slice-tear-line" aria-hidden="true"><span>沿虚线裁成极细下一步</span></div>
      <label class="composer-field composer-slice-steps">
        <span>一行一个 15–45 分钟就能动手的微步骤</span>
        <textarea
          class="composer-textarea"
          name="steps"
          rows="3"
          maxlength="600"
          spellcheck="false"
          placeholder="第 1 行：留绳上立刻做&#10;第 2 行：自动收入纸匣候补&#10;第 3 行：更多下一步…"
        ></textarea>
      </label>
      <div class="composer-foot">
        <span class="composer-hint">Ctrl+Enter 裁开 · Esc 取消</span>
        <button class="composer-submit" type="submit">裁开</button>
      </div>
      <p class="composer-error" role="alert"></p>
    `;

    const projectInput = form.querySelector('input[name="projectTitle"]');
    if (projectInput) {
      projectInput.value =
        (typeof note.projectTitle === "string" && note.projectTitle.trim()) ||
        note.title ||
        "";
    }

    const textarea = form.querySelector('textarea[name="steps"]');
    if (textarea) {
      if (typeof note.projectTitle === "string" && note.projectTitle.trim()) {
        textarea.value = note.title || "";
      } else if (note.detail) {
        textarea.placeholder = `${textarea.placeholder}\n（原便签备注：${note.detail}）`;
      }
    }

    window.focusLineSplit?.attach(form, note, closeComposer);
    return form;
  }

  function ensureGhost(record) {
    if (composerSlot === record.slot) return;
    if (record.noteEl) return;
    const suggestions = computeSuggestionsForSlot(record.slot, 3);
    const nextSig = computeGhostSignature(record.slot, suggestions);
    if (
      record.ghostEl &&
      record.ghostEl.isConnected &&
      record.ghostSig === nextSig
    ) {
      return;
    }
    const prevTransform = record.ghostEl?.style.transform || "";
    const ghost = createGhostElement(record, suggestions);
    if (keepEmptySlots.has(record.slot)) ghost.dataset.keepEmpty = "true";
    if (prevTransform) ghost.style.transform = prevTransform;
    record.ghostEl = ghost;
    record.ghostSig = nextSig;
    record.mount.replaceChildren(ghost);
  }

  function refreshGhostSlots() {
    for (const record of slotRecords.values()) {
      if (!record.noteEl && composerSlot !== record.slot) {
        ensureGhost(record);
      }
    }
  }

  function playEntryAnimations(record) {
    record.mount.classList.remove("note-enter");
    record.pinWrap.classList.remove("pin-enter");
    // Force a style flush so the same classes can animate again later.
    void record.mount.offsetWidth;
    record.mount.classList.add("note-enter");
    record.pinWrap.classList.add("pin-enter");

    record.mount.addEventListener(
      "animationend",
      () => record.mount.classList.remove("note-enter"),
      { once: true },
    );
    record.pinWrap.addEventListener(
      "animationend",
      () => record.pinWrap.classList.remove("pin-enter"),
      { once: true },
    );
  }

  function syncSlot(record) {
    if (!record) return;

    if (composerSlot === record.slot) {
      if (record.composerEl && record.composerEl.isConnected) return;
      const editingNote = editingNoteId
        ? model.notes.find((candidate) => candidate.id === editingNoteId) || null
        : null;
      const composer =
        composerMode === "slice" && editingNote
          ? buildSlicer(record.slot, editingNote)
          : buildComposer(record.slot, editingNote);
      record.composerEl = composer;
      record.noteEl = null;
      record.ghostEl = null;
      record.ghostSig = "";
      record.mount.replaceChildren(composer);
      return;
    }

    if (record.composerEl) {
      record.composerEl = null;
    }

    const note = model.notes.find((candidate) => candidate.slot === record.slot);

    if (note) {
      if (record.noteEl && record.noteEl.dataset.noteId === note.id) {
        updateNoteElement(record.noteEl, note);
        return;
      }

      const noteElement = createNoteElement(note);
      record.noteEl = noteElement;
      record.ghostEl = null;
      record.ghostSig = "";
      record.mount.replaceChildren(noteElement);
      // Returning from an in-place edit: swap the paper back quietly instead of
      // replaying the full drop-in animation for a note that never left.
      if (quietSyncNoteId === note.id) {
        quietSyncNoteId = null;
      } else {
        playEntryAnimations(record);
      }
      return;
    }

    if (record.noteEl) {
      const stale = record.noteEl;
      record.noteEl = null;
      if (stale.isConnected) {
        if (!stale.classList.contains("is-unclipping")) {
          stale.classList.add("is-removing");
        }
        later(() => {
          stale.remove();
          if (!record.noteEl && composerSlot !== record.slot) ensureGhost(record);
        }, 250);
      }
      return;
    }

    ensureGhost(record);
  }

  function renderAllSlots() {
    for (const record of slotRecords.values()) {
      syncSlot(record);
    }
    updateReminderPosition();
  }

  function openComposer(record) {
    if (!record || composerSlot !== null) return;
    if (record.noteEl) return;

    if (!isElectron) {
      setOpenState(true);
      manualPreviewClosed = false;
    }

    composerSlot = record.slot;
    editingNoteId = null;
    composerMode = "create";
    if (bridge) {
      setInteractive(true, true);
      bridge.setComposing(true);
      bridge.focusWindow();
    }

    syncSlot(record);
    announce(`已打开 ${pad(record.slot)} 号空位的手写便签。`);

    window.requestAnimationFrame(() => {
      const input = record.mount.querySelector('input[name="title"]');
      if (input && !destroyed) {
        input.focus({ preventScroll: true });
      }
    });
  }

  function openEditor(record, note) {
    if (!record || !note) return;
    if (composerSlot !== null) closeComposer();

    if (!isElectron) {
      setOpenState(true);
      manualPreviewClosed = false;
    }

    composerSlot = record.slot;
    editingNoteId = note.id;
    composerMode = "edit";
    if (bridge) {
      setInteractive(true, true);
      bridge.setComposing(true);
      bridge.focusWindow();
    }

    syncSlot(record);
    announce(`正在编辑「${note.title || "这张便签"}」。`);

    const focusTitleInput = () => {
      const input = record.mount.querySelector('input[name="title"]');
      if (!input || destroyed) return;
      input.focus({ preventScroll: true });
      const length = input.value.length;
      try {
        input.setSelectionRange(length, length);
      } catch {
        // Some input types do not support selection ranges.
      }
    };

    focusTitleInput();
    window.requestAnimationFrame(focusTitleInput);
  }

  function openSlicer(record, note) {
    if (!record || !note) return;
    if (composerSlot !== null) closeComposer();

    if (!isElectron) {
      setOpenState(true);
      manualPreviewClosed = false;
    }

    composerSlot = record.slot;
    editingNoteId = note.id;
    composerMode = "slice";
    if (bridge) {
      setInteractive(true, true);
      bridge.setComposing(true);
      bridge.focusWindow();
    }

    syncSlot(record);
    announce(`正在把「${note.title || "这张便签"}」裁纸拆细。`);

    const focusSteps = () => {
      const textarea = record.mount.querySelector(
        '.composer--slice textarea[name="steps"]',
      );
      if (!textarea || destroyed) return;
      textarea.focus({ preventScroll: true });
      const length = textarea.value.length;
      try {
        textarea.setSelectionRange(length, length);
      } catch {
        // Some textarea implementations do not support selection ranges.
      }
    };

    focusSteps();
    window.requestAnimationFrame(focusSteps);
  }

  function closeComposer() {
    if (composerSlot === null) return;
    const slot = composerSlot;
    const editedId = editingNoteId;
    composerSlot = null;
    editingNoteId = null;
    composerMode = "create";
    composerPosting = false;
    if (preservedInputState?.input?.closest(".composer")) {
      preservedInputState = null;
    }
    if (editedId && quietSyncNoteId === null) quietSyncNoteId = editedId;

    if (bridge) {
      bridge.setComposing(false);
      setInteractive(false, true);
    }

    const record = slotRecords.get(slot);
    if (record) {
      record.composerEl = null;
      syncSlot(record);
    }
  }

  function setComposerError(form, message) {
    const error = form && form.querySelector(".composer-error");
    if (error) error.textContent = message || "";
  }

  function setComposerBusy(form, busy) {
    if (!form) return;
    const mode = form.dataset.mode;
    const isEdit = mode === "edit";
    const isSlice = mode === "slice";
    const submit = form.querySelector(".composer-submit");
    const inputs = form.querySelectorAll(".composer-input, .composer-textarea");
    if (submit) {
      submit.disabled = busy;
      submit.textContent = busy
        ? isSlice
          ? "正在裁开…"
          : isEdit
            ? "正在保存…"
            : "正在夹上…"
        : isSlice
          ? "裁开"
          : isEdit
            ? "保存"
            : "夹上";
    }
    for (const input of inputs) input.disabled = busy;
  }

  // ---------------------------------------------------------------------------
  // Scene geometry, spring & pendulum physics
  // ---------------------------------------------------------------------------

  function curvePath(width, sag) {
    const x0 = EDGE_ANCHOR;
    const x1 = Math.max(x0 + 1, width - EDGE_ANCHOR);
    const cx = width / 2;
    const cy = TOP_ANCHOR_Y + 2 * sag;
    return {
      x0,
      x1,
      cx,
      cy,
      d: `M ${x0} ${TOP_ANCHOR_Y} Q ${cx} ${cy} ${x1} ${TOP_ANCHOR_Y}`,
    };
  }

  function curvePoint(t, width, sag) {
    const x0 = EDGE_ANCHOR;
    const x1 = Math.max(x0 + 1, width - EDGE_ANCHOR);
    const cx = width / 2;
    const cy = TOP_ANCHOR_Y + 2 * sag;
    const mt = 1 - t;

    const x = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
    const y = mt * mt * TOP_ANCHOR_Y + 2 * mt * t * cy + t * t * TOP_ANCHOR_Y;
    const dx = 2 * mt * (cx - x0) + 2 * t * (x1 - cx);
    const dy = 2 * mt * (cy - TOP_ANCHOR_Y) + 2 * t * (TOP_ANCHOR_Y - cy);
    return {
      x,
      y,
      angle: (Math.atan2(dy, dx) * 180) / Math.PI,
    };
  }

  function measureScene() {
    if (!stage) return;
    const width = Math.round(stage.clientWidth);
    if (!width || width < 2) return;

    sceneWidth = width;
    ropeSvg.setAttribute("viewBox", `0 0 ${width} 420`);
    ropeSvg.setAttribute("width", String(width));
    ropeSvg.setAttribute("height", "420");

    ensureEyelets();
    const groups = eyeletsRoot ? eyeletsRoot.querySelectorAll(".eyelet") : [];
    if (groups.length >= 2) {
      groups[0].setAttribute("transform", `translate(${EDGE_ANCHOR} ${TOP_ANCHOR_Y})`);
      groups[1].setAttribute(
        "transform",
        `translate(${width - EDGE_ANCHOR} ${TOP_ANCHOR_Y})`,
      );
    }

    lastFrameTime = 0;
    updateReminderPosition();
    updateScene(performance.now());
  }

  function updateScene(now) {
    if (destroyed || !sceneWidth) return;

    if (!lastFrameTime) lastFrameTime = now;
    const dt = clamp((now - lastFrameTime) / 16.6667, 0.2, 2.5);
    lastFrameTime = now;

    const extra = slotsRoot.querySelector(".gt-extra");
    const clips = slotsRoot.querySelectorAll(".gt-clip").length;
    const fitted = clips && !composerSlot;
    const slots = extra ? 4 : 3;
    const compact = fitted && (extra || sceneWidth < 1080);
    const zoom = compact ? Math.min(1, (sceneWidth - 96) / slots / 266) : 1;
    if (slotsRoot.style.getPropertyValue("--gt-scale") !== String(zoom)) {
      slotsRoot.style.setProperty("--gt-scale", String(zoom));
    }
    spring.target = BASE_SAG + Math.min(3, model.count + clips) * 12;

    if (reduceMotion) {
      spring.value += (spring.target - spring.value) * 0.24;
      spring.velocity = 0;
    } else {
      spring.velocity += (spring.target - spring.value) * 0.0125 * dt;
      spring.velocity *= Math.pow(0.936, dt);
      spring.value += spring.velocity * dt;
    }
    spring.value = clamp(spring.value, 16, 96);

    const path = curvePath(sceneWidth, spring.value);
    if (ropeShadow) ropeShadow.setAttribute("d", path.d);
    if (ropeBase) ropeBase.setAttribute("d", path.d);
    if (ropeBraid) ropeBraid.setAttribute("d", path.d);
    if (ropeGrip) ropeGrip.setAttribute("d", path.d);

    for (const record of slotRecords.values()) {
      const t = compact ? (record.slot - 0.5) / slots : record.t;
      const geometry = curvePoint(t, sceneWidth, spring.value);
      if (record.el.classList.contains("gt-occupied")) {
        record.el.style.setProperty("--gt-angle", (record.restTilt + geometry.angle * .9).toFixed(3) + "deg");
      }
      record.el.style.left = `${geometry.x.toFixed(2)}px`;
      record.el.style.top = `${geometry.y.toFixed(2)}px`;

      const note = record.noteEl
        ? model.notes.find((candidate) => candidate.slot === record.slot)
        : null;
      const state = note ? getPhysics(note.id, record.slot) : null;

      let breeze = 0;
      let offsetAngle = 0;

      if (state) {
        if (reduceMotion) {
          state.angle += (0 - state.angle) * 0.18;
          state.velocity = 0;
          offsetAngle = state.angle;
        } else {
          breeze = Math.sin(now * 0.00072 + state.phase) * 0.4; // gentle ±0.4°
          state.velocity +=
            ((breeze - state.angle) * 0.0065 - state.velocity * 0.048) * dt;
          state.angle += state.velocity * dt;
          state.angle = clamp(state.angle, -8.5, 8.5);
          offsetAngle = state.angle;
        }
      }

      if (record.pinWrap) {
        record.pinWrap.style.transform =
          `translateX(-50%) rotate(${(geometry.angle + offsetAngle * 0.4).toFixed(3)}deg)`;
      }

      if (record.noteEl) {
        const noteAngle = record.restTilt + geometry.angle * 0.9 + offsetAngle;
        record.noteEl.style.transform =
          `translateZ(0) rotate(${noteAngle.toFixed(3)}deg)`;
      }

      if (record.ghostEl) {
        record.ghostEl.style.transform =
          `rotate(${(record.restTilt * 0.24 + geometry.angle * 0.9).toFixed(3)}deg)`;
      }

      if (record.composerEl) {
        record.composerEl.style.transform =
          `rotate(${(geometry.angle * 0.66).toFixed(3)}deg)`;
      }
    }
    if (extra) {
      const g = curvePoint(.875, sceneWidth, spring.value);
      extra.style.left = g.x.toFixed(2) + "px";
      extra.style.top = g.y.toFixed(2) + "px";
      extra.style.setProperty("--gt-angle", (g.angle * .75).toFixed(3) + "deg");
      extra.querySelector(".pin-wrap").style.transform = "translateX(-50%) rotate(" + g.angle.toFixed(3) + "deg)";
    }
  }

  function getPhysics(noteId, slot) {
    let state = physics.get(noteId);
    if (!state) {
      state = {
        angle: 0,
        velocity: 0,
        phase: slot * 1.83 + 0.6,
      };
      physics.set(noteId, state);
    }
    return state;
  }

  function frame(now) {
    if (destroyed) return;
    updateScene(now);
    rafId = window.requestAnimationFrame(frame);
  }

  function refreshTimestamps() {
    const now = Date.now();
    if (now >= nextWakeAt) applyDrawer(drawerModel);
    for (const record of slotRecords.values()) {
      if (!record.noteEl) continue;
      const createdAt = record.noteEl.dataset.createdAt;
      const time = record.noteEl.querySelector(".note-time");
      if (!createdAt) continue;

      const ageInfo = getNoteAgeInfo(createdAt, now);
      record.noteEl.dataset.ageTier = ageInfo.tier;
      record.noteEl.classList.toggle("is-aging", ageInfo.tier !== "fresh");
      if (time) {
        time.textContent = ageInfo.label || formatTimestamp(createdAt, now);
      }
    }
    maybeRolloverDaily(now);
  }

  // ---------------------------------------------------------------------------
  // Model
  // ---------------------------------------------------------------------------

  function normalizeResonance(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.token !== "string") {
      return null;
    }
    const token = raw.token.trim().slice(0, 8);
    if (!token) return null;
    return {
      token,
      role: raw.role === "awaits" ? "awaits" : "feeds",
    };
  }

  function normalizeNotes(rawNotes) {
    if (!Array.isArray(rawNotes)) return [];
    const seenSlots = new Set();
    const notes = [];

    for (const raw of rawNotes) {
      if (!raw || typeof raw !== "object") continue;
      const slot = Number(raw.slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) continue;
      if (seenSlots.has(slot)) continue;
      seenSlots.add(slot);
      notes.push({
        id: String(raw.id || `slot-${slot}`),
        taskId: typeof raw.taskId === "string" ? raw.taskId : "",
        nextTaskId: typeof raw.nextTaskId === "string" ? raw.nextTaskId : "",
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
        slot,
        title: typeof raw.title === "string" ? raw.title : "未命名专注便签",
        detail: typeof raw.detail === "string" ? raw.detail : "",
        color: VALID_COLORS.has(raw.color) ? raw.color : SLOT_CONFIG[slot - 1].color,
        source: typeof raw.source === "string" ? raw.source : "manual",
        dailyId: typeof raw.dailyId === "string" ? raw.dailyId : "",
        projectId: typeof raw.projectId === "string" ? raw.projectId : "",
        projectTitle:
          typeof raw.projectTitle === "string" ? raw.projectTitle : "",
        projectColor: VALID_COLORS.has(raw.projectColor)
          ? raw.projectColor
          : VALID_COLORS.has(raw.color)
            ? raw.color
            : "",
        pocketId: typeof raw.pocketId === "string" ? raw.pocketId : "",
        pocketTitle: typeof raw.pocketTitle === "string" ? raw.pocketTitle : "",
        resonance: normalizeResonance(raw.resonance),
        resonanceStatus:
          typeof raw.resonanceStatus === "string" ? raw.resonanceStatus : "",
        resonanceKey:
          typeof raw.resonanceKey === "string" ? raw.resonanceKey : "",
        createdAt:
          typeof raw.createdAt === "string"
            ? raw.createdAt
            : new Date().toISOString(),
      });
    }

    return notes.sort((a, b) => a.slot - b.slot);
  }

  function applyModel(next) {
    if (!next) return false;
    const rawNotes = Array.isArray(next)
      ? next
      : Array.isArray(next.notes)
        ? next.notes
        : Array.isArray(next.currentNotes)
          ? next.currentNotes
          : null;

    if (!rawNotes) return false;

    const notes = normalizeNotes(rawNotes);
    const previousIds = new Set(model.notes.map((note) => note.id));
    const nextIds = new Set(notes.map((note) => note.id));
    window.focusLineSplit?.reconcile(notes);
    const previousCount = model.count;

    for (const note of notes) {
      keepEmptySlots.delete(note.slot);
      if (!previousIds.has(note.id)) {
        const state = getPhysics(note.id, note.slot);
        state.velocity += reduceMotion ? 0 : 2.35;
      }
    }

    for (const id of previousIds) {
      if (!nextIds.has(id)) physics.delete(id);
    }

    const count = notes.length;
    model = {
      notes,
      count,
      maxSlots: MAX_SLOTS,
      remainingSlots: Math.max(0, MAX_SLOTS - count),
      isFull: count >= MAX_SLOTS,
      canAdd: count < MAX_SLOTS,
    };

    if (count !== previousCount) {
      spring.velocity += reduceMotion ? 0 : (count - previousCount) * 0.42;
    }

    // If the note being edited was completed or removed elsewhere, close the
    // editor cleanly instead of leaving a card pinned to a vanished note.
    if (editingNoteId && !nextIds.has(editingNoteId)) {
      closeComposer();
      quietSyncNoteId = null;
    }

    renderAllSlots();
    renderDeckBays();
    refreshTimestamps();
    return true;
  }

  function applyPayloadState(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.state && Array.isArray(payload.state.notes)) {
      return applyModel(payload.state);
    }
    if (Array.isArray(payload.notes)) {
      return applyModel(payload);
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Local HTTP API
  // ---------------------------------------------------------------------------

  async function apiRequest(pathname, { method = "GET", body } = {}) {
    const options = {
      method,
      cache: "no-store",
      headers: {},
    };

    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }

    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
      options.signal = AbortSignal.timeout(6500);
    }

    const response = await fetch(`${apiBase}${pathname}`, options);
    let data = {};
    try {
      const text = await response.text();
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }

    return {
      response,
      status: response.status,
      data,
    };
  }

  async function refreshNotes({ quiet = true } = {}) {
    try {
      const result = await apiRequest("/api/notes");
      if (!result.response.ok || !result.data || !Array.isArray(result.data.notes)) {
        throw new Error(
          result.data?.error || `本地 API 返回了 HTTP ${result.status}`,
        );
      }
      applyModel(result.data);
      return result.data;
    } catch (error) {
      if (!quiet) {
        announce(`读取晾衣绳失败：${error.message}`);
        if (!isElectron) {
          showInspector(
            {
              ok: false,
              code: "API_UNAVAILABLE",
              error: error.message,
              hint: `请确认 http://127.0.0.1:${configPort} 正在运行。`,
            },
            "LOCAL API · 连接失败",
          );
        }
      }
      return null;
    }
  }

  async function postNote(payload) {
    return apiRequest("/api/notes", { method: "POST", body: payload });
  }

  // ---------------------------------------------------------------------------
  // Holding Tank drawer
  // ---------------------------------------------------------------------------

  function normalizeDrawerItems(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    const items = [];
    for (const [index, raw] of rawItems.entries()) {
      if (!raw || typeof raw !== "object") continue;
      items.push({
        id: String(raw.id || `drawer-${index}`),
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
        taskId: typeof raw.taskId === "string" ? raw.taskId : "",
        deferredUntil: typeof raw.deferredUntil === "string" ? raw.deferredUntil : "",
        waitingForAgent: raw.waitingForAgent === true,
        title:
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title
            : "未命名暂存事项",
        detail: typeof raw.detail === "string" ? raw.detail : "",
        color: typeof raw.color === "string" ? raw.color : "",
        source: typeof raw.source === "string" ? raw.source : "manual",
        parkedAt: typeof raw.parkedAt === "string" ? raw.parkedAt : "",
        reason: typeof raw.reason === "string" ? raw.reason : "",
        projectId: typeof raw.projectId === "string" ? raw.projectId : "",
        projectTitle:
          typeof raw.projectTitle === "string" ? raw.projectTitle : "",
        projectColor: VALID_COLORS.has(raw.projectColor)
          ? raw.projectColor
          : "",
        pocketId: typeof raw.pocketId === "string" ? raw.pocketId : "",
        pocketTitle: typeof raw.pocketTitle === "string" ? raw.pocketTitle : "",
        resonance: normalizeResonance(raw.resonance),
        resonanceStatus:
          typeof raw.resonanceStatus === "string" ? raw.resonanceStatus : "",
        resonanceKey:
          typeof raw.resonanceKey === "string" ? raw.resonanceKey : "",
      });
    }
    return items;
  }

  function updateDrawerBadge() {
    const count = drawerModel.count;
    if (drawerBadge) {
      drawerBadge.textContent = pad(count);
      drawerBadge.hidden = count === 0;
      drawerBadge.setAttribute(
        "aria-label",
        count > 0 ? `主线木匣中有 ${count} 条候补` : "主线木匣是空的",
      );
    }
    drawerTrigger?.classList.toggle("has-items", count > 0);
    drawerTrigger?.setAttribute(
      "title",
      count > 0 ? `主线木匣 · ${count} 条候补` : "主线木匣",
    );
  }

  function createDrawerItemElement(item, index) {
    const element = document.createElement("article");
    element.className = "drawer-item";
    element.dataset.drawerId = item.id;
    element.dataset.color = VALID_COLORS.has(item.color)
      ? item.color
      : ["cream", "sage", "apricot"][index % 3];
    element.setAttribute("role", "listitem");

    const source = sourceMeta(item.source);

    const number = document.createElement("span");
    number.className = index === 0 ? "drawer-slip-num is-next" : "drawer-slip-num";
    const numberValue = document.createElement("b");
    numberValue.textContent = pad(index + 1);
    number.appendChild(numberValue);
    if (index === 0) {
      const stamp = document.createElement("i");
      stamp.textContent = "候补";
      number.appendChild(stamp);
    }

    const copy = document.createElement("div");
    copy.className = "drawer-slip-copy";

    const title = document.createElement("p");
    title.className = "drawer-item-title";
    title.textContent = item.title;
    if (item.projectTitle) {
      const project = document.createElement("span");
      project.className = "drawer-item-project";
      project.textContent = `· ${item.projectTitle}`;
      project.title = item.projectTitle;
      title.append(project);
    }

    const detail = document.createElement("p");
    detail.className = "drawer-item-detail";
    detail.textContent = item.detail || item.reason || "";

    copy.append(title, detail);

    const slot = document.createElement("div");
    slot.className = "drawer-slip-slot";

    const sourceEl = document.createElement("span");
    sourceEl.className = "drawer-source";
    sourceEl.dataset.source = source.key;
    sourceEl.textContent = source.label;

    const actions = document.createElement("div");
    actions.className = "drawer-item-actions";

    const pullButton = document.createElement("button");
    pullButton.type = "button";
    pullButton.className = "drawer-action drawer-action--pull";
    pullButton.dataset.drawerPull = item.id;
    pullButton.innerHTML = `<svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M3 8L8 3M4 3h4v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>挂上</span>`;
    pullButton.setAttribute("title", "挂到晾衣绳上");
    pullButton.setAttribute("aria-label", `挂上「${item.title}」`);

    const completeButton = document.createElement("button");
    completeButton.type = "button";
    completeButton.className = "drawer-action drawer-action--complete";
    completeButton.dataset.drawerComplete = item.id;
    completeButton.innerHTML = `<svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.2 5.7l2.2 2.2 4.4-4.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>完成</span>`;
    completeButton.setAttribute("title", "直接完成（不上绳）");
    completeButton.setAttribute("aria-label", `直接完成「${item.title}」`);

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "drawer-action drawer-action--remove";
    removeButton.dataset.drawerRemove = item.id;
    removeButton.innerHTML = `<svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.6 2.6l5.8 5.8M8.4 2.6L2.6 8.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    removeButton.setAttribute("title", "从纸匣移除");
    removeButton.setAttribute("aria-label", `从暂存纸匣移除「${item.title}」`);

    actions.append(pullButton, completeButton, removeButton);
    slot.append(sourceEl, actions);
    element.append(number, copy, slot);
    return element;
  }

  // ---------------------------------------------------------------------------
  // Project dividers (长期主线隔板)
  // ---------------------------------------------------------------------------

  function normalizePockets(rawPockets) {
    if (!Array.isArray(rawPockets)) return [];
    const pockets = [];
    for (const [index, raw] of rawPockets.entries()) {
      if (!raw || typeof raw !== "object") continue;
      const activeSlots = Array.isArray(raw.activeSlots)
        ? raw.activeSlots
            .map((slot) => Number(slot))
            .filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= MAX_SLOTS)
            .sort((a, b) => a - b)
        : [];
      const drawerCount = Number.isInteger(raw.drawerCount)
        ? Math.max(0, raw.drawerCount)
        : 0;
      const activeNoteCount = Number.isInteger(raw.activeNoteCount)
        ? Math.max(0, raw.activeNoteCount)
        : 0;
      pockets.push({
        id: String(raw.id || `pocket-${index}`),
        title:
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title.trim()
            : "未命名牌袋",
        drawerCount,
        activeNoteCount,
        activeSlots,
        needsNextStep:
          typeof raw.needsNextStep === "boolean"
            ? raw.needsNextStep
            : drawerCount === 0 && activeNoteCount === 0,
      });
      if (pockets.length >= 12) break;
    }
    return pockets;
  }

  function normalizeProjects(rawProjects) {
    if (!Array.isArray(rawProjects)) return [];
    const projects = [];
    for (const [index, raw] of rawProjects.entries()) {
      if (!raw || typeof raw !== "object") continue;
      const drawerCount = Number.isInteger(raw.drawerCount)
        ? Math.max(0, raw.drawerCount)
        : 0;
      const activeNoteCount = Number.isInteger(raw.activeNoteCount)
        ? Math.max(0, raw.activeNoteCount)
        : 0;
      const activeSlots = Array.isArray(raw.activeSlots)
        ? raw.activeSlots
            .map((slot) => Number(slot))
            .filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= MAX_SLOTS)
            .sort((a, b) => a - b)
        : [];
      const pockets = normalizePockets(raw.pockets);
      projects.push({
        id: String(raw.id || `project-${index}`),
        title:
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title
            : "未命名主线",
        color: VALID_COLORS.has(raw.color) ? raw.color : "cream",
        status: raw.status === "archived" ? "archived" : "active",
        drawerCount,
        activeNoteCount,
        activeSlots,
        pockets,
        pocketCount: Number.isInteger(raw.pocketCount)
          ? Math.max(0, raw.pocketCount)
          : pockets.length,
        unassignedDrawerCount: Number.isInteger(raw.unassignedDrawerCount)
          ? Math.max(0, raw.unassignedDrawerCount)
          : 0,
        needsNextStep:
          typeof raw.needsNextStep === "boolean"
            ? raw.needsNextStep
            : raw.status !== "archived" &&
              drawerCount === 0 &&
              activeNoteCount === 0,
      });
    }
    return projects;
  }

  function activeProjects() {
    return projectsModel.projects.filter((project) => project.status === "active");
  }

  function applyProjects(next) {
    const rawProjects = Array.isArray(next)
      ? next
      : Array.isArray(next?.projects)
        ? next.projects
        : null;
    if (!rawProjects) return false;

    const projects = normalizeProjects(rawProjects);
    const activeCount = Number.isInteger(next?.activeCount)
      ? next.activeCount
      : projects.filter((project) => project.status === "active").length;
    projectsModel = {
      projects,
      activeCount,
      needsNextStepCount: Number.isInteger(next?.needsNextStepCount)
        ? next.needsNextStepCount
        : projects.filter((project) => project.needsNextStep).length,
      maxProjectBays: Number.isInteger(next?.maxProjectBays)
        ? next.maxProjectBays
        : 4,
      isBaysFull:
        typeof next?.isBaysFull === "boolean"
          ? next.isBaysFull
          : activeCount >= 4,
    };
    renderDeckBays();
    refreshGhostSlots();
    syncOpenComposerProjects();
    return true;
  }

  async function refreshProjects({ quiet = true } = {}) {
    try {
      const result = await apiRequest("/api/projects");
      if (
        !result.response.ok ||
        !result.data ||
        !Array.isArray(result.data.projects)
      ) {
        throw new Error(
          result.data?.error || `主线隔板返回了 HTTP ${result.status}`,
        );
      }
      applyProjects(result.data);
      return result.data;
    } catch (error) {
      if (!quiet) announce(`读取主线隔板失败：${error.message}`);
      return null;
    }
  }

  function captureBayDrafts() {
    focusedBayDraft = null;
    if (!deckBays) return;
    const active = document.activeElement;
    for (const input of deckBays.querySelectorAll("[data-draft-key]")) {
      const key = input.dataset.draftKey;
      if (!key) continue;
      if (input.value) bayDrafts.set(key, input.value);
      else bayDrafts.delete(key);
      if (input === active) {
        focusedBayDraft = {
          key,
          start: input.selectionStart,
          end: input.selectionEnd,
        };
      }
    }
    for (const el of deckBays.querySelectorAll("[data-scroll-key]")) {
      const key = el.dataset.scrollKey;
      if (!key) continue;
      if (el.scrollTop > 0) bayScrollPositions.set(key, el.scrollTop);
      else bayScrollPositions.delete(key);
    }
  }

  function findBayDraftInput(key) {
    if (!deckBays || !key) return null;
    for (const input of deckBays.querySelectorAll("[data-draft-key]")) {
      if (input.dataset.draftKey === key) return input;
    }
    return null;
  }

  function restoreBayDrafts() {
    if (!deckBays) return;
    for (const input of deckBays.querySelectorAll("[data-draft-key]")) {
      const key = input.dataset.draftKey;
      if (!key || !bayDrafts.has(key)) continue;
      const value = bayDrafts.get(key);
      if (input.value !== value) input.value = value;
    }
    for (const el of deckBays.querySelectorAll("[data-scroll-key]")) {
      const key = el.dataset.scrollKey;
      if (key && bayScrollPositions.has(key)) {
        el.scrollTop = bayScrollPositions.get(key);
      }
    }
    if (!focusedBayDraft) return;
    const saved = focusedBayDraft;
    window.requestAnimationFrame(() => {
      if (destroyed || !deckBays || !overlayOpen || !isDrawerOpen) return;
      const input = findBayDraftInput(saved.key);
      if (!input) return;
      if (bridge) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(saved.start, saved.end);
      } catch {
        // Some input types do not support selection ranges.
      }
    });
  }

  function deckSourceLabel(rawSource) {
    const source = sourceMeta(rawSource);
    if (source.key === "moss") return "MOSS";
    if (source.key === "antigravity") return "AGY";
    if (source.key === "manual") return "手写";
    if (source.key === "daily") return "日课";
    return source.label;
  }

  function bayItemsForProject(projectId) {
    return drawerModel.items.filter((item) => item.projectId === projectId);
  }

  function looseBayItems() {
    return drawerModel.items.filter((item) => !item.projectId);
  }

  function createBayHead(project, looseTitle = "") {
    const head = document.createElement("div");
    head.className = "bay-head";

    const title = document.createElement("span");
    title.className = "bay-title";
    title.textContent = project ? project.title : looseTitle;
    title.title = title.textContent;
    head.append(title);

    if (project && project.activeNoteCount > 0) {
      const slot = project.activeSlots[0] || 1;
      const badge = document.createElement("span");
      badge.className = "bay-on-rope";
      badge.textContent = project.activeNoteCount > 1
        ? `绳上 ${project.activeNoteCount} 张`
        : `绳上 ${pad(slot)}`;
      badge.title = `绳上 ${project.activeNoteCount} 张 · 夹位 ${project.activeSlots
        .map((value) => pad(value))
        .join(" / ")}`;
      const resonanceKeys = [
        ...new Set(
          model.notes
            .filter(
              (note) => note.projectId === project.id && note.resonanceKey,
            )
            .map((note) => note.resonanceKey),
        ),
      ];
      if (resonanceKeys.length > 0) {
        badge.dataset.resonanceKeys = resonanceKeys.join("|");
      }
      head.append(badge);
    }

    if (project && project.status !== "archived") {
      const isCreatingPocket = creatingPocketProjectId === project.id;
      const addPocket = document.createElement("button");
      addPocket.type = "button";
      addPocket.className = `bay-add-pocket-btn${isCreatingPocket ? " is-active" : ""}`;
      addPocket.dataset.openPocketCreate = project.id;
      addPocket.textContent = "+ 牌袋";
      addPocket.title = "在这一格内添一个并行牌袋";
      addPocket.setAttribute(
        "aria-label",
        `在「${project.title}」里添一个并行牌袋`,
      );
      addPocket.setAttribute(
        "aria-expanded",
        isCreatingPocket ? "true" : "false",
      );
      if (project.pockets.length >= 12) {
        addPocket.disabled = true;
        addPocket.title = "每条主线最多 12 个并行牌袋";
      }
      head.append(addPocket);
    }

    if (project) {
      const archive = document.createElement("button");
      archive.type = "button";
      archive.className = "bay-archive-btn";
      archive.dataset.projectArchive = project.id;
      archive.textContent = "结项";
      archive.title = `结项归档「${project.title}」`;
      archive.setAttribute("aria-label", `结项归档主线「${project.title}」`);
      head.append(archive);
    }

    return head;
  }

  function createBayForm(key, project, options = {}) {
    const form = document.createElement("form");
    form.className = "bay-form";
    form.autocomplete = "off";
    form.dataset.bayForm = "1";
    form.dataset.bayKey = key;
    if (project) form.dataset.projectId = project.id;
    if (options.pocketId) form.dataset.pocketId = options.pocketId;
    if (options.pocketKey) form.dataset.pocketKey = options.pocketKey;
    if (options.compact) form.classList.add("bay-form--pocket");

    const input = document.createElement("input");
    input.className = "bay-input";
    input.type = "text";
    input.name = "title";
    input.maxLength = 80;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dataset.draftKey = options.draftKey || key;
    input.value = bayDrafts.get(input.dataset.draftKey) || "";
    input.placeholder =
      options.placeholder ||
      (project ? "＋ 下一步 · 回车收入…" : "＋ 散笺 · 回车收入…");
    input.setAttribute(
      "aria-label",
      options.ariaLabel ||
        (project ? `往「${project.title}」记下一步` : "往散笺格记一张散笺"),
    );

    const submit = document.createElement("button");
    submit.className = "bay-form-submit";
    submit.type = "submit";
    submit.textContent = "↵";
    submit.title = "收入此格";
    submit.setAttribute("aria-label", "收入此格");

    form.append(input, submit);
    return form;
  }

  function createEmptyBayTrigger(slot) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bay-empty-trigger";
    button.dataset.openBayCreate = String(slot);
    button.setAttribute(
      "aria-label",
      `第 ${slot + 1} 格空主线格，开辟一条主线`,
    );

    const label = document.createElement("span");
    label.className = "bay-empty-slot";
    label.textContent = `空主线格 0${slot + 1}/04`;

    const call = document.createElement("span");
    call.className = "bay-empty-cta";
    call.textContent = "+ 开辟主线";

    const whisper = document.createElement("span");
    whisper.className = "bay-empty-whisper";
    whisper.textContent = "四格并行上限 · 散笺不占格";

    button.append(label, call, whisper);
    return button;
  }

  function createBayCreateForm(slot) {
    const form = document.createElement("form");
    form.className = "bay-create-form";
    form.autocomplete = "off";
    form.dataset.bayCreateForm = "1";
    form.dataset.baySlot = String(slot);

    const heading = document.createElement("span");
    heading.className = "bay-create-heading";
    heading.textContent = `开辟主线 · 0${slot + 1} 号格`;

    const titleInput = document.createElement("input");
    titleInput.className = "bay-create-input";
    titleInput.type = "text";
    titleInput.name = "projectTitle";
    titleInput.maxLength = 60;
    titleInput.autocomplete = "off";
    titleInput.spellcheck = false;
    titleInput.placeholder = "新主线名（如：奥德赛计划）…";
    titleInput.dataset.draftKey = `create:${slot}:title`;
    titleInput.value = bayDrafts.get(`create:${slot}:title`) || "";
    titleInput.setAttribute("aria-label", "新建主线名称");

    const stepInput = document.createElement("input");
    stepInput.className = "bay-create-step";
    stepInput.type = "text";
    stepInput.name = "firstStep";
    stepInput.maxLength = 80;
    stepInput.autocomplete = "off";
    stepInput.spellcheck = false;
    stepInput.placeholder = "第一步（可选），回车直接入格…";
    stepInput.dataset.draftKey = `create:${slot}:first`;
    stepInput.value = bayDrafts.get(`create:${slot}:first`) || "";
    stepInput.setAttribute("aria-label", "可选：这条主线的第一个微步骤");

    const swatches = document.createElement("div");
    swatches.className = "bay-create-swatches";
    swatches.setAttribute("role", "group");
    swatches.setAttribute("aria-label", "主线和纸色");
    for (const [color, label] of [
      ["cream", "奶油和纸"],
      ["sage", "鼠尾草和纸"],
      ["apricot", "杏色和纸"],
    ]) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = `composer-swatch${creatingBayColor === color ? " is-active" : ""}`;
      swatch.dataset.color = color;
      swatch.dataset.bayCreateColor = color;
      swatch.title = label;
      swatch.setAttribute("aria-label", label);
      swatch.setAttribute(
        "aria-pressed",
        creatingBayColor === color ? "true" : "false",
      );
      swatches.append(swatch);
    }

    const actions = document.createElement("div");
    actions.className = "bay-create-actions";

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "bay-create-submit";
    submit.textContent = "开辟 ↵";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "bay-create-cancel";
    cancel.dataset.cancelBayCreate = "1";
    cancel.textContent = "取消";

    actions.append(submit, cancel);

    const error = document.createElement("p");
    error.className = "bay-create-error";
    error.setAttribute("role", "alert");

    form.append(
      heading,
      titleInput,
      stepInput,
      swatches,
      actions,
      error,
    );
    return form;
  }

  function appendResonanceTrays(container, item, project) {
    if (!container || !item) return;
    if (activeStampTarget && activeStampTarget.id === item.id) {
      container.append(createStampTray(item, project));
    }
    if (activeMoveKind === "drawer" && activeMoveDrawerId === item.id && project) {
      container.append(createPocketMoveTray(item, project));
    }
  }

  function createMicroAction(label, datasetKey, datasetValue, title, extraClass = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `deck-card-action${extraClass ? " " + extraClass : ""}`;
    button.dataset[datasetKey] = datasetValue;
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
  }

  function createDeckTopCard(item, project) {
    const article = document.createElement("article");
    article.className = "deck-top-card";
    article.dataset.color = VALID_COLORS.has(item.color)
      ? item.color
      : VALID_COLORS.has(project?.color)
        ? project.color
        : "cream";
    if (item.resonanceKey) article.dataset.resonanceKey = item.resonanceKey;

    const topline = document.createElement("div");
    topline.className = "deck-card-topline";

    const index = document.createElement("span");
    index.className = "deck-card-index";
    index.textContent = "01 · 首步";

    const source = document.createElement("span");
    source.className = "deck-card-source";
    source.dataset.source = sourceMeta(item.source).key;
    source.textContent = deckSourceLabel(item.source);

    topline.append(index);
    const seal = item.resonance ? createResonanceSeal(item) : null;
    if (seal) topline.append(seal);
    topline.append(source);

    const title = document.createElement("h3");
    title.className = "deck-card-title";
    title.textContent = item.title || "未命名下一步";
    title.title = item.title || "";

    article.append(topline, title);

    if (item.detail) {
      const detail = document.createElement("p");
      detail.className = "deck-card-detail";
      detail.textContent = item.detail;
      detail.title = item.detail;
      article.append(detail);
    }

    const foot = document.createElement("div");
    foot.className = "deck-card-foot";

    const pull = document.createElement("button");
    pull.type = "button";
    pull.className = "deck-card-action";
    pull.dataset.drawerPull = item.id;
    pull.innerHTML = `<svg viewBox="0 0 11 11" width="10" height="10" fill="none" aria-hidden="true" focusable="false"><path d="M3 8L8 3M4 3h4v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>挂上</span>`;
    pull.title = "挂到晾衣绳上";
    pull.setAttribute("aria-label", `挂上「${item.title}」`);
    decorateDrawerPull(pull, item);

    const directDone = document.createElement("button");
    directDone.type = "button";
    directDone.className = "deck-card-action deck-card-action--complete";
    directDone.dataset.drawerComplete = item.id;
    directDone.innerHTML = `<svg viewBox="0 0 11 11" width="10" height="10" fill="none" aria-hidden="true" focusable="false"><path d="M2.2 5.7l2.2 2.2 4.4-4.6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg><span>完成</span>`;
    directDone.title = "直接完成（不上绳、不触发补位）";
    directDone.setAttribute("aria-label", `直接完成「${item.title}」`);

    foot.append(pull, directDone);
    foot.append(
      createMicroAction("印", "toggleStamp", item.id, `为「${item.title}」落信物印`),
    );
    if (project) {
      foot.append(
        createMicroAction("袋", "toggleMove", item.id, `把「${item.title}」移入并行牌袋`),
      );
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "deck-card-remove";
    remove.dataset.drawerRemove = item.id;
    remove.innerHTML = `<svg viewBox="0 0 11 11" width="10" height="10" fill="none" aria-hidden="true" focusable="false"><path d="M2.6 2.6l5.8 5.8M8.4 2.6L2.6 8.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    remove.title = "从木匣移除这一步";
    remove.setAttribute("aria-label", `从木匣移除「${item.title}」`);

    foot.append(remove);
    article.append(foot);
    appendResonanceTrays(article, item, project);
    return article;
  }

  function createDeckPeekCard(item) {
    const peek = document.createElement("div");
    peek.className = "deck-peek-card";
    if (item.resonanceKey) peek.dataset.resonanceKey = item.resonanceKey;

    const tag = document.createElement("span");
    tag.className = "deck-peek-tag";
    tag.textContent = "02 次步";

    const title = document.createElement("span");
    title.className = "deck-peek-title";
    title.textContent = item.title;
    title.title = item.title;

    peek.append(tag, title);
    return peek;
  }

  function createDeckEdges(count) {
    const edges = document.createElement("div");
    edges.className = "deck-stack-edges";
    edges.setAttribute("aria-hidden", "true");

    const layer = document.createElement("span");
    layer.className = "deck-edge-layer";
    edges.append(layer);

    if (count >= 4) {
      const deep = document.createElement("span");
      deep.className = "deck-edge-layer deck-edge-layer--deep";
      edges.append(deep);
    }

    return edges;
  }

  function createFanButton(key, count, expanded, hiddenItems = []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "deck-fan-btn";
    button.dataset.bayFan = key;
    button.setAttribute("aria-expanded", expanded ? "true" : "false");
    button.textContent = expanded
      ? "↑ 收拢牌堆"
      : count === 2 ? "翻看两张" : `底叠 ${count - 2} 张 · 翻看`;
    button.title = expanded ? "收回牌堆，只露最前两步" : "翻开这一格的整叠纸牌";
    const hiddenKeys = [
      ...new Set(hiddenItems.map((item) => item.resonanceKey).filter(Boolean)),
    ];
    if (!expanded && hiddenKeys.length > 0) {
      button.dataset.hiddenResonanceKeys = hiddenKeys.join("|");
    }
    return button;
  }

  function createFannedList(items, project = null, scrollKey = "") {
    const list = document.createElement("div");
    list.className = "bay-fanned-list";
    list.setAttribute("role", "list");
    if (scrollKey) list.dataset.scrollKey = `fanned:${scrollKey}`;

    for (const [index, item] of items.entries()) {
      const row = document.createElement("div");
      row.className = "bay-fanned-item";
      if (project) markPocketSource(row, item, project, "drawer");
      row.dataset.color = VALID_COLORS.has(item.color) ? item.color : "cream";
      row.setAttribute("role", "listitem");
      if (item.resonanceKey) row.dataset.resonanceKey = item.resonanceKey;

      const top = document.createElement("div");
      top.className = "bay-fanned-top";

      const number = document.createElement("span");
      number.className = "bay-fanned-index";
      number.textContent = pad(index + 1);

      const copy = document.createElement("div");
      copy.className = "bay-fanned-copy";

      const title = document.createElement("p");
      title.className = "bay-fanned-title";
      title.textContent = item.title;
      title.title = item.title;
      copy.append(title);

      if (item.detail) {
        const detail = document.createElement("p");
        detail.className = "bay-fanned-detail";
        detail.textContent = item.detail;
        copy.append(detail);
      }

      top.append(number, copy);

      const foot = document.createElement("div");
      foot.className = "bay-fanned-foot";
      if (item.resonance) foot.append(createResonanceSeal(item));

      const actions = document.createElement("div");
      actions.className = "bay-fanned-actions";

      const pull = document.createElement("button");
      pull.type = "button";
      pull.className = "bay-fanned-action";
      pull.dataset.drawerPull = item.id;
      pull.textContent = "挂上";
      pull.title = "挂到晾衣绳上";
      pull.setAttribute("aria-label", `挂上「${item.title}」`);
      decorateDrawerPull(pull, item);

      const directDone = document.createElement("button");
      directDone.type = "button";
      directDone.className = "bay-fanned-action bay-fanned-action--complete";
      directDone.dataset.drawerComplete = item.id;
      directDone.innerHTML = `<svg viewBox="0 0 10 10" width="8.5" height="8.5" fill="none" aria-hidden="true" focusable="false"><path d="M1.9 5.2l2 2 4.2-4.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>完成</span>`;
      directDone.title = "直接完成（不上绳、不触发补位）";
      directDone.setAttribute("aria-label", `直接完成「${item.title}」`);

      actions.append(pull, directDone);
      const stamp = document.createElement("button");
      stamp.type = "button";
      stamp.className = "bay-fanned-action";
      stamp.dataset.toggleStamp = item.id;
      stamp.textContent = "印";
      stamp.title = "落信物印";
      stamp.setAttribute("aria-label", `为「${item.title}」落信物印`);
      actions.append(stamp);
      if (project) {
        const move = document.createElement("button");
        move.type = "button";
        move.className = "bay-fanned-action";
        move.dataset.toggleMove = item.id;
        move.textContent = "袋";
        move.title = "移入并行牌袋";
        move.setAttribute("aria-label", `把「${item.title}」移入并行牌袋`);
        actions.append(move);
      }

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "bay-fanned-action bay-fanned-action--remove";
      remove.dataset.drawerRemove = item.id;
      remove.innerHTML = `<svg viewBox="0 0 10 10" width="8" height="8" fill="none" aria-hidden="true" focusable="false"><path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
      remove.title = "从木匣移除这一步";
      remove.setAttribute("aria-label", `从木匣移除「${item.title}」`);

      actions.append(remove);
      foot.append(actions);
      row.append(top, foot);
      list.append(row);

      if (
        (activeStampTarget && activeStampTarget.id === item.id) ||
        (activeMoveKind === "drawer" && activeMoveDrawerId === item.id)
      ) {
        const trayWrap = document.createElement("div");
        trayWrap.className = "bay-fanned-tray";
        appendResonanceTrays(trayWrap, item, project);
        list.append(trayWrap);
      }
    }

    return list;
  }

  function createBayStatusCard(project, slot) {
    const card = document.createElement("div");
    card.className = "bay-status-card";

    const hangingNote =
      model.notes.find((note) => note.projectId === project.id) || null;
    const needsNext = Boolean(project.needsNextStep);

    if (needsNext) card.classList.add("bay-status-card--pulse");

    const kicker = document.createElement("span");
    kicker.className = "bay-status-kicker";
    kicker.textContent = needsNext
      ? `0${slot + 1} 号夹 · 空匣续弦`
      : `绳上施工中 · 0${slot + 1} 号夹`;

    const head = document.createElement("div");
    head.className = "bay-status-head";

    if (needsNext) {
      const dot = document.createElement("span");
      dot.className = "bay-status-dot";
      dot.setAttribute("aria-hidden", "true");
      head.append(dot);
    }

    const title = document.createElement("p");
    title.className = "bay-status-title";
    title.textContent = needsNext
      ? "待问下一步"
      : hangingNote?.title || "绳上正推进这条主线";
    title.title = title.textContent;
    head.append(title);

    const text = document.createElement("p");
    text.className = "bay-status-text";
    text.textContent = needsNext
      ? "这条主线眼下的下一个最小问题是什么？"
      : "可在上方虚线处备好下一步";

    card.append(kicker, head, text);

    if (needsNext) {
      const actions = document.createElement("div");
      actions.className = "bay-status-actions";

      const write = document.createElement("button");
      write.type = "button";
      write.className = "bay-status-action";
      write.dataset.bayFocusInput = project.id;
      write.textContent = "写下一步";

      const archive = document.createElement("button");
      archive.type = "button";
      archive.className = "bay-status-action bay-status-action--quiet";
      archive.dataset.projectArchive = project.id;
      archive.textContent = "结项腾格";

      actions.append(write, archive);
      card.append(actions);
    }

    return card;
  }

  function createLooseEmptyCard() {
    const card = document.createElement("div");
    card.className = "bay-status-card bay-status-card--loose";

    const kicker = document.createElement("span");
    kicker.className = "bay-status-kicker";
    kicker.textContent = "散笺格 · 不占主线位";

    const title = document.createElement("p");
    title.className = "bay-status-title";
    title.textContent = "空散笺格";

    const text = document.createElement("p");
    text.className = "bay-status-text";
    text.textContent = "在上方记一张不归属任何主线的散笺";

    const actions = document.createElement("div");
    actions.className = "bay-status-actions";

    const write = document.createElement("button");
    write.type = "button";
    write.className = "bay-status-action";
    write.dataset.bayFocusInput = "loose";
    write.textContent = "写一张散笺";

    actions.append(write);
    card.append(kicker, title, text, actions);
    return card;
  }

  function createBayStack({ key, project, slot, items }) {
    const stack = document.createElement("div");
    stack.className = "bay-stack";
    const expanded = expandedBayKey === key;

    if (expanded && items.length > 0) {
      stack.append(
        createFannedList(items, project, key),
        createFanButton(key, items.length, true),
      );
      return stack;
    }

    if (items.length > 0) {
      stack.append(createDeckTopCard(items[0], project));
      if (items.length >= 2) stack.append(createDeckPeekCard(items[1]));
      if (items.length >= 2) {
        if (items.length >= 3) stack.append(createDeckEdges(items.length));
        stack.append(createFanButton(key, items.length, false, items.slice(2)));
      }
      return stack;
    }

    stack.append(
      project ? createBayStatusCard(project, slot) : createLooseEmptyCard(),
    );
    return stack;
  }

  function createStampTray(item, project) {
    const tray = document.createElement("div");
    tray.className = "stamp-tray";
    tray.dataset.stampTray = item.id;
    const role =
      activeStampTarget &&
      activeStampTarget.id === item.id &&
      activeStampTarget.role === "awaits"
        ? "awaits"
        : item.resonance?.role === "awaits"
          ? "awaits"
          : "feeds";
    tray.dataset.role = role;
    const projectId = project?.id || item.projectId || "";
    const used = resonanceTokensInBay(projectId, item.id);
    const draftKey = `stamp-custom:${item.id}`;
    const draft = bayDrafts.get(draftKey) || "";

    const roleButtons = [
      ["feeds", "产出 ▸"],
      ["awaits", "待 ◂"],
    ]
      .map(
        ([value, label]) =>
          `<button type="button" class="stamp-role-chip${role === value ? " is-active" : ""}" data-stamp-role="${value}" aria-pressed="${role === value ? "true" : "false"}">${label}</button>`,
      )
      .join("");

    const tokenButtons = ["甲", "乙", "丙", "丁"]
      .map((value) => {
        const isUsed = used.has(value);
        const active = item.resonance?.token === value;
        return `<button type="button" class="stamp-token${active ? " is-active" : ""}" data-stamp-token="${value}" aria-label="落印 ${value}" title="${isUsed ? "木匣里已有这枚信物" : `落印 ${value}`}">${value}${isUsed ? '<i class="stamp-used-dot"></i>' : ""}</button>`;
      })
      .join("");

    tray.innerHTML = `
      <span class="stamp-tray-label">合符印</span>
      <div class="stamp-tray-roles" role="group" aria-label="信物角色">${roleButtons}</div>
      <div class="stamp-tray-tokens" role="group" aria-label="信物短印">${tokenButtons}</div>
      <form class="stamp-tray-custom" data-stamp-form="${item.id}">
        <input class="stamp-tray-input" type="text" name="token" maxlength="8" autocomplete="off" spellcheck="false" data-draft-key="${escapeHtml(draftKey)}" placeholder="自定义短印" value="${escapeHtml(draft)}" aria-label="自定义信物短印" />
        <button type="submit" class="stamp-tray-apply">落印</button>
      </form>
      ${item.resonance ? `<button type="button" class="stamp-tray-clear" data-stamp-clear="${item.id}">抹去</button>` : ""}
    `;
    return tray;
  }

  function createPocketMoveTray(item, project, kind = "drawer") {
    const tray = document.createElement("div");
    tray.className = "pocket-move-tray";
    tray.dataset.moveTray = item.id;
    tray.dataset.moveKind = kind;
    const options = [
      `<button type="button" class="pocket-move-option${!item.pocketId ? " is-active" : ""}" data-move-pocket="" title="留在这条主线的未入袋主脉">主脉 · 未入袋</button>`,
    ];
    for (const pocket of project?.pockets || []) {
      const active = item.pocketId === pocket.id;
      options.push(
        `<button type="button" class="pocket-move-option${active ? " is-active" : ""}" data-move-pocket="${escapeHtml(pocket.id)}" title="${escapeHtml(pocket.title)}">${escapeHtml(pocket.title)}</button>`,
      );
    }
    if (project && (project.pockets?.length || 0) === 0) {
      options.push(
        `<button type="button" class="pocket-move-option" data-open-pocket-create="${escapeHtml(project.id)}" title="在这一格内先添一个并行牌袋">+ 添牌袋</button>`,
      );
    }
    tray.innerHTML = `
      <span class="stamp-tray-label">移入牌袋</span>
      <div class="pocket-move-options" role="group" aria-label="移入并行牌袋">${options.join("")}</div>
    `;
    return tray;
  }

  function markPocketSource(card, item, project, kind) {
    card.dataset.dragItem = item.id;
    card.dataset.moveKind = kind;
    card.draggable = project.pockets.length > 0;
    if (card.draggable) card.title = "拖到同一主线的牌袋，或点「袋」选择";
  }

  // A reference to a live clip is not a drawer item. Do not give it pull,
  // complete or delete controls, or change its slot when moving it.
  function createRopeTask(note, project) {
    const card = document.createElement("article");
    card.className = "bay-rope-task";
    markPocketSource(card, note, project, "notes");
    if (note.resonanceKey) card.dataset.resonanceKey = note.resonanceKey;
    const slot = document.createElement("span");
    slot.className = "pocket-on-rope";
    slot.textContent = `绳上 ${pad(note.slot)}`;
    const title = document.createElement("span");
    title.className = "bay-status-title";
    title.textContent = note.title;
    title.title = note.title;
    const move = createMicroAction("袋", "toggleMove", note.id,
      `为绳上第 ${note.slot} 张「${note.title}」选择牌袋`);
    card.append(slot, title, move);
    if (activeMoveKind === "notes" && activeMoveDrawerId === note.id) {
      card.append(createPocketMoveTray(note, project, "notes"));
    }
    return card;
  }

  function createPocketTopCard(item, project) {
    const card = document.createElement("article");
    card.className = "pocket-top-card";
    markPocketSource(card, item, project, "drawer");
    card.dataset.color = VALID_COLORS.has(item.color)
      ? item.color
      : VALID_COLORS.has(project?.color)
        ? project.color
        : "cream";
    if (item.resonanceKey) card.dataset.resonanceKey = item.resonanceKey;

    const title = document.createElement("h3");
    title.className = "pocket-card-title";
    title.textContent = item.title || "未命名下一步";
    title.title = item.title || "";
    card.append(title);

    const bar = document.createElement("div");
    bar.className = "pocket-card-bar";

    if (item.resonance) bar.append(createResonanceSeal(item));

    const source = document.createElement("span");
    source.className = "pocket-card-source";
    source.dataset.source = sourceMeta(item.source).key;
    source.textContent = deckSourceLabel(item.source);
    bar.append(source);

    const actions = document.createElement("div");
    actions.className = "pocket-card-actions";

    const pull = document.createElement("button");
    pull.type = "button";
    pull.className = "pocket-card-action";
    pull.dataset.drawerPull = item.id;
    pull.textContent = "挂上";
    pull.title = "挂到晾衣绳上";
    pull.setAttribute("aria-label", `挂上「${item.title}」`);
    decorateDrawerPull(pull, item);

    const directDone = document.createElement("button");
    directDone.type = "button";
    directDone.className = "pocket-card-action pocket-card-action--complete";
    directDone.dataset.drawerComplete = item.id;
    directDone.innerHTML = `<svg viewBox="0 0 10 10" width="8.5" height="8.5" fill="none" aria-hidden="true" focusable="false"><path d="M1.9 5.2l2 2 4.2-4.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>完成</span>`;
    directDone.title = "直接完成（不上绳、不触发补位）";
    directDone.setAttribute("aria-label", `直接完成「${item.title}」`);

    const stamp = document.createElement("button");
    stamp.type = "button";
    stamp.className = "pocket-card-action pocket-card-action--stamp";
    stamp.dataset.toggleStamp = item.id;
    stamp.textContent = "印";
    stamp.title = "落信物印";
    stamp.setAttribute("aria-label", `为「${item.title}」落信物印`);

    const move = document.createElement("button");
    move.type = "button";
    move.className = "pocket-card-action pocket-card-action--pocket";
    move.dataset.toggleMove = item.id;
    move.textContent = "袋";
    move.title = "移入并行牌袋";
    move.setAttribute("aria-label", `把「${item.title}」移入并行牌袋`);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pocket-card-remove";
    remove.dataset.drawerRemove = item.id;
    remove.innerHTML = `<svg viewBox="0 0 10 10" width="8" height="8" fill="none" aria-hidden="true" focusable="false"><path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    remove.title = "从木匣移除这一步";
    remove.setAttribute("aria-label", `从木匣移除「${item.title}」`);

    actions.append(pull, directDone, stamp, move, remove);
    bar.append(actions);
    card.append(bar);
    if (
      (activeStampTarget && activeStampTarget.id === item.id) ||
      (activeMoveKind === "drawer" && activeMoveDrawerId === item.id)
    ) {
      card.classList.add("is-tray-open");
    }
    appendResonanceTrays(card, item, project);
    return card;
  }

  function createCardPocketElement({
    project,
    pocket,
    pocketKey,
    pocketItems,
    unassigned = false,
  }) {
    const card = document.createElement("article");
    card.className = "card-pocket";
    if (unassigned) card.classList.add("card-pocket--unassigned");
    if (pocketItems.length === 0) card.classList.add("card-pocket--empty");
    card.dataset.pocketKey = pocketKey;
    if (pocket.id) card.dataset.pocketId = pocket.id;

    const expanded = unassigned || expandedPocketKeys.has(pocketKey);
    const hiddenItems = expanded ? [] : pocketItems.slice(1);
    const hiddenKeys = [
      ...new Set(hiddenItems.map((item) => item.resonanceKey).filter(Boolean)),
    ];
    if (hiddenKeys.length > 0) {
      card.dataset.hiddenResonanceKeys = hiddenKeys.join("|");
    }

    const head = document.createElement("div");
    head.className = "pocket-head";

    const stud = document.createElement("span");
    stud.className = "pocket-stud";
    stud.setAttribute("aria-hidden", "true");

    const title = document.createElement("span");
    title.className = "pocket-title";
    title.textContent = pocket.title;
    title.title = pocket.title;

    head.append(stud, title);

    const ropeNotes = model.notes.filter((note) =>
      note.projectId === project.id && (unassigned
        ? !project.pockets.some((entry) => entry.id === note.pocketId)
        : note.pocketId === pocket.id),
    );
    if (ropeNotes.length) card.classList.remove("card-pocket--empty");
    if (unassigned) {
      const count = document.createElement("span");
      count.className = "pocket-count";
      count.textContent = pocketItems.length || ropeNotes.length
        ? `${pocketItems.length + ropeNotes.length} 张`
        : "拖回这里";
      head.append(count);
    }

    if (!unassigned && pocketItems.length > 1) {
      const depth = document.createElement("button");
      depth.type = "button";
      depth.className = "pocket-depth-btn";
      depth.dataset.pocketDepth = pocketKey;
      depth.setAttribute("aria-expanded", expanded ? "true" : "false");
      depth.textContent = expanded
        ? "↑ 收拢"
        : `叠 ${pocketItems.length - 1}`;
      depth.title = expanded
        ? "收回袋口，只露首步"
        : `翻开这一袋里的整叠纸牌`;
      if (hiddenKeys.length > 0) {
        depth.dataset.hiddenResonanceKeys = hiddenKeys.join("|");
      }
      head.append(depth);
    }

    const addStep = document.createElement("button");
    addStep.type = "button";
    addStep.className = "pocket-icon-btn";
    addStep.dataset.openPocketStep = pocketKey;
    addStep.textContent = "＋";
    addStep.title = "往这一袋里添一步";
    addStep.setAttribute("aria-label", `往「${pocket.title}」添一步`);
    head.append(addStep);

    if (!unassigned && pocket.id) {
      const removePocketBtn = document.createElement("button");
      removePocketBtn.type = "button";
      removePocketBtn.className = "pocket-icon-btn pocket-remove-btn";
      removePocketBtn.dataset.pocketRemove = pocket.id;
      removePocketBtn.dataset.projectId = project.id;
      removePocketBtn.innerHTML =
        '<svg viewBox="0 0 10 10" width="8" height="8" fill="none" aria-hidden="true"><path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>';
      removePocketBtn.title = "拆去此牌袋（袋内便签归回主脉）";
      removePocketBtn.setAttribute(
        "aria-label",
        `拆去牌袋「${pocket.title}」`,
      );
      head.append(removePocketBtn);
    }

    card.append(head);

    // Keep every live clip accessible even when its drawer stack is folded.
    const body = document.createElement("div");
    body.className = "pocket-contents";
    if (unassigned) body.dataset.scrollKey = `unassigned:${project.id}`;
    for (const note of ropeNotes) body.append(createRopeTask(note, project));
    card.append(body);
    if (expanded && pocketItems.length > 0) {
      const fanned = createFannedList(pocketItems, project, pocketKey);
      fanned.classList.add("pocket-fanned-list");
      body.append(fanned);
      if (!unassigned) {
        const collapse = document.createElement("button");
        collapse.type = "button";
        collapse.className = "pocket-step-add";
        collapse.dataset.pocketDepth = pocketKey;
        collapse.textContent = "↑ 收拢袋口";
        card.append(collapse);
      }
    } else if (pocketItems.length > 0) {
      body.append(createPocketTopCard(pocketItems[0], project));
      if (pocketItems.length === 1) {
        const lip = document.createElement("div");
        lip.className = "pocket-lip-cuff pocket-lip-cuff--slim";
        lip.setAttribute("aria-hidden", "true");
        card.append(lip);
      } else {
        const lip = document.createElement("button");
        lip.type = "button";
        lip.className = "pocket-lip-cuff";
        lip.dataset.pocketFan = pocketKey;
        lip.title = "翻开这一袋的深层纸牌";
        const tag = document.createElement("span");
        tag.className = "pocket-lip-tag";
        tag.textContent = "02 ·";
        const lipTitle = document.createElement("span");
        lipTitle.className = "pocket-lip-title";
        lipTitle.textContent = pocketItems[1].title;
        lipTitle.title = pocketItems[1].title;
        if (pocketItems[1].resonanceKey) {
          lip.dataset.resonanceKey = pocketItems[1].resonanceKey;
        }
        lip.append(tag, lipTitle);
        card.append(lip);
      }
    } else if (!unassigned && !ropeNotes.length) {
      const hint = document.createElement("p");
      hint.className = "pocket-empty-hint";
      hint.textContent = "空袋 · 先写下这一支能动手的第一步";
      card.append(hint);
      const add = document.createElement("button");
      add.type = "button";
      add.className = "pocket-step-add";
      add.dataset.openPocketStep = pocketKey;
      add.textContent = "＋ 添一步";
      card.append(add);
    }

    if (openPocketInputKey === pocketKey) {
      card.append(
        createBayForm(pocketKey, project, {
          pocketId: pocket.id || "",
          pocketKey,
          draftKey: `pocket-step:${pocketKey}`,
          compact: true,
          placeholder: "＋ 这一步 · 回车收入…",
          ariaLabel: `往「${pocket.title}」记下一步`,
        }),
      );
    }

    return card;
  }

  function createPocketCreateForm(project) {
    const form = document.createElement("form");
    form.className = "pocket-create-form";
    form.autocomplete = "off";
    form.dataset.pocketCreateForm = project.id;

    const input = document.createElement("input");
    input.className = "pocket-create-input";
    input.type = "text";
    input.name = "title";
    input.maxLength = 36;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dataset.draftKey = `pocket-create:${project.id}`;
    input.value = bayDrafts.get(input.dataset.draftKey) || "";
    input.placeholder = "新牌袋名（如：改简历·找公司）…";
    input.setAttribute("aria-label", "新并行牌袋名称");

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "pocket-create-submit";
    submit.textContent = "＋";
    submit.title = "添入牌袋";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "pocket-create-cancel";
    cancel.dataset.cancelPocketCreate = "1";
    cancel.textContent = "×";
    cancel.title = "取消";

    const error = document.createElement("p");
    error.className = "pocket-create-error";
    error.setAttribute("role", "alert");

    form.append(input, submit, cancel, error);
    return form;
  }

  function renderProjectPocketsBay(bay, project, slot, items) {
    bay.append(createBayHead(project));
    if (creatingPocketProjectId === project.id) {
      bay.append(createPocketCreateForm(project));
    }

    const rail = document.createElement("div");
    rail.className = "bay-pockets-rail";
    const pockets = document.createElement("div");
    pockets.className = "bay-pocket-list";
    pockets.dataset.scrollKey = `rail:${project.id}`;

    const pocketIds = new Set(project.pockets.map((pocket) => pocket.id));
    const unassigned = items.filter(
      (item) => !item.pocketId || !pocketIds.has(item.pocketId),
    );
    // Always keep a return target, even after the last loose card is moved.
    rail.append(
      createCardPocketElement({
        project,
        pocket: { id: "", title: "主脉 · 未入袋" },
        pocketKey: `${project.id}:unassigned`,
        pocketItems: unassigned,
        unassigned: true,
      }),
    );

    for (const pocket of project.pockets) {
      const pocketItems = items.filter(
        (item) => (item.pocketId || "") === pocket.id,
      );
      pockets.append(
        createCardPocketElement({
          project,
          pocket,
          pocketKey: `${project.id}:${pocket.id}`,
          pocketItems,
        }),
      );
    }

    const add = document.createElement("button");
    add.type = "button";
    add.className = "pocket-rail-add";
    add.dataset.openPocketCreate = project.id;
    add.textContent = "+ 添一个并行牌袋";
    if (project.pockets.length >= 12) {
      add.disabled = true;
      add.textContent = "已达到 12 个牌袋上限";
    }
    pockets.append(add);
    rail.append(pockets);

    bay.append(rail);
    return bay;
  }

  function submitStampTrayForm(form) {
    if (!form) return;
    const itemId = form.dataset.stampForm || "";
    const item = drawerModel.items.find((candidate) => candidate.id === itemId);
    if (!item) return;
    const input = form.querySelector('input[name="token"]');
    const token = (input?.value || "").trim().slice(0, 8);
    if (!token) {
      input?.focus({ preventScroll: true });
      return;
    }
    const tray = form.closest(".stamp-tray");
    void stampDrawerItem(item, token, tray?.dataset.role || "feeds");
  }

  async function stampDrawerItem(item, token, role) {    if (!item) return;
    const cleanToken = String(token || "").trim().slice(0, 8);
    if (!cleanToken) return;
    const cleanRole = role === "awaits" ? "awaits" : "feeds";
    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}`,
        {
          method: "PATCH",
          body: { resonance: { token: cleanToken, role: cleanRole } },
        },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `落印失败（HTTP ${result.status}）`);
      }
      bayDrafts.delete(`stamp-custom:${item.id}`);
      activeStampTarget = null;
      await Promise.all([refreshDrawer(), refreshNotes(), refreshProjects()]);
      announce(
        `已为「${item.title}」落下${
          cleanRole === "awaits" ? "待〔" : "产出 ▸ "
        }${cleanToken}${cleanRole === "awaits" ? "〕" : ""}。`,
      );
    } catch (error) {
      announce(`落信物印失败：${error.message}`);
      await refreshDrawer();
    }
  }

  async function clearDrawerResonance(item) {
    if (!item) return;
    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}`,
        { method: "PATCH", body: { resonance: null } },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `抹去失败（HTTP ${result.status}）`);
      }
      activeStampTarget = null;
      await Promise.all([refreshDrawer(), refreshNotes(), refreshProjects()]);
      announce(`已抹去「${item.title}」的信物印。`);
    } catch (error) {
      announce(`抹去信物印失败：${error.message}`);
      await refreshDrawer();
    }
  }

  function moveSource(kind, id) {
    const items = kind === "notes" ? model.notes : drawerModel.items;
    return items.find((item) => item.id === id);
  }

  async function moveIntoPocket(kind, item, pocketId, restoreFocus = false) {
    const key = `${kind}:${item.id}`;
    const project = activeProjects().find((entry) => entry.id === item.projectId);
    const pocket = project?.pockets.find((entry) => entry.id === pocketId);
    if (!project || (pocketId && !pocket) || movingItems.has(key)) return;
    if (item.pocketId === pocketId) {
      activeMoveDrawerId = null;
      renderDeckBays();
      return;
    }
    movingItems.add(key);
    try {
      // Patch only membership, in place. The store compares this version under
      // its lock, including updates committed between drag start and drop.
      const result = await apiRequest(`/api/${kind}/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: { pocketId: pocketId || null, expectedUpdatedAt: item.updatedAt },
      });
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || "任务已变化，请重新选择");
      }
      if (activeMoveDrawerId === item.id && activeMoveKind === kind) activeMoveDrawerId = null;
      // Reveal the moved card even if it sorts behind another card in this pocket.
      if (pocket && kind === "drawer") expandedPocketKeys.add(`${project.id}:${pocket.id}`);
      await Promise.all([kind === "notes" ? refreshNotes() : refreshDrawer(), refreshProjects()]);
      const destination = pocket ? `「${pocket.title}」` : "主脉 · 未入袋";
      announce(`已将「${item.title}」移至${destination}。`);
      const group = Array.from(deckBays.querySelectorAll("[data-pocket-key]")).find(
        (el) => el.dataset.pocketKey === `${project.id}:${pocketId || "unassigned"}`,
      );
      if (group && isDrawerOpen) {
        const moved = Array.from(group.querySelectorAll("[data-drag-item]")).find(
          (el) => el.dataset.dragItem === item.id && el.dataset.moveKind === kind,
        );
        moved?.scrollIntoView({ block: "nearest", inline: "nearest" });
        if (restoreFocus && document.activeElement === document.body) {
          (moved?.querySelector("[data-toggle-move]") || group.querySelector("button"))?.focus();
        }
      }
    } catch (error) {
      announce(`移入牌袋失败：${error.message}`);
      showCalmReminder("未能移入牌袋", error.message);
      await Promise.all([refreshNotes(), refreshDrawer(), refreshProjects()]);
    } finally {
      movingItems.delete(key);
    }
  }

  function clearPocketDrag() {
    if (!pocketDrag) return;
    pocketDrag.source.classList.remove("is-moving-card");
    pocketDrag.target?.classList.remove("is-pocket-target");
    pocketDrag = null;
  }

  function bindPocketDrag() {
    if (!deckBays) return;
    // Carry only a marker. Never import text, a file or an ID from a drop.
    const marker = "application/x-focus-line-pocket";
    let pressedControl = null;
    deckBays.addEventListener("pointerdown", (event) => {
      pressedControl = event.target.closest("button,input,textarea,select,[contenteditable]");
    }, true);
    deckBays.addEventListener("pointerup", () => { pressedControl = null; });
    deckBays.addEventListener("dragstart", (event) => {
      const source = event.target.closest("[data-drag-item]");
      if (!source) return;
      const kind = source.dataset.moveKind;
      const item = moveSource(kind, source.dataset.dragItem);
      if (!source.draggable || !item || !isDrawerOpen || !event.dataTransfer ||
          source.contains(pressedControl) || event.target.closest("button,input,textarea") ||
          movingItems.has(`${kind}:${item.id}`)) {
        event.preventDefault();
        return;
      }
      clearPocketDrag();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(marker, "move");
      pocketDrag = { source, kind, item, target: null };
      source.classList.add("is-moving-card");
    });

    function targetFor(event) {
      const group = event.target.closest(".card-pocket");
      if (!group || !pocketDrag || !isDrawerOpen || !pocketDrag.source.isConnected) return null;
      const { item } = pocketDrag;
      if (event.target.closest("input,textarea,[contenteditable]") ||
          group.closest("[data-bay-key]")?.dataset.bayKey !== item.projectId ||
          (group.dataset.pocketId || "") === item.pocketId) return null;
      return group;
    }

    deckBays.addEventListener("dragover", (event) => {
      if (!pocketDrag || !event.dataTransfer) return;
      const target = targetFor(event);
      if (pocketDrag.target !== target) {
        pocketDrag.target?.classList.remove("is-pocket-target");
        target?.classList.add("is-pocket-target");
        pocketDrag.target = target;
      }
      // The list may be longer than the bay. Keep the loose cards fixed and
      // scroll only this project's destinations when hovering its edge.
      const list = event.target.closest(".bay-pocket-list");
      if (list && list.closest("[data-bay-key]")?.dataset.bayKey === pocketDrag.item.projectId) {
        const rect = list.getBoundingClientRect();
        if (event.clientY < rect.top + 16) list.scrollTop -= 18;
        else if (event.clientY > rect.bottom - 16) list.scrollTop += 18;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = target ? "move" : "none";
    });
    deckBays.addEventListener("dragleave", (event) => {
      const target = pocketDrag?.target;
      if (target && !target.contains(event.relatedTarget)) {
        target.classList.remove("is-pocket-target");
        pocketDrag.target = null;
      }
    });
    deckBays.addEventListener("drop", (event) => {
      if (!pocketDrag) return;
      event.preventDefault();
      const target = targetFor(event);
      const { kind, item } = pocketDrag;
      clearPocketDrag();
      if (target && event.dataTransfer?.getData(marker) === "move") {
        void moveIntoPocket(kind, item, target.dataset.pocketId || "");
      }
    });
    deckBays.addEventListener("dragend", clearPocketDrag);
  }

  async function submitPocketCreateForm(form) {
    if (!form) return;
    const projectId = form.dataset.pocketCreateForm || "";
    const input = form.querySelector(".pocket-create-input");
    const submit = form.querySelector(".pocket-create-submit");
    const title = (input?.value || "").trim();
    const error = form.querySelector(".pocket-create-error");
    if (error) error.textContent = "";
    if (!projectId) return;
    if (!title) {
      if (error) error.textContent = "先给这个牌袋起个名字。";
      input?.focus({ preventScroll: true });
      return;
    }
    if (submit) submit.disabled = true;
    try {
      const result = await apiRequest(
        `/api/projects/${encodeURIComponent(projectId)}/pockets`,
        { method: "POST", body: { title } },
      );
      if (!result.response.ok || !result.data.ok) {
        if (error) {
          error.textContent =
            result.data.error || `添入牌袋失败（HTTP ${result.status}）`;
        }
        return;
      }
      const draftKey = `pocket-create:${projectId}`;
      if (input) input.value = "";
      bayDrafts.delete(draftKey);
      creatingPocketProjectId = null;
      await Promise.all([refreshProjects(), refreshDrawer()]);
      bayDrafts.delete(draftKey);
      const settledInput = findBayDraftInput(draftKey);
      if (settledInput) settledInput.value = "";
      showCalmReminder(
        `已添入并行牌袋「${result.data.pocket?.title || title}」`,
        "同一格里的几条支线现在可以并排推进",
        3600,
      );
      announce(`已添入并行牌袋「${result.data.pocket?.title || title}」。`);
    } catch (err) {
      if (error) error.textContent = `无法连接本地服务：${err.message}`;
    } finally {
      if (!destroyed && submit && submit.isConnected) {
        submit.disabled = false;
      }
    }
  }

  async function removeProjectPocket(projectId, pocketId, button) {
    if (!projectId || !pocketId) return;
    if (button && button.dataset.busy === "1") return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }
    try {
      const result = await apiRequest(
        `/api/projects/${encodeURIComponent(projectId)}/pockets/${encodeURIComponent(pocketId)}`,
        { method: "DELETE" },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(
          result.data.error || `拆去牌袋失败（HTTP ${result.status}）`,
        );
      }
      expandedPocketKeys.delete(`${projectId}:${pocketId}`);
      if (openPocketInputKey === `${projectId}:${pocketId}`) {
        openPocketInputKey = null;
      }
      await Promise.all([refreshProjects(), refreshDrawer()]);
      showCalmReminder("已拆去牌袋", "原袋内便签仍安全保留在该主线中", 3200);
    } catch (error) {
      announce(`拆去牌袋失败：${error.message}`);
    } finally {
      if (!destroyed && button && button.isConnected) {
        delete button.dataset.busy;
        button.disabled = false;
      }
    }
  }

  function createDeckBay({ slot, project = null, loose = false }) {
    const bay = document.createElement("section");
    bay.className = "deck-bay";

    if (loose) {
      bay.classList.add("deck-bay--loose");
      bay.dataset.bayKey = "loose";
      const items = looseBayItems();
      bay.append(
        createBayHead(null, "散笺"),
        createBayForm("loose", null),
        createBayStack({ key: "loose", project: null, slot, items }),
      );
      return bay;
    }

    if (!project) {
      bay.classList.add("deck-bay--empty");
      bay.dataset.bayKey = `empty:${slot}`;
      bay.append(
        creatingBaySlot === slot
          ? createBayCreateForm(slot)
          : createEmptyBayTrigger(slot),
      );
      return bay;
    }

    bay.dataset.bayKey = project.id;
    const items = bayItemsForProject(project.id);
    if (project.pockets.length > 0) {
      return renderProjectPocketsBay(bay, project, slot, items);
    }
    bay.append(createBayHead(project));
    if (creatingPocketProjectId === project.id) {
      bay.append(createPocketCreateForm(project));
    }
    bay.append(createBayForm(project.id, project));
    const ropeNotes = model.notes.filter((note) => note.projectId === project.id);
    if (ropeNotes.length) {
      const live = document.createElement("div");
      live.className = "bay-rope-list";
      live.dataset.scrollKey = `rope:${project.id}`;
      for (const note of ropeNotes) live.append(createRopeTask(note, project));
      bay.append(live);
    }
    if (creatingPocketProjectId === project.id && items.length) {
      bay.append(createFannedList(items, project, project.id));
    } else if (items.length || !ropeNotes.length) {
      bay.append(createBayStack({ key: project.id, project, slot, items }));
    }
    return bay;
  }

  function renderDeckBays() {
    if (!deckBays) return;
    // A refreshed snapshot invalidates the source DOM and any in-flight drag.
    clearPocketDrag();
    captureBayDrafts();

    const projects = activeProjects().slice(0, 4);
    if (
      expandedBayKey &&
      expandedBayKey !== "loose" &&
      !projects.some((project) => project.id === expandedBayKey)
    ) {
      expandedBayKey = null;
    }
    if (
      creatingBaySlot !== null &&
      (creatingBaySlot < 0 ||
        creatingBaySlot > 3 ||
        projects.length > creatingBaySlot)
    ) {
      creatingBaySlot = null;
    }

    const pocketKeys = new Set();
    for (const project of projects) {
      pocketKeys.add(`${project.id}:unassigned`);
      for (const pocket of project.pockets) {
        pocketKeys.add(`${project.id}:${pocket.id}`);
      }
    }
    for (const key of [...expandedPocketKeys]) {
      if (!pocketKeys.has(key)) expandedPocketKeys.delete(key);
    }
    if (
      creatingPocketProjectId &&
      !projects.some((project) => project.id === creatingPocketProjectId)
    ) {
      creatingPocketProjectId = null;
    }
    if (openPocketInputKey && !pocketKeys.has(openPocketInputKey)) {
      openPocketInputKey = null;
    }
    if (
      activeStampTarget &&
      !drawerModel.items.some((item) => item.id === activeStampTarget.id)
    ) {
      activeStampTarget = null;
    }
    if (
      activeMoveDrawerId &&
      !moveSource(activeMoveKind, activeMoveDrawerId)
    ) {
      activeMoveDrawerId = null;
    }

    const bays = [];
    for (let slot = 0; slot < 4; slot += 1) {
      bays.push(createDeckBay({ slot, project: projects[slot] || null }));
    }
    bays.push(createDeckBay({ slot: 4, loose: true }));

    deckBays.replaceChildren(...bays);
    restoreBayDrafts();
    applyActiveResonance();

    if (drawerMeta) {
      drawerMeta.textContent = `主线 ${projects.length}/4 格 · 候补 ${pad(
        drawerModel.count,
      )} 步`;
    }
  }

  function applyDrawer(next) {
    if (!next || typeof next !== "object") return false;
    const rawItems = Array.isArray(next.items)
      ? next.items
      : Array.isArray(next.drawer?.items)
        ? next.drawer.items
        : null;
    if (!rawItems) return false;

    const items = normalizeDrawerItems(rawItems);
    const count =
      Number.isInteger(next.count) && next.count >= 0
        ? next.count
        : items.length;
    drawerModel = { items, count };
    nextWakeAt = Infinity;
    const now = Date.now();
    for (const item of items) {
      const wakeAt = Date.parse(item.deferredUntil);
      if (wakeAt > now) nextWakeAt = Math.min(nextWakeAt, wakeAt);
    }
    for (const note of model.notes) {
      const el = slotRecords.get(note.slot)?.noteEl;
      if (el?.dataset.noteId === note.id) updateNextControls(el, note);
    }
    renderDeckBays();
    refreshGhostSlots();
    updateDrawerBadge();
    return true;
  }

  function applyDrawerPayload(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (Array.isArray(payload.items)) return applyDrawer(payload);
    if (payload.drawer && Array.isArray(payload.drawer.items)) {
      return applyDrawer(payload.drawer);
    }
    return false;
  }

  async function refreshDrawer({ quiet = true } = {}) {
    try {
      const result = await apiRequest("/api/drawer");
      if (
        !result.response.ok ||
        !result.data ||
        !Array.isArray(result.data.items)
      ) {
        throw new Error(
          result.data?.error || `暂存抽屉返回了 HTTP ${result.status}`,
        );
      }
      applyDrawer(result.data);
      return result.data;
    } catch (error) {
      if (!quiet) announce(`读取暂存抽屉失败：${error.message}`);
      return null;
    }
  }

  function applyDrawerOpenState(open) {
    isDrawerOpen = Boolean(open);
    if (!isDrawerOpen) clearPocketDrag();
    app?.classList.toggle("drawer-open", isDrawerOpen);
    holdingDrawer?.classList.toggle("is-open", isDrawerOpen);
    drawerTrigger?.classList.toggle("is-open", isDrawerOpen);
    drawerTrigger?.setAttribute("aria-expanded", isDrawerOpen ? "true" : "false");
    drawerTrigger?.setAttribute(
      "aria-label",
      isDrawerOpen ? "收起主线木匣" : "拉下主线木匣",
    );
    holdingDrawer?.setAttribute("aria-hidden", isDrawerOpen ? "false" : "true");
    drawerTrigger?.classList.toggle("is-dimmed", isDailyOpen);
    dailyTrigger?.classList.toggle("is-dimmed", isDrawerOpen);
  }

  function openDrawer() {
    if (isDrawerOpen) return;
    if (isDailyOpen) closeDaily();
    applyDrawerOpenState(true);
    syncPanelBridgeState();
    setOpenState(true);
    if (!isElectron) {
      manualPreviewClosed = false;
      previewHoverArmed = true;
    }
    if (bridge) setInteractive(true, true);
    renderDeckBays();
    void refreshDrawer();
    void refreshProjects();
    announce("已拉下五格主线木匣。");
  }

  function closeDrawer() {
    if (!isDrawerOpen) return;
    if (
      preservedInputState?.input &&
      holdingDrawer?.contains(preservedInputState.input)
    ) {
      preservedInputState = null;
    }
    applyDrawerOpenState(false);
    syncPanelBridgeState();
    if (bridge) setInteractive(composerSlot !== null, true);
    announce("已收起五格主线木匣。");
  }

  function toggleDrawer() {
    if (isDrawerOpen) closeDrawer();
    else openDrawer();
  }

  function focusBayInput(key) {
    if (!deckBays || !key) return;
    const bay = Array.from(deckBays.children).find(
      (element) => element.dataset.bayKey === key,
    );
    const input = bay?.querySelector(".bay-input");
    if (!input || destroyed) return;
    if (bridge) {
      setInteractive(true, true);
      bridge.focusWindow();
    }
    input.focus({ preventScroll: true });
    const length = input.value.length;
    try {
      input.setSelectionRange(length, length);
    } catch {
      // Some input types do not support selection ranges.
    }
  }

  function openBayCreate(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) return;
    creatingBaySlot = slot;
    creatingBayColor = "sage";
    renderDeckBays();
    window.requestAnimationFrame(() => {
      if (destroyed || !deckBays) return;
      const form = deckBays.querySelector(".bay-create-form");
      const input = form?.querySelector('input[name="projectTitle"]');
      if (!input) return;
      if (bridge) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
      input.focus({ preventScroll: true });
    });
  }

  function cancelBayCreate() {
    const slot = creatingBaySlot;
    creatingBaySlot = null;
    renderDeckBays();
    if (slot !== null) {
      bayDrafts.delete(`create:${slot}:title`);
      bayDrafts.delete(`create:${slot}:first`);
    }
  }

  function openPocketCreate(projectId) {
    if (!projectId) return;
    activeMoveDrawerId = null;
    activeStampTarget = null;
    creatingPocketProjectId = projectId;
    renderDeckBays();
    const draftKey = `pocket-create:${projectId}`;
    window.requestAnimationFrame(() => {
      if (destroyed || !deckBays) return;
      const input = findBayDraftInput(draftKey);
      if (!input) return;
      if (bridge) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
      input.focus({ preventScroll: true });
    });
  }

  function cancelPocketCreate() {
    const projectId = creatingPocketProjectId;
    creatingPocketProjectId = null;
    renderDeckBays();
    if (projectId) bayDrafts.delete(`pocket-create:${projectId}`);
  }

  function togglePocketStepForm(pocketKey) {
    if (!pocketKey) return;
    openPocketInputKey = openPocketInputKey === pocketKey ? null : pocketKey;
    renderDeckBays();
    if (!openPocketInputKey) return;
    const draftKey = `pocket-step:${pocketKey}`;
    window.requestAnimationFrame(() => {
      if (destroyed || !deckBays) return;
      const input = findBayDraftInput(draftKey);
      if (!input) return;
      if (bridge) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
      input.focus({ preventScroll: true });
    });
  }

  function togglePocketExpansion(pocketKey) {
    if (!pocketKey) return;
    if (expandedPocketKeys.has(pocketKey)) {
      expandedPocketKeys.delete(pocketKey);
    } else {
      expandedPocketKeys.add(pocketKey);
    }
    renderDeckBays();
  }

  function setBayCreateColor(chosen, button) {
    if (!VALID_COLORS.has(chosen)) return;
    creatingBayColor = chosen;
    const form = button?.closest(".bay-create-form");
    if (!form) return;
    for (const option of form.querySelectorAll("[data-bay-create-color]")) {
      const active = option.dataset.bayCreateColor === chosen;
      option.classList.toggle("is-active", active);
      option.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function setBayCreateError(form, message) {
    const error = form?.querySelector(".bay-create-error");
    if (error) error.textContent = message || "";
  }

  async function submitBayForm(form) {
    if (!form) return;
    const key = form.dataset.bayKey || "";
    const input = form.querySelector(".bay-input");
    const submit = form.querySelector(".bay-form-submit");
    const draftKey = input?.dataset.draftKey || key;
    const title = (input?.value || "").trim();
    if (!title) {
      if (bridge) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
      input?.focus({ preventScroll: true });
      return;
    }
    if (submit) submit.disabled = true;

    try {
      const projectId =
        typeof form.dataset.projectId === "string" && form.dataset.projectId
          ? form.dataset.projectId
          : null;
      const pocketId =
        typeof form.dataset.pocketId === "string" && form.dataset.pocketId
          ? form.dataset.pocketId
          : null;
      const body = { title, projectId, source: "manual" };
      if (pocketId) body.pocketId = pocketId;
      const result = await apiRequest("/api/drawer", {
        method: "POST",
        body,
      });
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `放入失败（HTTP ${result.status}）`);
      }

      if (input) input.value = "";
      bayDrafts.delete(draftKey);
      await Promise.all([refreshDrawer(), refreshProjects()]);
      // A background drawer_updated frame can race the POST response and
      // re-capture the submitted text. Clear it once more on the settled DOM.
      bayDrafts.delete(draftKey);
      const settledInput = findBayDraftInput(draftKey);
      if (settledInput) settledInput.value = "";
      window.requestAnimationFrame(() => {
        const nextInput = findBayDraftInput(draftKey);
        if (nextInput) {
          if (bridge) {
            setInteractive(true, true);
            bridge.focusWindow();
          }
          nextInput.focus({ preventScroll: true });
        }
      });
      announce(
        projectId
          ? `已把「${title}」放进对应主线格里。`
          : `已把「${title}」放进散笺格。`,
      );
    } catch (error) {
      showCalmReminder("放入主线木匣失败", error.message, 3600);
      pill?.classList.add("reminder-pill--above-case");
      announce(`放入主线木匣失败：${error.message}`);
    } finally {
      if (!destroyed && submit && submit.isConnected) {
        submit.disabled = false;
      }
    }
  }

  async function submitBayCreateForm(form) {
    if (!form) return;
    const slot = Number(form.dataset.baySlot);
    if (!Number.isInteger(slot)) return;
    const titleInput = form.querySelector('input[name="projectTitle"]');
    const stepInput = form.querySelector('input[name="firstStep"]');
    const submit = form.querySelector(".bay-create-submit");
    const title = (titleInput?.value || "").trim();
    const firstStep = (stepInput?.value || "").trim();

    setBayCreateError(form, "");
    if (!title) {
      setBayCreateError(form, "先给这条主线起个名字。");
      titleInput?.focus({ preventScroll: true });
      return;
    }
    if (submit) submit.disabled = true;

    try {
      const result = await apiRequest("/api/projects", {
        method: "POST",
        body: { title, color: creatingBayColor },
      });

      if (result.data.code === "PROJECT_BAYS_FULL") {
        triggerProjectBaysFull(result.data);
        setBayCreateError(
          form,
          "4 个主线木格已满 · 先结项一条主线，再开辟新的。",
        );
        return;
      }

      if (!result.response.ok || !result.data.ok) {
        setBayCreateError(
          form,
          result.data.error || `开辟主线失败（HTTP ${result.status}）`,
        );
        return;
      }

      const project = result.data.project || null;
      if (firstStep && project?.id) {
        const deposit = await apiRequest("/api/drawer", {
          method: "POST",
          body: {
            title: firstStep,
            projectId: project.id,
            source: "manual",
          },
        });
        if (!deposit.response.ok || !deposit.data.ok) {
          announce(
            `主线已开辟，但第一步保存失败：${
              deposit.data.error || `HTTP ${deposit.status}`
            }`,
          );
        }
      }

      bayDrafts.delete(`create:${slot}:title`);
      bayDrafts.delete(`create:${slot}:first`);
      if (titleInput) titleInput.value = "";
      if (stepInput) stepInput.value = "";
      creatingBaySlot = null;
      await Promise.all([refreshProjects(), refreshDrawer()]);
      bayDrafts.delete(`create:${slot}:title`);
      bayDrafts.delete(`create:${slot}:first`);
      const settledTitle = findBayDraftInput(`create:${slot}:title`);
      if (settledTitle) settledTitle.value = "";
      const settledStep = findBayDraftInput(`create:${slot}:first`);
      if (settledStep) settledStep.value = "";

      if (project?.id) {
        window.requestAnimationFrame(() => focusBayInput(project.id));
      }
      showCalmReminder(
        `已开辟主线「${project?.title || title}」`,
        firstStep
          ? "第一步已收入格中，随时可以挂上绳"
          : "现在直接写下这张格里的第一个最细下一步",
        4200,
      );
      announce(`已开辟长期主线「${project?.title || title}」。`);
    } catch (error) {
      setBayCreateError(form, `无法连接本地服务：${error.message}`);
      announce(`开辟主线失败：${error.message}`);
    } finally {
      if (!destroyed && submit && submit.isConnected) {
        submit.disabled = false;
      }
    }
  }

  async function pullDrawerItem(item, button, preferredSlot = null) {
    if (!item || (button && button.dataset.busy === "1")) return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }

    try {
      const body =
        Number.isInteger(preferredSlot) &&
        preferredSlot >= 1 &&
        preferredSlot <= MAX_SLOTS
          ? { slot: preferredSlot }
          : {};
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}/pull`,
        { method: "POST", body },
      );

      if (result.data.code === "NEXT_RESERVED") {
        showCalmReminder("已有便签预选了这一步", "请先在相应的便签上取消预选");
        await Promise.all([refreshNotes(), refreshDrawer()]);
        return;
      }
      if (
        result.response.status === 409 ||
        result.data.code === "CLOTHESLINE_FULL"
      ) {
        triggerFull(result.data);
        return;
      }

      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `挂上失败（HTTP ${result.status}）`);
      }

      if (
        lastCompletionContext &&
        (lastCompletionContext.slot === result.data.note?.slot ||
          lastCompletionContext.slot === preferredSlot)
      ) {
        lastCompletionContext = null;
      }

      await refreshNotes();
      await refreshDrawer();
      await refreshProjects();

      const pulledTitle = result.data.note?.title || item.title;
      const remaining = Number.isInteger(result.data.drawerCount)
        ? result.data.drawerCount
        : drawerModel.count;
      showCalmReminder(
        `已从暂存抽屉挂上「${pulledTitle}」`,
        remaining > 0 ? `抽屉里还剩 ${remaining} 条待办` : "暂存抽屉已清空",
        3600,
      );
      announce(`已把「${pulledTitle}」挂上晾衣绳。`);
    } catch (error) {
      announce(`从暂存抽屉挂上失败：${error.message}`);
      await refreshDrawer();
    } finally {
      if (!destroyed && button && button.isConnected) {
        delete button.dataset.busy;
        button.disabled = false;
      }
    }
  }

  function showCaseUndoBar(item, extraNote = "") {
    if (!caseUndoBar || !item) return;
    pendingDrawerUndo = { id: item.id, title: item.title };
    if (caseUndoText) {
      caseUndoText.textContent = `已完成「${item.title}」${extraNote ? ` · ${extraNote}` : ""}`;
    }
    caseUndoBar.hidden = false;
    caseUndoBar.classList.add("is-visible");
    caseUndoBar.setAttribute("aria-hidden", "false");
    if (caseUndoBtn) {
      caseUndoBtn.disabled = false;
      caseUndoBtn.setAttribute("aria-label", `撤销完成「${item.title}」`);
    }
    if (caseUndoTimer) window.clearTimeout(caseUndoTimer);
    caseUndoTimer = window.setTimeout(() => {
      caseUndoTimer = null;
      if (!destroyed) hideCaseUndoBar();
    }, CASE_UNDO_DURATION_MS);
  }

  function hideCaseUndoBar() {
    if (caseUndoTimer) {
      window.clearTimeout(caseUndoTimer);
      caseUndoTimer = null;
    }
    pendingDrawerUndo = null;
    if (!caseUndoBar) return;
    caseUndoBar.classList.remove("is-visible");
    caseUndoBar.setAttribute("aria-hidden", "true");
    caseUndoBar.hidden = true;
  }

  async function completeDrawerItemInCase(item, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }
    const cardEl = button?.closest(
      ".deck-top-card, .pocket-top-card, .bay-fanned-item, .drawer-item",
    );
    if (cardEl) cardEl.classList.add("is-completing");

    if (!reduceMotion && cardEl) {
      await sleep(120);
    }

    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}/complete`,
        { method: "POST", body: {} },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `完成失败（HTTP ${result.status}）`);
      }

      const unlockedItems = Array.isArray(result.data.unlockedItems)
        ? result.data.unlockedItems
        : [];
      const unlockHint =
        unlockedItems.length > 0 && unlockedItems[0]?.title
          ? `✦「${unlockedItems[0].title}」已解锁`
          : "";

      await Promise.all([refreshDrawer(), refreshProjects()]);
      showCaseUndoBar(item, unlockHint);
      announce(
        `已在木匣直接完成「${item.title}」，3 秒内可点撤销。${unlockHint}`,
      );
    } catch (error) {
      if (cardEl && cardEl.isConnected) {
        cardEl.classList.remove("is-completing");
      }
      announce(`木匣直接完成失败：${error.message}`);
      await refreshDrawer();
    } finally {
      if (!destroyed && button && button.isConnected) {
        delete button.dataset.busy;
        button.disabled = false;
      }
    }
  }

  async function undoCompleteDrawerItem() {
    if (!pendingDrawerUndo || !caseUndoBtn || caseUndoBtn.disabled) return;
    const target = { ...pendingDrawerUndo };
    caseUndoBtn.disabled = true;
    if (caseUndoTimer) {
      window.clearTimeout(caseUndoTimer);
      caseUndoTimer = null;
    }
    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(target.id)}/uncomplete`,
        { method: "POST", body: {} },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `撤销失败（HTTP ${result.status}）`);
      }
      hideCaseUndoBar();
      await Promise.all([refreshDrawer(), refreshProjects()]);
      announce(`已撤销完成，「${target.title}」已放回木匣原位。`);
    } catch (error) {
      hideCaseUndoBar();
      announce(`撤销失败：${error.message}`);
      await refreshDrawer();
    }
  }

  async function removeDrawerItem(item, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }

    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}`,
        { method: "DELETE" },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `移除失败（HTTP ${result.status}）`);
      }
      await refreshDrawer();
      await refreshProjects();
      announce(`已从暂存抽屉移除「${item.title}」。`);
    } catch (error) {
      announce(`从暂存抽屉移除失败：${error.message}`);
      await refreshDrawer();
    } finally {
      if (!destroyed && button && button.isConnected) {
        delete button.dataset.busy;
        button.disabled = false;
      }
    }
  }

  async function archiveProject(project, button) {
    if (!project || (button && button.dataset.busy === "1")) return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }
    try {
      const result = await apiRequest(
        `/api/projects/${encodeURIComponent(project.id)}/archive`,
        { method: "POST", body: {} },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(
          result.data.error || `归档失败（HTTP ${result.status}）`,
        );
      }
      if (expandedBayKey === project.id) expandedBayKey = null;
      await Promise.all([refreshProjects(), refreshDrawer()]);
      showCalmReminder(
        `已把「${project.title}」结项归档`,
        "这条主线的来源仍保留在已完成的便签里",
        4200,
      );
      announce(`已归档长期主线「${project.title}」。`);
    } catch (error) {
      announce(`归档主线失败：${error.message}`);
      await refreshProjects();
    } finally {
      if (!destroyed && button && button.isConnected) {
        delete button.dataset.busy;
        button.disabled = false;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Daily Rituals
  // ---------------------------------------------------------------------------

  const DAILY_STATUSES = new Set(["pending", "done", "skipped"]);
  const DAILY_DOT_STATUSES = new Set(["done", "skipped", "missed", "pending"]);

  function logicalDateKey(now = Date.now()) {
    const date = new Date(now);
    if (date.getHours() < 4) date.setDate(date.getDate() - 1);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function normalizeDailyItems(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    const items = [];
    for (const [index, raw] of rawItems.entries()) {
      if (!raw || typeof raw !== "object") continue;
      const todayStatus = DAILY_STATUSES.has(raw.todayStatus)
        ? raw.todayStatus
        : "pending";
      const recent7 = Array.isArray(raw.recent7)
        ? raw.recent7
            .filter((day) => day && typeof day === "object")
            .slice(-7)
            .map((day) => ({
              dateKey: typeof day.dateKey === "string" ? day.dateKey : "",
              isToday: Boolean(day.isToday),
              status: DAILY_DOT_STATUSES.has(day.status) ? day.status : "pending",
            }))
        : [];
      items.push({
        id: String(raw.id || `daily-${index}`),
        title:
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title
            : "未命名的每日日课",
        detail: typeof raw.detail === "string" ? raw.detail : "",
        source: typeof raw.source === "string" ? raw.source : "manual",
        todayStatus,
        streak: Number.isFinite(raw.streak) ? Math.max(0, Number(raw.streak)) : 0,
        recent7,
        hungSlot:
          raw.hungSlot !== null &&
          raw.hungSlot !== undefined &&
          raw.hungSlot !== "" &&
          Number.isInteger(Number(raw.hungSlot))
            ? Number(raw.hungSlot)
            : null,
      });
    }
    return items;
  }

  function updateDailyBadge() {
    const total = dailyModel.totalCount;
    const settled = dailyModel.settledCount;
    if (dailyBadge) {
      dailyBadge.hidden = total === 0;
      dailyBadge.textContent = dailyModel.allSettled
        ? "完"
        : total > 0
          ? `${settled}/${total}`
          : "0/0";
      dailyBadge.setAttribute(
        "aria-label",
        total > 0
          ? `今日日课已落定 ${settled}/${total} 项`
          : "今日尚未立约",
      );
    }
    dailyTrigger?.classList.toggle("has-pending", dailyModel.pendingCount > 0);
    dailyTrigger?.classList.toggle(
      "all-settled",
      dailyModel.allSettled && total > 0,
    );
    dailyTrigger?.classList.toggle("is-empty", total === 0);
    dailyTrigger?.setAttribute(
      "title",
      total === 0
        ? "今日日课 · 尚未立约"
        : dailyModel.allSettled
          ? "今日日课 · 全部落定"
          : `今日日课 · 还剩 ${dailyModel.pendingCount} 项`,
    );
  }

  function createDailyItemElement(item) {
    const element = document.createElement("article");
    element.className = "daily-item";
    element.dataset.dailyId = item.id;
    element.dataset.status = item.todayStatus;
    element.setAttribute("role", "listitem");

    const sealText =
      item.todayStatus === "skipped" ? "休" : item.todayStatus === "done" ? "完" : "完";
    const safeTitle = escapeHtml(item.title);
    const sealLabel =
      item.todayStatus === "done"
        ? `撤销「${item.title}」今日完成`
        : item.todayStatus === "skipped"
          ? `撤销「${item.title}」今日免做`
          : `把「${item.title}」盖上朱砂印`;

    const restText = Number.isInteger(item.hungSlot)
      ? `绳上 ${pad(item.hungSlot)}`
      : item.todayStatus === "done"
        ? "已毕"
        : item.todayStatus === "skipped"
          ? "免做"
          : "待做";
    const restClass =
      Number.isInteger(item.hungSlot) || item.todayStatus === "done"
        ? " is-hung"
        : "";

    const hangAction =
      item.todayStatus === "pending" && !Number.isInteger(item.hungSlot)
        ? `<button class="drawer-action daily-action daily-action--hang" type="button" data-daily-hang aria-label="把「${safeTitle}」挂上晾衣绳" title="挂上晾衣绳"><svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M3 8L8 3M4 3h4v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>挂上</span></button>`
        : "";
    const skipAction =
      item.todayStatus === "pending"
        ? `<button class="drawer-action daily-action daily-action--skip" type="button" data-daily-skip aria-label="今天免做「${safeTitle}」" title="今天免做，不算欠账"><span>免做</span></button>`
        : "";
    const undoAction =
      item.todayStatus !== "pending"
        ? `<button class="drawer-action daily-action daily-action--undo" type="button" data-daily-undo aria-label="撤销「${safeTitle}」今天的状态" title="撤销今天的状态"><span>撤销</span></button>`
        : "";
    const removeAction = `<button class="drawer-action drawer-action--remove daily-action" type="button" data-daily-remove aria-label="删除日课「${safeTitle}」" title="删除这项日课"><svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.6 2.6l5.8 5.8M8.4 2.6L2.6 8.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>`;

    element.innerHTML = `
      <button class="daily-seal" type="button" data-daily-seal aria-label="${escapeHtml(sealLabel)}" title="${escapeHtml(sealLabel)}">${sealText}</button>
      <div class="daily-copy">
        <p class="drawer-item-title"></p>
        <p class="drawer-item-detail"></p>
        <div class="daily-rhythm">
          <span class="daily-dots" aria-hidden="true"></span>
          <span class="daily-streak"></span>
        </div>
      </div>
      <div class="daily-slot">
        <span class="daily-rest-tag${restClass}">${escapeHtml(restText)}</span>
        <div class="drawer-item-actions daily-item-actions">
          ${hangAction}${skipAction}${undoAction}${removeAction}
        </div>
      </div>
    `;

    const title = element.querySelector(".drawer-item-title");
    if (title) {
      title.textContent = item.title;
      title.title = item.title;
    }
    const detail = element.querySelector(".drawer-item-detail");
    if (detail) {
      detail.textContent = item.detail;
      if (item.detail) detail.title = item.detail;
    }

    const dots = element.querySelector(".daily-dots");
    if (dots) {
      const days = item.recent7.slice(-7);
      for (const day of days) {
        const dot = document.createElement("span");
        dot.className = "daily-dot";
        dot.dataset.dot = day.status;
        if (day.isToday) dot.dataset.today = "true";
        if (day.dateKey) dot.title = `${day.dateKey} · ${day.status}`;
        dots.appendChild(dot);
      }
    }

    const streak = element.querySelector(".daily-streak");
    if (streak) {
      const showStreak =
        item.streak >= 2 || (item.streak >= 1 && item.todayStatus === "done");
      streak.textContent = showStreak ? `连续 ${item.streak} 日` : "";
    }

    return element;
  }

  function renderDaily() {
    if (!dailyList) return;
    const items = dailyModel.items;
    dailyList.replaceChildren(...items.map(createDailyItemElement));
    if (dailyEmpty) dailyEmpty.hidden = items.length > 0;
    if (dailyMeta) {
      if (dailyModel.totalCount === 0) {
        dailyMeta.textContent = "尚未立约";
      } else if (dailyModel.allSettled) {
        dailyMeta.textContent = `今日已毕 · ${dailyModel.settledCount}/${dailyModel.totalCount}`;
      } else {
        dailyMeta.textContent = `${dailyModel.settledCount}/${dailyModel.totalCount} 已落定`;
      }
    }
  }

  function applyDaily(next) {
    if (!next || typeof next !== "object") return false;
    const rawItems = Array.isArray(next.items)
      ? next.items
      : Array.isArray(next.daily?.items)
        ? next.daily.items
        : null;
    if (!rawItems) return false;

    const items = normalizeDailyItems(rawItems);
    const totalCount = Number.isInteger(next.totalCount)
      ? next.totalCount
      : items.length;
    const doneCount = Number.isInteger(next.doneCount)
      ? next.doneCount
      : items.filter((item) => item.todayStatus === "done").length;
    const skippedCount = Number.isInteger(next.skippedCount)
      ? next.skippedCount
      : items.filter((item) => item.todayStatus === "skipped").length;
    const pendingCount = Number.isInteger(next.pendingCount)
      ? next.pendingCount
      : Math.max(0, totalCount - doneCount - skippedCount);
    const settledCount = Number.isInteger(next.settledCount)
      ? next.settledCount
      : doneCount + skippedCount;
    const allSettled =
      typeof next.allSettled === "boolean"
        ? next.allSettled
        : totalCount > 0 && pendingCount === 0;

    dailyModel = {
      dateKey: typeof next.dateKey === "string" ? next.dateKey : "",
      items,
      totalCount,
      doneCount,
      skippedCount,
      settledCount,
      pendingCount,
      allSettled,
    };
    if (dailyModel.dateKey) lastDailyDateKey = dailyModel.dateKey;

    renderDaily();
    updateDailyBadge();
    return true;
  }

  async function refreshDaily({ quiet = true } = {}) {
    try {
      const result = await apiRequest("/api/daily");
      if (
        !result.response.ok ||
        !result.data ||
        !Array.isArray(result.data.items)
      ) {
        throw new Error(
          result.data?.error || `今日日课返回了 HTTP ${result.status}`,
        );
      }
      applyDaily(result.data);
      return result.data;
    } catch (error) {
      if (!quiet) announce(`读取今日日课失败：${error.message}`);
      return null;
    }
  }

  function applyDailyOpenState(open) {
    isDailyOpen = Boolean(open);
    dailyDrawer?.classList.toggle("is-open", isDailyOpen);
    dailyTrigger?.classList.toggle("is-open", isDailyOpen);
    dailyTrigger?.setAttribute("aria-expanded", isDailyOpen ? "true" : "false");
    dailyTrigger?.setAttribute(
      "aria-label",
      isDailyOpen ? "推回今日日课" : "拉下今日日课",
    );
    dailyDrawer?.setAttribute("aria-hidden", isDailyOpen ? "false" : "true");
    dailyTrigger?.classList.toggle("is-dimmed", isDrawerOpen);
    drawerTrigger?.classList.toggle("is-dimmed", isDailyOpen);
  }

  function syncPanelBridgeState() {
    const anyOpen = isDrawerOpen || isDailyOpen;
    stage?.classList.toggle("drawer-open", anyOpen);
    app?.classList.toggle("drawer-open", anyOpen);
    if (bridge) bridge.setDrawerOpen(anyOpen);
  }

  function openDaily() {
    if (isDailyOpen) return;
    if (isDrawerOpen) closeDrawer();
    applyDailyOpenState(true);
    syncPanelBridgeState();
    setOpenState(true);
    if (!isElectron) {
      manualPreviewClosed = false;
      previewHoverArmed = true;
    }
    if (bridge) setInteractive(true, true);
    void refreshDaily();
    window.requestAnimationFrame(() => {
      if (destroyed || !dailyList || !isDailyOpen) return;
      dailyList.scrollTop = 0;
    });
    announce("已拉下今日日课匣。");
  }

  function closeDaily() {
    if (!isDailyOpen) return;
    if (
      preservedInputState?.input &&
      dailyDrawer?.contains(preservedInputState.input)
    ) {
      preservedInputState = null;
    }
    applyDailyOpenState(false);
    syncPanelBridgeState();
    if (bridge) setInteractive(composerSlot !== null, true);
    announce("已推回今日日课匣。");
  }

  function toggleDaily() {
    if (isDailyOpen) closeDaily();
    else openDaily();
  }

  function setDailyButtonBusy(button, busy) {
    if (!button) return;
    if (busy) {
      button.dataset.busy = "1";
      button.disabled = true;
    } else if (button.isConnected) {
      delete button.dataset.busy;
      button.disabled = false;
    }
  }

  async function submitDailyForm(form) {
    if (!form) return;
    const input = form.querySelector('input[name="title"]');
    const submit = form.querySelector(".drawer-submit");
    const title = (input?.value || "").trim();
    if (!title) {
      input?.focus({ preventScroll: true });
      return;
    }

    if (submit) submit.disabled = true;
    try {
      const result = await apiRequest("/api/daily", {
        method: "POST",
        body: { title, detail: "", source: "manual" },
      });
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `立约失败（HTTP ${result.status}）`);
      }
      if (input) input.value = "";
      await refreshDaily();
      if (dailyList) dailyList.scrollTop = dailyList.scrollHeight;
      announce(`已立下每日日课「${title}」。`);
    } catch (error) {
      announce(`立下日课失败：${error.message}`);
    } finally {
      if (!destroyed && submit && submit.isConnected) {
        submit.disabled = false;
      }
    }
  }

  async function checkDailyItem(item, status, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    setDailyButtonBusy(button, true);
    try {
      const result = await apiRequest(
        `/api/daily/${encodeURIComponent(item.id)}/check`,
        { method: "POST", body: { status, autoPull: autoPullMode } },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `落定失败（HTTP ${result.status}）`);
      }
      if (!applyDaily(result.data.daily)) await refreshDaily();
      if (result.data.autoPulledNote) {
        await refreshNotes();
        await refreshDrawer();
        showCalmReminder(
          `日课「${item.title}」已完成 · 已从暂存抽屉拉出「${result.data.autoPulledNote.title}」补位`,
          "晾衣绳仍然只挂三件事",
          4200,
        );
      } else if (Number.isInteger(item.hungSlot)) {
        await refreshNotes();
        await refreshDrawer();
        announce(
          status === "done"
            ? `已为日课「${item.title}」盖上朱砂印，晾衣绳轻了一点。`
            : `今天免做「${item.title}」，晾衣绳上的那张已取下。`,
        );
      } else if (status === "done") {
        announce(`已为日课「${item.title}」盖上朱砂印。`);
      } else if (status === "skip") {
        announce(`今天免做「${item.title}」，不算欠账。`);
      } else {
        announce(`已撤销「${item.title}」今天的状态。`);
      }
    } catch (error) {
      announce(`落定日课失败：${error.message}`);
      await refreshDaily();
    } finally {
      setDailyButtonBusy(button, false);
    }
  }

  async function hangDailyItem(item, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    setDailyButtonBusy(button, true);
    try {
      const result = await apiRequest(
        `/api/daily/${encodeURIComponent(item.id)}/hang`,
        { method: "POST", body: {} },
      );

      if (
        result.data.code === "CLOTHESLINE_FULL" ||
        (result.response.status === 409 && !result.data.code)
      ) {
        closeDaily();
        triggerFull(result.data);
        return;
      }

      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `挂上失败（HTTP ${result.status}）`);
      }

      await refreshNotes();
      await refreshDaily();
      await refreshDrawer();

      const slot = Number.isInteger(result.data.note?.slot)
        ? result.data.note.slot
        : null;
      closeDaily();
      showCalmReminder(
        slot
          ? `已将日课「${item.title}」挂上 ${pad(slot)} 号夹`
          : `已将日课「${item.title}」挂上晾衣绳`,
        "专注结束后，回到日课匣盖上朱砂印「完」",
        4200,
      );
      announce(`已将日课「${item.title}」挂上晾衣绳。`);
    } catch (error) {
      announce(`挂上日课失败：${error.message}`);
      await refreshDaily();
    } finally {
      setDailyButtonBusy(button, false);
    }
  }

  async function removeDailyItem(item, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    setDailyButtonBusy(button, true);
    try {
      const result = await apiRequest(
        `/api/daily/${encodeURIComponent(item.id)}`,
        { method: "DELETE" },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `删除失败（HTTP ${result.status}）`);
      }
      if (!applyDaily(result.data.daily)) await refreshDaily();
      await refreshNotes();
      announce(`已删除每日日课「${item.title}」。`);
    } catch (error) {
      announce(`删除日课失败：${error.message}`);
      await refreshDaily();
    } finally {
      setDailyButtonBusy(button, false);
    }
  }

  function maybeRolloverDaily(now = Date.now()) {
    if (now - lastDailyRolloverCheckAt < 60_000) return;
    lastDailyRolloverCheckAt = now;
    const key = logicalDateKey(now);
    if (!lastDailyDateKey) {
      lastDailyDateKey = key;
      return;
    }
    if (key !== lastDailyDateKey) {
      lastDailyDateKey = key;
      void refreshDaily();
    }
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  async function parkAutoPulledNote(pulledNote) {
    if (!pulledNote || !pulledNote.id) return;
    hideReminder();
    try {
      const result = await apiRequest(
        `/api/notes/${encodeURIComponent(pulledNote.id)}/park`,
        { method: "POST", body: {} },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `放回失败（HTTP ${result.status}）`);
      }
      keepEmptySlots.add(pulledNote.slot);
      lastCompletionContext = {
        slot: pulledNote.slot,
        projectId: pulledNote.projectId || "",
        pocketId: pulledNote.pocketId || "",
        unlockedIds: [],
      };
      await Promise.all([refreshNotes(), refreshDrawer(), refreshProjects()]);
      announce(`已将「${pulledNote.title}」放回木匣，留出空夹子。`);
    } catch (error) {
      announce(`放回木匣失败：${error.message}`);
      await Promise.all([refreshNotes(), refreshDrawer()]);
    }
  }

  async function completeNote(note, noteElement) {
    if (!note || !noteElement || noteElement.dataset.busy === "1") return;
    noteElement.dataset.busy = "1";
    noteElement.classList.add("is-unclipping");

    const state = getPhysics(note.id, note.slot);
    state.velocity += reduceMotion ? 0 : 4.2;
    announce(`正在完成「${note.title}」。`);

    await sleep(420);

    try {
      const result = await apiRequest(
        `/api/notes/${encodeURIComponent(note.id)}/complete`,
        { method: "POST", body: { autoPull: autoPullMode } },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `完成失败（HTTP ${result.status}）`);
      }

      const autoPulledNote = result.data.autoPulledNote || null;
      const exhaustedProject = result.data.exhaustedProject || null;
      const drawerCount = Number.isInteger(result.data.drawerCount)
        ? result.data.drawerCount
        : null;
      const unlockedItems = Array.isArray(result.data.unlockedItems)
        ? result.data.unlockedItems
        : [];

      if (!autoPulledNote) keepEmptySlots.add(note.slot);
      lastCompletionContext = autoPulledNote
        ? null
        : {
            slot: note.slot,
            projectId: note.projectId || "",
            pocketId: note.pocketId || "",
            unlockedIds: unlockedItems
              .map((entry) => entry?.id)
              .filter(Boolean),
          };

      await Promise.all([
        refreshNotes(),
        refreshDrawer(),
        refreshProjects(),
      ]);

      const parkBackAction = autoPulledNote
        ? {
            label: "放回留空",
            ariaLabel: `把自动续上的「${autoPulledNote.title}」放回木匣留空`,
            onClick: () => parkAutoPulledNote(autoPulledNote),
          }
        : null;

      if (note.nextTaskId) {
        const message = autoPulledNote
          ? `已接上预选的「${autoPulledNote.title}」`
          : "预选的下一步已不可用，夹位已留空";
        showCalmReminder(`已完成「${note.title}」`, message, 5200, parkBackAction);
        announce(message);
      } else if (unlockedItems.length > 0) {
        const unlocked = unlockedItems[0] || {};
        const unlockedToken =
          unlocked.resonance && typeof unlocked.resonance.token === "string"
            ? unlocked.resonance.token
            : "";
        const unlockedTitle =
          typeof unlocked.title === "string" ? unlocked.title : "这一步";
        showCalmReminder(
          unlockedToken
            ? `✦〔${unlockedToken}〕已备 · 合符信物亮了`
            : "✦ 合符信物已备",
          autoPulledNote
            ? `已自动续上「${autoPulledNote.title}」· 不想现在做可点右侧放回`
            : `「${unlockedTitle}」已解锁并置顶在空夹推荐里，点一下即可挂上`,
          5600,
          parkBackAction,
        );
        pill?.classList.add("reminder-pill--gold");
        announce(
          `信物已备：「${unlockedTitle}」的合符印解锁了，下一步可以接上了。`,
        );
      } else if (autoPulledNote) {
        showCalmReminder(
          `已完成「${note.title}」· 已自动续上同主线「${autoPulledNote.title}」`,
          exhaustedProject
            ? `「${exhaustedProject.title}」已走完当前微步 · 稍后可在纸匣续上下一步`
            : drawerCount && drawerCount > 0
              ? `木匣还剩 ${drawerCount} 条待办 · 临时不想做可点右侧放回`
              : "木匣同主线候补已全部挂上",
          5200,
          parkBackAction,
        );
        announce(
          `「${note.title}」已完成，已自动续上同主线「${autoPulledNote.title}」。`,
        );
      } else {
        if (exhaustedProject) {
          showCalmReminder(
            `已完成「${note.title}」`,
            `「${exhaustedProject.title}」已走完当前微步 · 稍后可在纸匣续上下一步`,
            4400,
          );
        }
        announce(`「${note.title}」已完成，晾衣绳轻了一点。`);
      }
    } catch (error) {
      noteElement.classList.remove("is-unclipping");
      delete noteElement.dataset.busy;
      announce(`完成失败：${error.message}`);
      await refreshNotes();
    }
  }

  async function removeNote(note, noteElement) {
    if (!note || !noteElement || noteElement.dataset.busy === "1") return;
    noteElement.dataset.busy = "1";
    noteElement.classList.add("is-removing");
    announce(`正在移除「${note.title}」。`);

    await sleep(240);

    try {
      const result = await apiRequest(
        `/api/notes/${encodeURIComponent(note.id)}`,
        { method: "DELETE" },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `移除失败（HTTP ${result.status}）`);
      }
      await refreshNotes();
      await refreshProjects();
      announce(`已从晾衣绳取下「${note.title}」。`);
    } catch (error) {
      noteElement.classList.remove("is-removing");
      delete noteElement.dataset.busy;
      announce(`移除失败：${error.message}`);
      await refreshNotes();
    }
  }

  async function parkNote(note, noteElement, options = {}) {
    if (!note || !noteElement || noteElement.dataset.busy === "1") return;
    noteElement.dataset.busy = "1";
    noteElement.classList.add("is-removing");

    const state = getPhysics(note.id, note.slot);
    state.velocity += reduceMotion ? 0 : 2.6;
    announce(`正在把「${note.title}」收进暂存抽屉。`);

    await sleep(240);

    try {
      const result = await apiRequest(
        `/api/notes/${encodeURIComponent(note.id)}/park`,
        { method: "POST", body: { ...options, expectedUpdatedAt: note.updatedAt } },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `暂存失败（HTTP ${result.status}）`);
      }

      const drawerCount = Number.isInteger(result.data.drawerCount)
        ? result.data.drawerCount
        : null;

      await refreshNotes();
      await refreshDrawer();
      await refreshProjects();

      if (options.deferToday || options.waitingForAgent) {
        const feedback = options.waitingForAgent
          ? (window.focusLineSplit?.hasJob(note)
            ? "已腾出夹位。恢复并挂回这张签后，可查看本次拆分。"
            : "已腾出夹位，等待 Agent。未发送任务，可从纸匣恢复。")
          : "今天先不做，明天恢复推荐。也可随时从纸匣恢复。";
        showCalmReminder(`「${note.title}」已收进纸匣`, feedback);
        announce(feedback);
        return;
      }
      showCalmReminder(
        `已将「${note.title}」先收进暂存抽屉，腾出空位`,
        drawerCount && drawerCount > 0
          ? `抽屉里还剩 ${drawerCount} 条待办`
          : "暂存抽屉已清空",
        4200,
      );
      announce(`已将「${note.title}」先收进暂存抽屉。`);
    } catch (error) {
      noteElement.classList.remove("is-removing");
      delete noteElement.dataset.busy;
      announce(`暂存失败：${error.message}`);
      await refreshNotes();
    }
  }

  async function submitComposer(form) {
    if (!form || composerPosting) return;
    const slot = Number(form.dataset.slot);
    const isEdit = form.dataset.mode === "edit";
    const noteId = form.dataset.noteId || "";
    const titleInput = form.querySelector('input[name="title"]');
    const detailInput = form.querySelector('input[name="detail"]');
    const title = (titleInput?.value || "").trim();
    const detail = (detailInput?.value || "").trim();
    const color = VALID_COLORS.has(form.dataset.color)
      ? form.dataset.color
      : "cream";
    const selectedProj = form.dataset.projectId || "";
    let newProjTitle = "";

    setComposerError(form, "");
    if (!title) {
      setComposerError(form, "先写下一件真正要紧的事。");
      titleInput?.focus({ preventScroll: true });
      return;
    }

    if (selectedProj === "__new__") {
      const newProjectInput = form.querySelector(
        'input[name="newProjectTitle"]',
      );
      newProjTitle = (newProjectInput?.value || "").trim();
      if (!newProjTitle) {
        setComposerError(
          form,
          "请输入新主线名称，或改选已有主线 / 散笺。",
        );
        newProjectInput?.focus({ preventScroll: true });
        return;
      }
    }

    composerPosting = true;
    setComposerBusy(form, true);

    const selectedPocketId = form.dataset.pocketId || "";
    const resonanceRole =
      form.dataset.resonanceRole === "awaits"
        ? "awaits"
        : form.dataset.resonanceRole === "feeds"
          ? "feeds"
          : "";
    const resonanceToken = String(form.dataset.resonanceToken || "")
      .trim()
      .slice(0, 8);
    const resonance =
      resonanceRole && resonanceToken
        ? { token: resonanceToken, role: resonanceRole }
        : null;

    try {
      if (isEdit && noteId) {
        const result = await apiRequest(
          `/api/notes/${encodeURIComponent(noteId)}`,
          {
            method: "PATCH",
            body: {
              title,
              detail,
              color: form.dataset.color,
              pocketId: selectedPocketId || null,
              resonance,
              ...(selectedProj === "__new__"
                ? { projectTitle: newProjTitle }
                : { projectId: selectedProj || null }),
            },
          },
        );

        if (result.response.ok && result.data.ok) {
          // The edited note never left the line: bring it back without the
          // heavy drop-in animation, then let the model refresh settle it.
          quietSyncNoteId = noteId;
          closeComposer();
          await Promise.all([
            refreshNotes(),
            refreshProjects(),
            refreshDrawer(),
          ]);
          announce(`已更新「${title}」。`);
          return;
        }

        if (result.data.code === "PROJECT_BAYS_FULL") {
          triggerProjectBaysFull(result.data);
          setComposerError(
            form,
            "4 个主线木格已满 · 先推进或结项一条主线，别开第 5 个战场。",
          );
          announce("主线木匣已满，请先结项或推进一条主线。");
          return;
        }

        setComposerError(
          form,
          result.data.error || `保存失败（HTTP ${result.status}）`,
        );
        return;
      }

      let projectId =
        selectedProj && selectedProj !== "__new__" ? selectedProj : undefined;

      if (selectedProj === "__new__") {
        const projectResult = await apiRequest("/api/projects", {
          method: "POST",
          body: { title: newProjTitle, color: form.dataset.color },
        });
        if (projectResult.data.code === "PROJECT_BAYS_FULL") {
          triggerProjectBaysFull(projectResult.data);
          setComposerError(
            form,
            "4 个主线木格已满 · 先推进或结项一条主线，再开新主线。",
          );
          announce("主线木匣已满，请先结项或推进一条主线。");
          return;
        }
        if (
          !projectResult.response.ok ||
          !projectResult.data.ok ||
          !projectResult.data.project
        ) {
          setComposerError(
            form,
            projectResult.data.error ||
              `新建主线失败（HTTP ${projectResult.status}）`,
          );
          return;
        }
        projectId = projectResult.data.project.id;
        await refreshProjects();
      }

      const result = await postNote({
        title,
        detail,
        source: "manual",
        color,
        slot: Number.isInteger(slot) ? slot : undefined,
        projectId,
        ...(projectId && selectedPocketId
          ? { pocketId: selectedPocketId }
          : {}),
        ...(resonance ? { resonance } : {}),
      });

      if (result.response.ok && result.data.ok) {
        closeComposer();
        await Promise.all([refreshNotes(), refreshProjects()]);
        announce(`已把「${title}」夹上晾衣绳。`);
        return;
      }

      if (result.data.code === "CLOTHESLINE_FULL") {
        triggerFull(result.data);
        if (bridge) bridge.requestPeek(5500, "limit_rejected");
        setComposerError(
          form,
          "晾衣绳已经挂满三张。先完成或取下一张，再挂新的。",
        );
        announce("晾衣绳已满，请先做好眼前的一件事。");
        return;
      }

      if (result.data.code === "PROJECT_BAYS_FULL") {
        triggerProjectBaysFull(result.data);
        setComposerError(
          form,
          "4 个主线木格已满 · 先推进或结项一条主线，别开第 5 个战场。",
        );
        announce("主线木匣已满，请先结项或推进一条主线。");
        return;
      }

      setComposerError(
        form,
        result.data.error || `保存失败（HTTP ${result.status}）`,
      );
    } catch (error) {
      setComposerError(form, `无法连接本地服务：${error.message}`);
    } finally {
      if (!destroyed && form.isConnected) {
        composerPosting = false;
        setComposerBusy(form, false);
      }
    }
  }

  function parseSliceSteps(raw) {
    return String(raw || "")
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^\s*(?:\d+[\.\)、]\s*|[-*•]\s*)/, "")
          .trim(),
      )
      .filter(Boolean)
      .slice(0, 12);
  }

  async function submitSlicer(form) {
    if (!form || composerPosting) return;
    const noteId = form.dataset.noteId || "";
    const projectInput = form.querySelector('input[name="projectTitle"]');
    const textarea = form.querySelector('textarea[name="steps"]');
    const projectTitle = (projectInput?.value || "").trim();
    const color = VALID_COLORS.has(form.dataset.color)
      ? form.dataset.color
      : "cream";
    const steps = parseSliceSteps(textarea?.value || "");

    setComposerError(form, "");
    if (steps.length === 0) {
      setComposerError(form, "至少写下第 1 个最细下一步，才能动手。");
      textarea?.focus({ preventScroll: true });
      return;
    }
    if (!noteId) {
      setComposerError(form, "这张便签已经不在了，先刷新晾衣绳。");
      return;
    }

    composerPosting = true;
    setComposerBusy(form, true);

    try {
      const result = await apiRequest(
        `/api/notes/${encodeURIComponent(noteId)}/slice`,
        {
          method: "POST",
          body: {
            projectTitle: projectTitle || undefined,
            color,
            steps,
            expectedUpdatedAt: form.dataset.expectedUpdatedAt || undefined,
          },
        },
      );

      if (!result.response.ok || !result.data.ok) {
        if (result.data.code === "PROJECT_BAYS_FULL") {
          triggerProjectBaysFull(result.data);
        }
        setComposerError(
          form,
          result.data.error || `裁开失败（HTTP ${result.status}）`,
        );
        return;
      }

      const project = result.data.project || { title: projectTitle || "这条主线" };
      const queuedCount = Array.isArray(result.data.queuedItems)
        ? result.data.queuedItems.length
        : Math.max(0, steps.length - 1);

      quietSyncNoteId = noteId;
      closeComposer();
      await Promise.all([
        refreshNotes(),
        refreshDrawer(),
        refreshProjects(),
      ]);

      showCalmReminder(
        `已裁开「${project.title}」`,
        `第 1 步留绳上，其余 ${queuedCount} 步已入纸匣隔板`,
        4400,
      );
      announce(
        `已把「${project.title}」裁开：第 1 步留在绳上，其余 ${queuedCount} 步收进纸匣隔板。`,
      );
    } catch (error) {
      setComposerError(form, `无法连接本地服务：${error.message}`);
    } finally {
      if (!destroyed && form.isConnected) {
        composerPosting = false;
        setComposerBusy(form, false);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Full-capacity feedback
  // ---------------------------------------------------------------------------

  function setReminderAction(actionConfig = null) {
    currentReminderAction =
      actionConfig && typeof actionConfig.onClick === "function"
        ? actionConfig.onClick
        : null;
    if (!reminderAction) return;
    if (currentReminderAction && actionConfig.label) {
      reminderAction.textContent = actionConfig.label;
      reminderAction.hidden = false;
      reminderAction.disabled = false;
      reminderAction.setAttribute(
        "aria-label",
        actionConfig.ariaLabel || actionConfig.label,
      );
      pill?.classList.add("has-action");
    } else {
      reminderAction.hidden = true;
      reminderAction.textContent = "";
      pill?.classList.remove("has-action");
    }
  }

  function showCalmReminder(
    mainText,
    subText = "",
    durationMs = 4200,
    actionConfig = null,
  ) {
    if (!pill) return;
    pill.classList.remove("reminder-pill--above-case");
    pill.classList.remove("reminder-pill--gold");
    pill.classList.add("reminder-pill--calm");
    setReminderAction(actionConfig);
    if (pillMain) pillMain.textContent = mainText;
    if (pillSub) {
      if (subText) {
        pillSub.hidden = false;
        pillSub.textContent = subText;
      } else {
        pillSub.hidden = true;
        pillSub.textContent = "";
      }
    }

    updateReminderPosition();
    pill.classList.add("is-visible");
    pill.setAttribute("aria-hidden", "false");

    if (reminderTimer) window.clearTimeout(reminderTimer);
    reminderTimer = window.setTimeout(() => {
      reminderTimer = null;
      if (!destroyed) hideReminder();
    }, durationMs);
  }

  function hideReminder() {
    if (!pill) return;
    setReminderAction(null);
    pill.classList.remove("is-visible");
    pill.classList.remove("reminder-pill--calm");
    pill.classList.remove("reminder-pill--above-case");
    pill.classList.remove("reminder-pill--gold");
    pill.setAttribute("aria-hidden", "true");
    if (reminderTimer) {
      window.clearTimeout(reminderTimer);
      reminderTimer = null;
    }
  }

  function updateReminderPosition() {
    if (!pill) return;
    const center = slotRecords.get(2);
    const fallbackTop = 304;

    if (!center || !center.noteEl) {
      pill.style.top = `${fallbackTop}px`;
      return;
    }

    const slotTop = Number.parseFloat(center.el.style.top) || 46;
    const noteHeight = center.noteEl.offsetHeight || 208;
    const desired = slotTop + 22 + noteHeight + 13;
    pill.style.top = `${clamp(desired, 238, 342)}px`;
  }

  function swingNotes(strong = false) {
    for (const record of slotRecords.values()) {
      if (!record.noteEl) continue;
      const note = model.notes.find((candidate) => candidate.slot === record.slot);
      if (!note) continue;
      const state = getPhysics(note.id, record.slot);
      if (reduceMotion) {
        state.velocity = 0;
        continue;
      }
      state.velocity +=
        (strong ? 5.15 : 3.25) + (record.slot === 2 ? 0.65 : 0);
    }
  }

  function triggerFull(payload) {
    const reminder = payload?.reminder || payload?.body?.reminder || {};
    const attemptedTask =
      typeof payload?.attemptedTask === "string" ? payload.attemptedTask : "";
    const fullKey = [
      attemptedTask,
      reminder.spokenText || reminder.uiToast || "",
    ].join("|");

    // The store event, the SSE frame and the local POST response can all
    // announce the same rejection within a few milliseconds. Keep one swing.
    if (fullKey === lastFullKey && Date.now() - lastFullAt < 1200) {
      return;
    }
    lastFullKey = fullKey;
    lastFullAt = Date.now();

    setOpenState(true);
    if (!isElectron) manualPreviewClosed = false;
    setReminderAction(null);
    pill.classList.remove("reminder-pill--calm");
    pill.classList.remove("reminder-pill--above-case");
    pill.classList.remove("reminder-pill--gold");

    if (pillMain) {
      pillMain.textContent =
        reminder.uiToast ||
        "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事";
    }

    if (pillSub) {
      if (attemptedTask) {
        pillSub.hidden = false;
        pillSub.textContent = `已暂缓「${attemptedTask}」— 先完成眼前的一件再挂新的`;
      } else {
        pillSub.hidden = true;
        pillSub.textContent = "";
      }
    }

    updateReminderPosition();
    pill.classList.add("is-visible");
    pill.setAttribute("aria-hidden", "false");
    swingNotes(true);

    if (reminderTimer) window.clearTimeout(reminderTimer);
    reminderTimer = window.setTimeout(() => {
      reminderTimer = null;
      if (!destroyed) hideReminder();
    }, REMINDER_LIFETIME_MS);

    announce(
      attemptedTask
        ? `晾衣绳已满，已暂缓「${attemptedTask}」，请先完成眼前的一件。`
        : "晾衣绳已满，请先完成眼前的一件事。",
    );
  }

  function triggerProjectBaysFull(payload) {
    const reminder = payload?.reminder || payload?.body?.reminder || {};
    const mainText =
      reminder.uiToast ||
      "4 个主线木格已满 · 先推进或结项一条主线，别再开第 5 个战场";
    const subText =
      reminder.headline ||
      "主线木匣最多同时有 4 条活跃主线；散笺不占格位。";

    setOpenState(true);
    if (!isElectron) manualPreviewClosed = false;
    setReminderAction(null);
    pill?.classList.remove("reminder-pill--calm");
    pill?.classList.remove("reminder-pill--gold");
    pill?.classList.add("reminder-pill--above-case");

    if (pillMain) pillMain.textContent = mainText;
    if (pillSub) {
      pillSub.hidden = !subText;
      pillSub.textContent = subText;
    }

    updateReminderPosition();
    pill?.classList.add("is-visible");
    pill?.setAttribute("aria-hidden", "false");

    if (reminderTimer) window.clearTimeout(reminderTimer);
    reminderTimer = window.setTimeout(() => {
      reminderTimer = null;
      if (!destroyed) hideReminder();
    }, 5600);

    announce(`主线木匣已满：${mainText}`);
  }


  // ---------------------------------------------------------------------------
  // Preview studio inspector
  // ---------------------------------------------------------------------------

  function showInspector(body, title) {
    if (!inspector || isElectron) return;
    const safeBody = body && typeof body === "object" ? body : {};

    if (inspectorTitle) {
      inspectorTitle.textContent =
        title ||
        (safeBody.code === "CLOTHESLINE_FULL"
          ? "409 CLOTHESLINE_FULL · 晾衣绳已满"
          : safeBody.ok
            ? `${safeBody.status || 200} ${safeBody.code || "OK"} · 请求成功`
            : `请求失败 · ${safeBody.code || "UNKNOWN"}`);
    }

    if (inspectorSpoken) {
      inspectorSpoken.textContent =
        safeBody.reminder?.spokenText ||
        safeBody.spokenText ||
        safeBody.error ||
        "—";
    }

    if (inspectorAgent) {
      inspectorAgent.textContent =
        safeBody.reminder?.agentMessage ||
        safeBody.agentMessage ||
        safeBody.hint ||
        "—";
    }

    if (inspectorJson) {
      inspectorJson.textContent = JSON.stringify(safeBody, null, 2);
    }
    if (inspectorDetails) inspectorDetails.open = false;
    inspector.hidden = false;
  }

  function hideInspector() {
    if (inspector) inspector.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Preview studio actions
  // ---------------------------------------------------------------------------

  const MOSS_SAMPLES = [
    {
      title: "把明天要交的提案写完",
      detail: "先写第一段，不追求一次到位",
    },
    {
      title: "回复那封最重要的邮件",
      detail: "只处理这一封，其余稍后",
    },
    {
      title: "整理桌面上的三份纸",
      detail: "留下今天真正要看的那一份",
    },
  ];

  const AGY_SAMPLES = [
    {
      title: "给首页挑一个更安静的方向",
      detail: "只决定一件事：留白要不要再多一点",
    },
    {
      title: "修掉那个反复出现的小问题",
      detail: "先复现，再改最小的一处",
    },
    {
      title: "把本周计划收敛成三件事",
      detail: "写满三件就停，不再加第四件",
    },
  ];

  const DRAWER_SAMPLES = [
    {
      title: "等有空再回复的那封邮件",
      detail: "不急，先放在抽屉里",
    },
    {
      title: "下周再决定的小改动",
      detail: "不占今天的三个位置",
    },
    {
      title: "想读但还不急的一篇文章",
      detail: "留到收工后再打开",
    },
  ];

  function nextSample(source) {
    const list = source === "moss" ? MOSS_SAMPLES : AGY_SAMPLES;
    const item = list[sampleIndex % list.length];
    sampleIndex += 1;
    return item;
  }

  function nextDrawerSample() {
    const item = DRAWER_SAMPLES[drawerSampleIndex % DRAWER_SAMPLES.length];
    drawerSampleIndex += 1;
    return item;
  }

  function setButtonBusy(button, busy) {
    if (!button) return;
    button.disabled = Boolean(busy);
    button.dataset.busy = busy ? "1" : "";
  }

  async function simulateSource(source) {
    const button = source === "moss" ? mossButton : agyButton;
    if (!button || button.dataset.busy === "1") return;

    const sample = nextSample(source);
    setButtonBusy(button, true);
    setOpenState(true);
    manualPreviewClosed = false;
    previewHoverArmed = true;

    try {
      const result = await postNote({
        title: sample.title,
        detail: sample.detail,
        source,
      });

      if (result.data.code === "CLOTHESLINE_FULL") {
        triggerFull(result.data);
        showInspector(result.data);
        return;
      }

      if (result.response.ok && result.data.ok) {
        await refreshNotes();
        announce(
          `已模拟 ${source === "moss" ? "Moss" : "Anti-Gravity"} 挂上「${sample.title}」。`,
        );
      } else {
        showInspector(
          result.data,
          `请求失败 · HTTP ${result.status}`,
        );
      }
    } catch (error) {
      showInspector(
        {
          ok: false,
          code: "API_UNAVAILABLE",
          error: error.message,
          hint: `请确认 http://127.0.0.1:${configPort} 正在运行。`,
        },
        "LOCAL API · 连接失败",
      );
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function testFullCapacity() {
    if (!fullButton || fullButton.dataset.busy === "1") return;
    setButtonBusy(fullButton, true);
    setOpenState(true);
    manualPreviewClosed = false;
    previewHoverArmed = true;

    try {
      let fills = 0;
      while (model.count < MAX_SLOTS && fills < MAX_SLOTS) {
        const sample = nextSample(fills % 2 === 0 ? "moss" : "antigravity");
        const fillResult = await postNote({
          title: sample.title,
          detail: sample.detail,
          source: fills % 2 === 0 ? "moss" : "antigravity",
        });
        if (!fillResult.response.ok || !fillResult.data.ok) break;
        fills += 1;
        await refreshNotes();
      }

      const fourth = await postNote({
        title: "第四个新项目",
        detail: "满额拦截演示：它不应该被挂上晾衣绳",
        source: "moss",
      });

      if (fourth.data.code === "CLOTHESLINE_FULL") {
        triggerFull(fourth.data);
        showInspector(fourth.data);
        if (bridge) bridge.requestPeek(5500, "limit_rejected");
      } else if (fourth.response.ok && fourth.data.ok) {
        await refreshNotes();
        showInspector(
          fourth.data,
          "201 NOTE_ADDED · 出现了空位，第四张被接住了",
        );
      } else {
        showInspector(
          fourth.data,
          `请求失败 · HTTP ${fourth.status}`,
        );
      }

      await refreshNotes();
    } catch (error) {
      showInspector(
        {
          ok: false,
          code: "API_UNAVAILABLE",
          error: error.message,
          hint: `请确认 http://127.0.0.1:${configPort} 正在运行。`,
        },
        "LOCAL API · 连接失败",
      );
    } finally {
      setButtonBusy(fullButton, false);
    }
  }

  async function refreshFromStudio() {
    if (!refreshButton) return;
    setButtonBusy(refreshButton, true);
    try {
      const [data] = await Promise.all([
        refreshNotes({ quiet: false }),
        refreshDrawer({ quiet: false }),
        refreshDaily({ quiet: false }),
        refreshProjects({ quiet: false }),
      ]);
      if (data) {
        announce(
          `状态已刷新，当前晾衣绳上有 ${data.count || 0} 张便签。`,
        );
      }
    } finally {
      setButtonBusy(refreshButton, false);
    }
  }

  async function addDrawerSampleFromStudio() {
    if (!drawerAddButton || drawerAddButton.dataset.busy === "1") return;
    setButtonBusy(drawerAddButton, true);
    try {
      const sample = nextDrawerSample();
      const result = await apiRequest("/api/drawer", {
        method: "POST",
        body: {
          title: sample.title,
          detail: sample.detail,
          source: "manual",
        },
      });

      if (result.response.ok && result.data.ok) {
        await Promise.all([refreshDrawer(), refreshProjects()]);
        openDrawer();
        announce(`已往暂存抽屉放入「${sample.title}」。`);
      } else {
        showInspector(result.data, `请求失败 · HTTP ${result.status}`);
      }
    } catch (error) {
      showInspector(
        {
          ok: false,
          code: "API_UNAVAILABLE",
          error: error.message,
          hint: `请确认 http://127.0.0.1:${configPort} 正在运行。`,
        },
        "LOCAL API · 连接失败",
      );
    } finally {
      setButtonBusy(drawerAddButton, false);
    }
  }

  async function simulateProjectSlice() {
    if (!projectSliceButton || projectSliceButton.dataset.busy === "1") return;
    setButtonBusy(projectSliceButton, true);
    setOpenState(true);
    manualPreviewClosed = false;
    previewHoverArmed = true;

    try {
      const result = await apiRequest("/api/projects/slice", {
        method: "POST",
        body: {
          projectTitle: "奥德赛计划",
          color: "sage",
          steps: [
            {
              title: "改简历·找公司",
              detail: "先挑三家真正想去的公司，改一版两页简历",
              pocketTitle: "改简历·找公司",
              resonance: { token: "甲", role: "awaits" },
            },
            {
              title: "室内多智能体",
              detail: "把室内场景拆成一个能跑通的小实验",
              pocketTitle: "室内多智能体",
              resonance: { token: "甲", role: "feeds" },
            },
            {
              title: "周末 Vibe 作品",
              detail: "只做一个周末能收尾的小作品",
              pocketTitle: "周末 Vibe 作品",
            },
          ],
          source: "antigravity",
        },
      });

      if (!result.response.ok || !result.data.ok) {
        if (result.data.code === "PROJECT_BAYS_FULL") {
          triggerProjectBaysFull(result.data);
        }
        showInspector(result.data, `请求失败 · HTTP ${result.status}`);
        return;
      }

      const project = result.data.project || null;
      const queuedCount = Array.isArray(result.data.queuedItems)
        ? result.data.queuedItems.length
        : 0;

      await Promise.all([
        refreshNotes(),
        refreshDrawer(),
        refreshProjects(),
      ]);

      renderDeckBays();
      openDrawer();

      showCalmReminder(
        `已拆出主线「${project?.title || "奥德赛计划"}」· 3 条并行牌袋已铺开`,
        result.data.hungNote
          ? `第 1 步已挂上绳，其余 ${queuedCount} 步在各自袋中 · 悬停任一信物看共鸣`
          : `晾衣绳满了，${queuedCount} 步都安全收进并行牌袋`,
        5200,
      );
      announce(`已模拟主线拆步并拉下五格主线木匣。`);
    } catch (error) {
      showInspector(
        {
          ok: false,
          code: "API_UNAVAILABLE",
          error: error.message,
          hint: `请确认 http://127.0.0.1:${configPort} 正在运行。`,
        },
        "LOCAL API · 连接失败",
      );
    } finally {
      setButtonBusy(projectSliceButton, false);
    }
  }

  // ---------------------------------------------------------------------------
  // Dynamic interactivity / click-through
  // ---------------------------------------------------------------------------

  function setInteractive(interactive, force = false) {
    if (!bridge) return;
    const next = Boolean(interactive);
    if (force || next !== lastInteractive) {
      lastInteractive = next;
      bridge.setInteractive(next);
    }
  }

  function interactiveTargetFor(target) {
    if (!(target instanceof Element)) return false;
    if ((isDrawerOpen || isDailyOpen) && target.closest(".drawer-backdrop")) {
      return true;
    }
    return Boolean(
      target.closest(
        ".note, .ghost-slot, .composer, .top-handle, .composer-close, .composer-submit, .drawer-trigger, .holding-drawer, .daily-trigger, .daily-drawer, .reminder-pill.has-action, .george-tasks, .gt-clip, #rope-grip",
      ),
    );
  }

  function applyActiveResonance() {
    if (!stage) return;
    const key = activeResonanceKey;
    const active = Boolean(key);
    app?.classList.toggle("is-resonating-stage", active);

    for (const element of stage.querySelectorAll("[data-resonance-key]")) {
      element.classList.toggle(
        "is-resonating",
        active && (element.dataset.resonanceKey || "") === key,
      );
    }
    for (const element of stage.querySelectorAll("[data-resonance-keys]")) {
      const keys = (element.dataset.resonanceKeys || "")
        .split("|")
        .filter(Boolean);
      element.classList.toggle("is-resonating", active && keys.includes(key));
    }
    for (const element of stage.querySelectorAll("[data-hidden-resonance-keys]")) {
      const keys = (element.dataset.hiddenResonanceKeys || "")
        .split("|")
        .filter(Boolean);
      element.classList.toggle(
        "has-hidden-resonance",
        active && keys.includes(key),
      );
    }
  }

  function setActiveResonance(key) {
    const next = key || "";
    if (next === activeResonanceKey) return;
    activeResonanceKey = next;
    applyActiveResonance();
  }

  function resonanceKeyFromTarget(target) {
    if (!(target instanceof Element)) return "";
    const direct = target.closest("[data-resonance-key]");
    if (direct && direct.dataset.resonanceKey) {
      return direct.dataset.resonanceKey;
    }
    const multi = target.closest("[data-resonance-keys]");
    if (multi) {
      const keys = (multi.dataset.resonanceKeys || "").split("|").filter(Boolean);
      if (keys.length > 0) return keys[0];
    }
    const hidden = target.closest("[data-hidden-resonance-keys]");
    if (hidden) {
      const keys = (hidden.dataset.hiddenResonanceKeys || "")
        .split("|")
        .filter(Boolean);
      if (keys.length > 0) return keys[0];
    }
    return "";
  }

  function handlePointerMove(event) {
    if (isElectron) {
      const hovered = interactiveTargetFor(event.target);
      setInteractive(
        overlayOpen && (dragPointer !== null || hovered || composerSlot !== null),
      );
      return;
    }

    if (!previewBar) return;

    const stageRect = stage.getBoundingClientRect();
    const atTopEdge =
      event.clientY <= 4 &&
      event.clientX >= stageRect.left + EDGE_ANCHOR &&
      event.clientX <= stageRect.right - EDGE_ANCHOR;

    if (atTopEdge) {
      if (!overlayOpen && !previewDwellTimer) {
        previewDwellTimer = window.setTimeout(() => {
          previewDwellTimer = null;
          if (destroyed || overlayOpen) return;
          manualPreviewClosed = false;
          setOpenState(true);
        }, 95);
      }
    } else if (previewDwellTimer) {
      window.clearTimeout(previewDwellTimer);
      previewDwellTimer = null;
    }

    if (!overlayOpen || manualPreviewClosed) return;

    const overUi = Boolean(
      event.target instanceof Element &&
        event.target.closest(
          "#preview-bar, #inspector, .composer, .note, .ghost-slot, .top-handle, .drawer-trigger, .holding-drawer, .daily-trigger, .daily-drawer, .reminder-pill.has-action",
        ),
    );
    const insideDropZone =
      event.clientY <= 530 &&
      event.clientX >= stageRect.left &&
      event.clientX <= stageRect.right;

    if (overUi || insideDropZone) {
      previewHoverArmed = true;
      if (previewGraceTimer) {
        window.clearTimeout(previewGraceTimer);
        previewGraceTimer = null;
      }
      return;
    }

    if (previewHoverArmed) schedulePreviewGrace();
  }

  function schedulePreviewGrace() {
    if (previewGraceTimer || !overlayOpen || !previewHoverArmed) return;
    previewGraceTimer = window.setTimeout(() => {
      previewGraceTimer = null;
      if (destroyed || isElectron || manualPreviewClosed) return;
      setOpenState(false);
    }, 420);
  }

  function handlePointerLeave() {
    if (bridge) {
      if (!overlayOpen) setInteractive(false);
      return;
    }
    if (overlayOpen && !manualPreviewClosed && previewHoverArmed) {
      schedulePreviewGrace();
    }
  }

  // ---------------------------------------------------------------------------
  // Server-sent events
  // ---------------------------------------------------------------------------

  function scheduleSseReconnect() {
    if (destroyed || sseReconnectTimer) return;
    const attempt = Math.min(sseAttempt, 5);
    const delay = Math.min(8000, 550 * 2 ** attempt);
    sseReconnectTimer = window.setTimeout(() => {
      sseReconnectTimer = null;
      if (!destroyed) connectSse();
    }, delay);
  }

  function handleSseOpen() {
    sseAttempt = 0;
    if (sseReconnectTimer) {
      window.clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
  }

  function handleSseError() {
    if (destroyed) return;
    sseAttempt += 1;
    try {
      sse?.close();
    } catch {
      // Already closed.
    }
    sse = null;
    scheduleSseReconnect();
  }

  function connectSse() {
    if (destroyed) return;
    if (sseReconnectTimer) {
      window.clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }

    try {
      sse?.close();
    } catch {
      // Already closed.
    }

    try {
      sse = new EventSource(`${apiBase}/api/events`);
    } catch {
      scheduleSseReconnect();
      return;
    }

    sse.addEventListener("open", handleSseOpen);
    sse.addEventListener("error", handleSseError);

    sse.addEventListener("init", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      applyModel(data);
      applyDrawerPayload(data);
      if (Array.isArray(data.projects)) applyProjects(data);
      if (data.daily) applyDaily(data.daily);
    });

    sse.addEventListener("note_added", (event) => {
      const data = parseEventData(event);
      if (!applyPayloadState(data)) void refreshNotes();
      if (bridge) bridge.requestPeek(4200, "note_added");
    });

    sse.addEventListener("note_completed", (event) => {
      const data = parseEventData(event);
      if (!applyPayloadState(data)) void refreshNotes();
      if (bridge) bridge.requestPeek(2800, "note_completed");
    });

    sse.addEventListener("note_removed", (event) => {
      const data = parseEventData(event);
      if (!applyPayloadState(data)) void refreshNotes();
    });

    sse.addEventListener("note_updated", (event) => {
      const data = parseEventData(event);
      if (!applyPayloadState(data)) void refreshNotes();
    });

    sse.addEventListener("note_parked", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      if (!applyPayloadState(data)) void refreshNotes();
      applyDrawerPayload(data);
    });

    sse.addEventListener("drawer_updated", (event) => {
      const data = parseEventData(event);
      if (!applyDrawerPayload(data)) void refreshDrawer();
    });

    sse.addEventListener("projects_updated", (event) => {
      const data = parseEventData(event);
      if (!applyProjects(data)) void refreshProjects();
    });

    sse.addEventListener("daily_updated", (event) => {
      const data = parseEventData(event);
      if (data?.daily) {
        applyDaily(data.daily);
      } else if (!applyDaily(data)) {
        void refreshDaily();
      }
    });

    sse.addEventListener("sync_applied", (event) => {
      const data = parseEventData(event);
      if (!data) {
        void Promise.all([
          refreshNotes(),
          refreshDrawer(),
          refreshProjects(),
          refreshDaily(),
        ]);
        return;
      }
      if (!applyPayloadState(data)) void refreshNotes();
      if (!applyDrawerPayload(data)) void refreshDrawer();
      if (data.projects && !applyProjects(data.projects)) {
        void refreshProjects();
      }
      if (data.daily && !applyDaily(data.daily)) {
        void refreshDaily();
      }
      const overflowCount = Number(data.meta?.overflowToDrawerCount) || 0;
      if (overflowCount > 0) {
        showCalmReminder(
          "已同步合并另一台设备的便签",
          `绳上只留最新 3 张，多出的 ${overflowCount} 张已温柔收进木匣顶部`,
          4600,
        );
      }
    });

    sse.addEventListener("limit_rejected", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      triggerFull(data);
      if (bridge) bridge.requestPeek(5500, "limit_rejected");
    });

    sse.addEventListener("project_limit_rejected", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      triggerProjectBaysFull(data);
      if (bridge) bridge.requestPeek(5600, "project_limit_rejected");
    });

    sse.addEventListener("ui_peek", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      if (bridge) {
        bridge.requestPeek(data.durationMs, data.reason || "ui_peek");
      } else {
        setOpenState(true);
        manualPreviewClosed = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Wire up the page
  // ---------------------------------------------------------------------------

  function bindUi() {
    if (bridge && ropeGrip) {
      ropeGrip.addEventListener("pointerdown", event => {
        if (event.button !== 0 || dragPointer !== null) return;
        event.preventDefault();
        ropeGrip.setPointerCapture(event.pointerId);
        dragPointer = event.pointerId;
        bridge.ropeDrag("start");
      });
      const finishDrag = event => {
        if (event.pointerId !== dragPointer) return;
        dragPointer = null;
        bridge.ropeDrag(event.type === "pointerup" ? "drop" : "cancel");
        setInteractive(composerSlot !== null, true);
      };
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
        ropeGrip.addEventListener(type, finishDrag);
      }
    }
    topHandle?.addEventListener("click", () => {
      if (bridge) {
        bridge.requestPeek(6000, "handle_click");
      } else {
        manualPreviewClosed = false;
        setOpenState(true);
      }
    });

    drawerTrigger?.addEventListener("click", () => {
      toggleDrawer();
    });

    dailyTrigger?.addEventListener("click", () => {
      toggleDaily();
    });

    drawerClose?.addEventListener("click", () => {
      closeDrawer();
    });

    dailyClose?.addEventListener("click", () => {
      closeDaily();
    });

    drawerLip?.addEventListener("click", () => {
      closeDrawer();
    });

    dailyLip?.addEventListener("click", () => {
      closeDaily();
    });

    drawerBackdrop?.addEventListener("click", () => {
      if (isDailyOpen) closeDaily();
      else if (isDrawerOpen) closeDrawer();
    });

    autoPullSwitch?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const option = target?.closest("[data-auto-pull-mode]");
      if (!option) return;
      setAutoPullMode(option.dataset.autoPullMode, { announceChange: true });
    });

    caseUndoBtn?.addEventListener("click", () => {
      void undoCompleteDrawerItem();
    });

    reminderAction?.addEventListener("click", () => {
      const handler = currentReminderAction;
      if (typeof handler === "function") {
        void handler();
      }
    });

    bindPocketDrag();
    deckBays?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const openCreate = target.closest("[data-open-bay-create]");
      if (openCreate) {
        openBayCreate(Number(openCreate.dataset.openBayCreate));
        return;
      }

      const cancelCreate = target.closest("[data-cancel-bay-create]");
      if (cancelCreate) {
        cancelBayCreate();
        return;
      }

      const colorButton = target.closest("[data-bay-create-color]");
      if (colorButton) {
        setBayCreateColor(
          colorButton.dataset.bayCreateColor,
          colorButton,
        );
        return;
      }

      const openPocketCreateBtn = target.closest("[data-open-pocket-create]");
      if (openPocketCreateBtn) {
        const projectId = openPocketCreateBtn.dataset.openPocketCreate || "";
        if (
          projectId &&
          creatingPocketProjectId === projectId &&
          openPocketCreateBtn.classList.contains("bay-add-pocket-btn")
        ) {
          const draftKey = `pocket-create:${projectId}`;
          const liveValue =
            findBayDraftInput(draftKey)?.value ??
            bayDrafts.get(draftKey) ??
            "";
          if (!liveValue.trim()) {
            cancelPocketCreate();
            return;
          }
        }
        openPocketCreate(projectId);
        return;
      }

      const cancelPocketCreateBtn = target.closest("[data-cancel-pocket-create]");
      if (cancelPocketCreateBtn) {
        cancelPocketCreate();
        return;
      }

      const openPocketStepBtn = target.closest("[data-open-pocket-step]");
      if (openPocketStepBtn) {
        togglePocketStepForm(openPocketStepBtn.dataset.openPocketStep || "");
        return;
      }

      const pocketDepthBtn = target.closest("[data-pocket-depth]");
      if (pocketDepthBtn) {
        togglePocketExpansion(pocketDepthBtn.dataset.pocketDepth || "");
        return;
      }

      const pocketFanBtn = target.closest("[data-pocket-fan]");
      if (pocketFanBtn) {
        togglePocketExpansion(pocketFanBtn.dataset.pocketFan || "");
        return;
      }

      const removePocketBtn = target.closest("[data-pocket-remove]");
      if (removePocketBtn) {
        void removeProjectPocket(
          removePocketBtn.dataset.projectId || "",
          removePocketBtn.dataset.pocketRemove || "",
          removePocketBtn,
        );
        return;
      }

      const stampRoleBtn = target.closest("[data-stamp-role]");
      if (stampRoleBtn) {
        const tray = stampRoleBtn.closest(".stamp-tray");
        const nextRole =
          stampRoleBtn.dataset.stampRole === "awaits" ? "awaits" : "feeds";
        if (tray) {
          tray.dataset.role = nextRole;
          for (const chip of tray.querySelectorAll("[data-stamp-role]")) {
            const active = chip.dataset.stampRole === nextRole;
            chip.classList.toggle("is-active", active);
            chip.setAttribute("aria-pressed", active ? "true" : "false");
          }
          if (
            activeStampTarget &&
            activeStampTarget.id === tray.dataset.stampTray
          ) {
            activeStampTarget.role = nextRole;
          }
        }
        return;
      }

      const stampTokenBtn = target.closest("[data-stamp-token]");
      if (stampTokenBtn) {
        const tray = stampTokenBtn.closest(".stamp-tray");
        const itemId = tray?.dataset.stampTray || "";
        const item = drawerModel.items.find(
          (candidate) => candidate.id === itemId,
        );
        if (item) {
          void stampDrawerItem(
            item,
            stampTokenBtn.dataset.stampToken,
            tray?.dataset.role || "feeds",
          );
        }
        return;
      }

      const stampToggleBtn = target.closest("[data-toggle-stamp]");
      if (stampToggleBtn) {
        const item = drawerModel.items.find(
          (candidate) => candidate.id === stampToggleBtn.dataset.toggleStamp,
        );
        if (item) {
          const same =
            activeStampTarget && activeStampTarget.id === item.id;
          activeStampTarget = same
            ? null
            : {
                kind: "drawer",
                id: item.id,
                role: item.resonance?.role === "awaits" ? "awaits" : "feeds",
              };
          activeMoveDrawerId = null;
          renderDeckBays();
        }
        return;
      }

      const stampClearBtn = target.closest("[data-stamp-clear]");
      if (stampClearBtn) {
        const item = drawerModel.items.find(
          (candidate) => candidate.id === stampClearBtn.dataset.stampClear,
        );
        if (item) void clearDrawerResonance(item);
        return;
      }

      const moveToggleBtn = target.closest("[data-toggle-move]");
      if (moveToggleBtn) {
        const kind = moveToggleBtn.closest("[data-drag-item]")?.dataset.moveKind || "drawer";
        const item = moveSource(kind, moveToggleBtn.dataset.toggleMove);
        if (item) {
          const alreadyOpen = activeMoveKind === kind && activeMoveDrawerId === item.id;
          activeMoveDrawerId = alreadyOpen ? null : item.id;
          activeMoveKind = kind;
          activeStampTarget = null;
          renderDeckBays();
          if (!alreadyOpen) {
            const tray = deckBays.querySelector(".pocket-move-tray");
            tray?.scrollIntoView({ block: "nearest" });
            if (!event.detail) tray?.querySelector("button")?.focus();
          }
        }
        return;
      }

      const moveOptionBtn = target.closest("[data-move-pocket]");
      if (moveOptionBtn) {
        const tray = moveOptionBtn.closest(".pocket-move-tray");
        const kind = tray?.dataset.moveKind;
        const item = moveSource(kind, tray?.dataset.moveTray);
        if (item) void moveIntoPocket(kind, item, moveOptionBtn.dataset.movePocket || "", !event.detail);
        return;
      }

      const fanButton = target.closest("[data-bay-fan]");
      if (fanButton) {
        const key = fanButton.dataset.bayFan || "";
        expandedBayKey = expandedBayKey === key ? null : key;
        renderDeckBays();
        announce(
          expandedBayKey === "loose"
            ? "已翻开散笺牌堆。"
            : expandedBayKey
              ? "已翻开这一格的牌堆。"
              : "已收拢牌堆，只露最前两步。",
        );
        return;
      }

      const archiveButton = target.closest("[data-project-archive]");
      if (archiveButton) {
        const project = projectsModel.projects.find(
          (candidate) => candidate.id === archiveButton.dataset.projectArchive,
        );
        if (project) void archiveProject(project, archiveButton);
        return;
      }

      const focusButton = target.closest("[data-bay-focus-input]");
      if (focusButton) {
        focusBayInput(focusButton.dataset.bayFocusInput || "");
        return;
      }

      const restore = target.closest("[data-restore-item]");
      if (restore) {
        void setDrawerPause(restore, restore.dataset.restoreItem, false);
        return;
      }
      const pullButton = target.closest("[data-drawer-pull]");
      if (pullButton) {
        const item = drawerModel.items.find(
          (candidate) => candidate.id === pullButton.dataset.drawerPull,
        );
        if (item) void pullDrawerItem(item, pullButton);
        return;
      }

      const completeDrawerBtn = target.closest("[data-drawer-complete]");
      if (completeDrawerBtn) {
        const item = drawerModel.items.find(
          (candidate) =>
            candidate.id === completeDrawerBtn.dataset.drawerComplete,
        );
        if (item) void completeDrawerItemInCase(item, completeDrawerBtn);
        return;
      }

      const removeButton = target.closest("[data-drawer-remove]");
      if (removeButton) {
        const item = drawerModel.items.find(
          (candidate) => candidate.id === removeButton.dataset.drawerRemove,
        );
        if (item) void removeDrawerItem(item, removeButton);
        return;
      }

      const clickedBayForm = target.closest(".bay-form");
      if (clickedBayForm && !target.closest("button, input")) {
        const input = clickedBayForm.querySelector(".bay-input");
        if (input) {
          if (bridge) {
            setInteractive(true, true);
            bridge.focusWindow();
          }
          input.focus({ preventScroll: true });
        }
      }
    });

    let activeImeInput = null;
    let imeJustEndedInput = null;

    deckBays?.addEventListener("compositionstart", (event) => {
      if (event.target instanceof HTMLInputElement) {
        activeImeInput = event.target;
        imeJustEndedInput = null;
      }
    });

    deckBays?.addEventListener("compositionend", (event) => {
      const target =
        event.target instanceof HTMLInputElement ? event.target : null;
      activeImeInput = null;
      imeJustEndedInput = target;
      if (target) {
        window.setTimeout(() => {
          if (imeJustEndedInput === target) {
            imeJustEndedInput = null;
          }
        }, 0);
      }
    });

    deckBays?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.altKey) return;
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        activeImeInput === input
      ) {
        return;
      }
      if (imeJustEndedInput === input) {
        imeJustEndedInput = null;
        event.preventDefault();
        return;
      }
      const form = input.closest("form");
      if (!form) return;
      event.preventDefault();
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
      } else {
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      }
    });

    deckBays?.addEventListener("submit", (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (form.classList.contains("bay-form")) {
        event.preventDefault();
        void submitBayForm(form);
        return;
      }
      if (form.classList.contains("bay-create-form")) {
        event.preventDefault();
        void submitBayCreateForm(form);
        return;
      }
      if (form.classList.contains("pocket-create-form")) {
        event.preventDefault();
        void submitPocketCreateForm(form);
        return;
      }
      if (form.classList.contains("stamp-tray-custom")) {
        event.preventDefault();
        submitStampTrayForm(form);
      }
    });

    deckBays?.addEventListener("input", (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const key = input.dataset.draftKey;
      if (!key) return;
      if (input.value) bayDrafts.set(key, input.value);
      else bayDrafts.delete(key);
    });

    deckBays?.addEventListener("focusin", (event) => {
      if (!bridge) return;
      if (
        event.target instanceof Element &&
        event.target.closest("input")
      ) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
    });

    dailyForm?.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitDailyForm(dailyForm);
    });

    dailyForm?.addEventListener("focusin", (event) => {
      if (!bridge) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".drawer-input")
      ) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
    });

    dailyList?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const itemElement = target.closest(".daily-item");
      if (!itemElement) return;
      const item = dailyModel.items.find(
        (candidate) => candidate.id === itemElement.dataset.dailyId,
      );
      if (!item) return;

      const sealButton = target.closest("[data-daily-seal]");
      if (sealButton) {
        const status = item.todayStatus === "done" ? "undo" : "done";
        void checkDailyItem(item, status, sealButton);
        return;
      }

      const hangButton = target.closest("[data-daily-hang]");
      if (hangButton) {
        void hangDailyItem(item, hangButton);
        return;
      }

      const skipButton = target.closest("[data-daily-skip]");
      if (skipButton) {
        void checkDailyItem(item, "skip", skipButton);
        return;
      }

      const undoButton = target.closest("[data-daily-undo]");
      if (undoButton) {
        void checkDailyItem(item, "undo", undoButton);
        return;
      }

      const removeButton = target.closest("[data-daily-remove]");
      if (removeButton) {
        void removeDailyItem(item, removeButton);
      }
    });

    slotsRoot.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      if (target.closest("[data-composer-close]")) {
        closeComposer();
        return;
      }

      if (target.closest("[data-composer-switch-slice]")) {
        const form = target.closest(".composer");
        const noteId = form?.dataset.noteId;
        const note = noteId
          ? model.notes.find((candidate) => candidate.id === noteId)
          : null;
        if (note) {
          openSlicer(slotRecords.get(note.slot), note);
        }
        return;
      }

      const swatch = target.closest("[data-color-choice]");
      if (swatch) {
        const form = swatch.closest(".composer");
        if (!form) return;
        const chosen = swatch.dataset.colorChoice;
        if (!VALID_COLORS.has(chosen)) return;
        form.dataset.color = chosen;
        for (const option of form.querySelectorAll("[data-color-choice]")) {
          const active = option === swatch;
          option.classList.toggle("is-active", active);
          option.setAttribute("aria-pressed", active ? "true" : "false");
        }
        return;
      }

      const projectChip = target.closest("[data-select-project]");
      if (projectChip) {
        const form = projectChip.closest(".composer");
        if (!form) return;
        const choice = projectChip.dataset.selectProject || "";
        form.dataset.projectId = choice;

        const newInput = form.querySelector(
          'input[name="newProjectTitle"]',
        );
        if (newInput) {
          newInput.hidden = choice !== "__new__";
          if (!newInput.hidden) {
            newInput.focus({ preventScroll: true });
          }
        }

        for (const chip of form.querySelectorAll("[data-select-project]")) {
          const active = chip === projectChip;
          chip.classList.toggle("is-active", active);
          chip.setAttribute("aria-pressed", active ? "true" : "false");
        }

        const chipColor = projectChip.dataset.projectColor || "";
        if (choice !== "__new__" && VALID_COLORS.has(chipColor)) {
          form.dataset.color = chipColor;
          for (const swatch of form.querySelectorAll("[data-color-choice]")) {
            const active = swatch.dataset.colorChoice === chipColor;
            swatch.classList.toggle("is-active", active);
            swatch.setAttribute("aria-pressed", active ? "true" : "false");
          }
        }
        syncComposerPocketChips(form);
        syncComposerResonance(form);
        return;
      }

      const pocketChip = target.closest("[data-select-pocket]");
      if (pocketChip) {
        const form = pocketChip.closest(".composer");
        if (!form) return;
        form.dataset.pocketId = pocketChip.dataset.selectPocket || "";
        for (const chip of form.querySelectorAll("[data-select-pocket]")) {
          const active = chip === pocketChip;
          chip.classList.toggle("is-active", active);
          chip.setAttribute("aria-pressed", active ? "true" : "false");
        }
        return;
      }

      const resonanceRoleChip = target.closest("[data-resonance-role]");
      if (resonanceRoleChip) {
        const form = resonanceRoleChip.closest(".composer");
        if (!form) return;
        const choice = resonanceRoleChip.dataset.resonanceRole || "";
        form.dataset.resonanceRole = choice;
        if (!choice) form.dataset.resonanceToken = "";
        syncComposerResonance(form);
        return;
      }

      const resonanceTokenChip = target.closest("[data-resonance-token]");
      if (resonanceTokenChip) {
        const form = resonanceTokenChip.closest(".composer");
        if (!form) return;
        if (!form.dataset.resonanceRole) {
          form.dataset.resonanceRole = "feeds";
        }
        form.dataset.resonanceToken =
          resonanceTokenChip.dataset.resonanceToken || "";
        syncComposerResonance(form);
        return;
      }

      const action = target.closest("[data-action]");
      if (action) {
        const noteElement = action.closest(".note");
        if (!noteElement) return;
        const note = model.notes.find(
          (candidate) => candidate.id === noteElement.dataset.noteId,
        );
        if (!note) return;
        if (noteElement.dataset.busy === "1") return;
        if (action.dataset.action === "pick-next") {
          openNextPicker(noteElement, note);
        } else if (action.dataset.action === "close-next") {
          closeNextPicker(true);
        } else if (action.dataset.action === "choose-next") {
          void chooseNext(noteElement, note, action.dataset.nextChoice || null);
        } else if (action.dataset.action === "defer-today" && !note.dailyId) {
          void parkNote(note, noteElement, { deferToday: true });
        } else if (action.dataset.action === "wait-agent" && !note.dailyId) {
          void parkNote(note, noteElement, { waitingForAgent: true });
        } else if (action.dataset.action === "complete") {
          void completeNote(note, noteElement);
        } else if (action.dataset.action === "slice") {
          openSlicer(slotRecords.get(note.slot), note);
        } else if (action.dataset.action === "edit") {
          openEditor(slotRecords.get(note.slot), note);
        } else if (action.dataset.action === "park") {
          void parkNote(note, noteElement);
        } else if (action.dataset.action === "remove") {
          void removeNote(note, noteElement);
        }
        return;
      }

      const defer = target.closest("[data-defer-item]");
      if (defer) {
        void setDrawerPause(defer, defer.dataset.deferItem, true);
        return;
      }
      const ghostPullBtn = target.closest("[data-ghost-pull]");
      if (ghostPullBtn) {
        const item = drawerModel.items.find(
          (candidate) => candidate.id === ghostPullBtn.dataset.ghostPull,
        );
        const preferredSlot = Number(ghostPullBtn.dataset.slot);
        if (item) {
          void pullDrawerItem(
            item,
            ghostPullBtn,
            Number.isInteger(preferredSlot) ? preferredSlot : null,
          );
        }
        return;
      }

      const ghostDrawerBtn = target.closest("[data-ghost-open-drawer]");
      if (ghostDrawerBtn) {
        openDrawer();
        return;
      }

      const ghostComposeBtn = target.closest("[data-ghost-compose]");
      if (ghostComposeBtn) {
        const slot = Number(ghostComposeBtn.dataset.ghostCompose);
        openComposer(slotRecords.get(slot));
        return;
      }

      const ghost = target.closest(".ghost-slot");
      if (ghost) {
        const slot = Number(ghost.dataset.slot);
        openComposer(slotRecords.get(slot));
      }
    });

    slotsRoot.addEventListener("dblclick", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest("button, input, .composer")) return;
      const paper = target.closest(".note-title, .note-detail");
      if (!paper) return;
      const noteElement = paper.closest(".note");
      if (!noteElement) return;
      const note = model.notes.find(
        (candidate) => candidate.id === noteElement.dataset.noteId,
      );
      if (!note) return;
      event.preventDefault();
      openEditor(slotRecords.get(note.slot), note);
    });

    slotsRoot.addEventListener("submit", (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (!form.classList.contains("composer")) return;
      event.preventDefault();
      if (form.dataset.mode === "slice") {
        void submitSlicer(form);
      } else {
        void submitComposer(form);
      }
    });

    slotsRoot.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement)) return;
      if (!target.closest(".composer--slice")) return;
      const form = target.closest("form");
      if (!form) return;
      event.preventDefault();
      form.requestSubmit();
    });

    slotsRoot.addEventListener("focusin", (event) => {
      if (!bridge) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".composer-input, .composer-textarea")
      ) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
    });

    slotsRoot.addEventListener("input", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (!target.classList.contains("composer-resonance-input")) return;
      const form = target.closest(".composer");
      if (!form) return;
      const token = target.value.trim().slice(0, 8);
      form.dataset.resonanceToken = token;
      if (token && !form.dataset.resonanceRole) {
        form.dataset.resonanceRole = "feeds";
      }
      for (const chip of form.querySelectorAll("[data-resonance-token]")) {
        const active = chip.dataset.resonanceToken === token;
        chip.classList.toggle("is-active", active);
        chip.setAttribute("aria-pressed", active ? "true" : "false");
      }
      for (const chip of form.querySelectorAll("[data-resonance-role]")) {
        const active =
          (chip.dataset.resonanceRole || "") ===
          (form.dataset.resonanceRole || "");
        chip.classList.toggle("is-active", active);
        chip.setAttribute("aria-pressed", active ? "true" : "false");
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (closeNextPicker(true)) {
        event.preventDefault();
        return;
      }
      if (composerSlot !== null) {
        event.preventDefault();
        closeComposer();
        return;
      }
      if (activeStampTarget || activeMoveDrawerId) {
        event.preventDefault();
        activeStampTarget = null;
        activeMoveDrawerId = null;
        renderDeckBays();
        return;
      }
      if (creatingPocketProjectId) {
        event.preventDefault();
        cancelPocketCreate();
        return;
      }
      if (openPocketInputKey) {
        event.preventDefault();
        openPocketInputKey = null;
        renderDeckBays();
        return;
      }
      if (expandedPocketKeys.size > 0) {
        event.preventDefault();
        expandedPocketKeys.clear();
        renderDeckBays();
        return;
      }
      if (creatingBaySlot !== null) {
        event.preventDefault();
        cancelBayCreate();
        return;
      }
      if (expandedBayKey !== null) {
        event.preventDefault();
        expandedBayKey = null;
        renderDeckBays();
        return;
      }
      if (isDailyOpen) {
        event.preventDefault();
        closeDaily();
        return;
      }
      if (isDrawerOpen) {
        event.preventDefault();
        closeDrawer();
      }
    });

    document.addEventListener("pointerdown", (event) => {
      if (!event.target.closest(".next-picker")) closeNextPicker();
    });
    document.addEventListener("pointermove", handlePointerMove, {
      passive: true,
    });
    document.addEventListener("pointerleave", handlePointerLeave);

    stage.addEventListener(
      "pointerover",
      (event) => {
        setActiveResonance(resonanceKeyFromTarget(event.target));
      },
      { passive: true },
    );
    stage.addEventListener("pointerleave", () => {
      setActiveResonance("");
    });

    window.addEventListener("resize", () => {
      measureScene();
      updateReminderPosition();
    });

    window.addEventListener("online", () => {
      void apiRequest("/api/sync", {
        method: "POST",
        body: { reason: "renderer_online" },
      }).catch(() => {});
    });

    toggleButton?.addEventListener("click", () => {
      if (overlayOpen) {
        manualPreviewClosed = true;
        setOpenState(false);
      } else {
        manualPreviewClosed = false;
        previewHoverArmed = true;
        setOpenState(true);
      }
    });

    mossButton?.addEventListener("click", () => {
      void simulateSource("moss");
    });

    agyButton?.addEventListener("click", () => {
      void simulateSource("antigravity");
    });

    fullButton?.addEventListener("click", () => {
      void testFullCapacity();
    });

    refreshButton?.addEventListener("click", () => {
      void refreshFromStudio();
    });

    drawerAddButton?.addEventListener("click", () => {
      void addDrawerSampleFromStudio();
    });

    dailyOpenButton?.addEventListener("click", () => {
      toggleDaily();
    });

    projectSliceButton?.addEventListener("click", () => {
      void simulateProjectSlice();
    });

    inspectorClose?.addEventListener("click", hideInspector);

    if (!isElectron && previewBar) {
      previewBar.addEventListener("pointerenter", () => {
        if (previewGraceTimer) {
          window.clearTimeout(previewGraceTimer);
          previewGraceTimer = null;
        }
      });
    }
  }

  async function bootstrap() {
    applyMode();
    syncAutoPullSwitchUi();
    buildSlots();
    bindUi();
    renderAllSlots();
    measureScene();
    rafId = window.requestAnimationFrame(frame);

    if (bridge) {
      bridge.onStateChange((state) => {
        applyOverlayState(state);
      });

      try {
        const config = await bridge.getConfig();
        if (config && Number.isInteger(config.port) && config.port > 0) {
          configPort = config.port;
        }
        updateApiBase();
        if (config) applyOverlayState(config);
      } catch {
        updateApiBase();
      }
    } else {
      updateApiBase();
      setOpenState(true);
    }

    if (destroyed) return;
    connectSse();
    await refreshNotes();
    if (destroyed) return;
    await refreshDrawer();
    if (destroyed) return;
    await refreshProjects();
    if (destroyed) return;
    await refreshDaily();
    if (destroyed) return;

    lastDailyDateKey = dailyModel.dateKey || logicalDateKey();
    lastDailyRolloverCheckAt = Date.now();
    updateDailyBadge();

    timestampTimer = window.setInterval(refreshTimestamps, 30000);
  }

  function teardown() {
    if (destroyed) return;
    destroyed = true;

    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;

    if (timestampTimer) window.clearInterval(timestampTimer);
    timestampTimer = null;

    if (reminderTimer) window.clearTimeout(reminderTimer);
    reminderTimer = null;

    if (caseUndoTimer) window.clearTimeout(caseUndoTimer);
    caseUndoTimer = null;

    if (previewDwellTimer) window.clearTimeout(previewDwellTimer);
    previewDwellTimer = null;

    if (previewGraceTimer) window.clearTimeout(previewGraceTimer);
    previewGraceTimer = null;

    if (sseReconnectTimer) window.clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;

    for (const id of timers) window.clearTimeout(id);
    timers.clear();

    try {
      sse?.close();
    } catch {
      // Already closed.
    }
    sse = null;
  }

  window.__focusLineGetUiSnapshot = function getFocusLineUiSnapshot() {
    return {
      mode: isElectron ? "overlay" : "preview",
      overlayOpen,
      georgeHealth: document.querySelector("#george-tasks")?.dataset.health || "not-loaded",
      georgePC: document.querySelectorAll("#george-tasks .gt-row[data-origin=george]").length,
      georgeNext: document.querySelectorAll("#george-tasks .gt-row .gt-next-label").length,
      georgeClips: document.querySelectorAll("#slots .gt-clip").length,
      georgeClipVisible: Array.from(document.querySelectorAll("#slots .gt-clip")).filter(el => el.getClientRects().length).length,
      georgeRows: document.querySelectorAll("#george-tasks .gt-row").length,
      georgeVisible: Boolean(document.querySelector("#george-tasks")?.getClientRects().length),
      overlayPinned,
      showHandle,
      isDrawerOpen,
      isDailyOpen,
      expandedBayKey,
      expandedPocketKeys: [...expandedPocketKeys],
      creatingBaySlot,
      creatingPocketProjectId,
      openPocketInputKey,
      composerSlot,
      composerMode,
      editingNoteId,
      activeResonanceKey,
      activeStampTarget,
      activeMoveDrawerId,
      autoPullMode,
      pendingDrawerUndo,
      draftKeys: [...bayDrafts.keys()],
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
    };
  };

  window.addEventListener("beforeunload", teardown);
  window.addEventListener("pagehide", teardown);

  void bootstrap();
})();
