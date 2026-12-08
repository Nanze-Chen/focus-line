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
  const srStatus = document.getElementById("sr-status");
  const previewBar = document.getElementById("preview-bar");
  const toggleButton = document.getElementById("btn-toggle");
  const mossButton = document.getElementById("btn-moss");
  const agyButton = document.getElementById("btn-agy");
  const fullButton = document.getElementById("btn-full");
  const refreshButton = document.getElementById("btn-refresh");
  const drawerAddButton = document.getElementById("btn-drawer-add");
  const lanesToggleButton = document.getElementById("btn-lanes-toggle");
  const drawerTrigger = document.getElementById("drawer-trigger");
  const drawerBadge = document.getElementById("drawer-badge");
  const holdingDrawer = document.getElementById("holding-drawer");
  const drawerClose = document.getElementById("drawer-close");
  const drawerLip = document.getElementById("drawer-lip");
  const drawerBackdrop = document.getElementById("drawer-backdrop");
  const drawerMeta = document.getElementById("drawer-meta");
  const drawerForm = document.getElementById("drawer-form");
  const drawerList = document.getElementById("drawer-list");
  const drawerEmpty = document.getElementById("drawer-empty");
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
      lane: "主线",
      laneHint: "放今天最需要心流的一件事",
    },
    {
      slot: 2,
      t: 0.5,
      restTilt: 0.6,
      color: "sage",
      lane: "推进",
      laneHint: "放需要跟进或衔接的事",
    },
    {
      slot: 3,
      t: 0.77,
      restTilt: 2.1,
      color: "apricot",
      lane: "轻事",
      laneHint: "放 15 分钟能顺手清掉的小事",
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
  let showLanes = true;
  let isDrawerOpen = false;
  let drawerModel = { items: [], count: 0 };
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
  let quietSyncNoteId = null;
  let composerPosting = false;
  let lastInteractive = null;
  let reminderTimer = null;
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

  // ---------------------------------------------------------------------------
  // Mode / fabric of the stage
  // ---------------------------------------------------------------------------

  function slotLane(slot) {
    return SLOT_CONFIG[slot - 1] || SLOT_CONFIG[0];
  }

  function applyLaneVisibility() {
    document.body.classList.toggle("lanes-enabled", showLanes);
    if (lanesToggleButton) {
      lanesToggleButton.textContent = showLanes ? "三车道标签：开" : "三车道标签：关";
      lanesToggleButton.setAttribute("aria-pressed", showLanes ? "true" : "false");
    }
  }

  function setShowLanes(next) {
    showLanes = Boolean(next);
    applyLaneVisibility();
  }

  function applyMode() {
    document.body.classList.toggle("overlay-mode", isElectron);
    document.body.classList.toggle("preview-mode", !isElectron);
    applyLaneVisibility();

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
      if (composer) surfaces.push(composer);
    }
    for (const surface of surfaces) {
      for (const input of surface.querySelectorAll("input, textarea")) {
        if (input.value) {
          preservedInputState = {
            input,
            start: input.value.length,
            end: input.value.length,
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
        if (saved && saved.input && saved.input.isConnected) {
          window.requestAnimationFrame(() => {
            if (destroyed || !overlayOpen || !saved.input.isConnected) return;
            if (bridge) bridge.focusWindow();
            saved.input.focus({ preventScroll: true });
            if (
              typeof saved.start === "number" &&
              typeof saved.end === "number"
            ) {
              try {
                saved.input.setSelectionRange(saved.start, saved.end);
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
      rememberPreservedInputState();
      if (bridge) setInteractive(false, true);
    }
  }

  function applyOverlayState(state) {
    if (!state || typeof state !== "object") return;
    overlayPinned = Boolean(state.isPinned);
    showHandle = state.showHandle !== false;
    app.classList.toggle("show-handle", showHandle);
    if (typeof state.showLanes === "boolean") setShowLanes(state.showLanes);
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
          <span class="lane-tag">/ ${slotLane(note.slot).lane}</span>
        </span>
        <span class="note-tags">
          <span class="source-pill"></span>
          <span class="note-daily-tag" hidden>日课</span>
        </span>
      </header>
      <h2 class="note-title"></h2>
      <p class="note-detail"></p>
      <time class="note-time"></time>
      <div class="note-actions">
        <button class="note-action note-action--complete" type="button" data-action="complete" aria-label="完成这张便签">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.4 6.3l2.4 2.4 4.8-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>完成</span>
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
    const dailyTag = element.querySelector(".note-daily-tag");
    const source = sourceMeta(note.source);
    element.dataset.color = VALID_COLORS.has(note.color) ? note.color : "cream";
    element.dataset.createdAt = note.createdAt || new Date().toISOString();
    element.setAttribute("aria-label", `第 ${note.slot} 号位专注便签`);

    const title = element.querySelector(".note-title");
    const detail = element.querySelector(".note-detail");
    const time = element.querySelector(".note-time");
    const stamp = element.querySelector(".slot-stamp");
    const laneTag = element.querySelector(".lane-tag");
    const iso = note.createdAt || new Date().toISOString();
    const ageInfo = getNoteAgeInfo(iso);

    if (stamp) stamp.textContent = pad(note.slot);
    if (laneTag) laneTag.textContent = `/ ${slotLane(note.slot).lane}`;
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

    const completeButton = element.querySelector('[data-action="complete"]');
    const editButton = element.querySelector('[data-action="edit"]');
    const parkButton = element.querySelector('[data-action="park"]');
    const removeButton = element.querySelector('[data-action="remove"]');
    if (completeButton) {
      completeButton.setAttribute("aria-label", `完成「${note.title || "这张便签"}」`);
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

  function createGhostElement(record) {
    const ghost = document.createElement("button");
    ghost.type = "button";
    ghost.className = "ghost-slot";
    ghost.dataset.slot = String(record.slot);
    ghost.setAttribute(
      "aria-label",
      `第 ${record.slot} 号空位，夹上一张专注便签`,
    );
    ghost.innerHTML = `
      <span class="ghost-label">
        <span class="ghost-index">${pad(record.slot)} · 空位</span>
        <span class="lane-tag">/ ${slotLane(record.slot).lane}</span>
      </span>
      <span class="ghost-hint">+ 夹上一张专注便签</span>
      <span class="ghost-whisper lane-hint">${slotLane(record.slot).laneHint}</span>
    `;
    return ghost;
  }

  function buildComposer(slot, existingNote = null) {
    const isEdit = Boolean(existingNote);
    const form = document.createElement("form");
    form.className = "composer";
    form.dataset.slot = String(slot);
    form.dataset.mode = isEdit ? "edit" : "create";
    form.dataset.color = isEdit
      ? VALID_COLORS.has(existingNote.color)
        ? existingNote.color
        : "cream"
      : SLOT_CONFIG[slot - 1]?.color || "cream";
    if (isEdit) form.dataset.noteId = existingNote.id;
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
          <span class="lane-tag">/ ${slotLane(slot).lane}</span>
        </span>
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

    return form;
  }

  function ensureGhost(record) {
    if (composerSlot === record.slot) return;
    if (record.ghostEl && record.ghostEl.isConnected) return;
    if (record.noteEl) return;
    const ghost = createGhostElement(record);
    record.ghostEl = ghost;
    record.mount.replaceChildren(ghost);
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
      const composer = buildComposer(record.slot, editingNote);
      record.composerEl = composer;
      record.noteEl = null;
      record.ghostEl = null;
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

  function closeComposer() {
    if (composerSlot === null) return;
    const slot = composerSlot;
    const editedId = editingNoteId;
    composerSlot = null;
    editingNoteId = null;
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
    const isEdit = form.dataset.mode === "edit";
    const submit = form.querySelector(".composer-submit");
    const inputs = form.querySelectorAll(".composer-input");
    if (submit) {
      submit.disabled = busy;
      submit.textContent = busy
        ? isEdit
          ? "正在保存…"
          : "正在夹上…"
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

    spring.target = BASE_SAG + model.count * 12;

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
      const geometry = curvePoint(record.t, sceneWidth, spring.value);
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
        slot,
        title: typeof raw.title === "string" ? raw.title : "未命名专注便签",
        detail: typeof raw.detail === "string" ? raw.detail : "",
        color: VALID_COLORS.has(raw.color) ? raw.color : SLOT_CONFIG[slot - 1].color,
        source: typeof raw.source === "string" ? raw.source : "manual",
        dailyId: typeof raw.dailyId === "string" ? raw.dailyId : "",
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
    const previousCount = model.count;

    for (const note of notes) {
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
        title:
          typeof raw.title === "string" && raw.title.trim()
            ? raw.title
            : "未命名暂存事项",
        detail: typeof raw.detail === "string" ? raw.detail : "",
        color: typeof raw.color === "string" ? raw.color : "",
        source: typeof raw.source === "string" ? raw.source : "manual",
        parkedAt: typeof raw.parkedAt === "string" ? raw.parkedAt : "",
        reason: typeof raw.reason === "string" ? raw.reason : "",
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
        count > 0 ? `暂存纸匣中有 ${count} 条待办` : "暂存纸匣是空的",
      );
    }
    drawerTrigger?.classList.toggle("has-items", count > 0);
    drawerTrigger?.setAttribute(
      "title",
      count > 0 ? `暂存纸匣 · ${count} 条待办` : "暂存纸匣",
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

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "drawer-action drawer-action--remove";
    removeButton.dataset.drawerRemove = item.id;
    removeButton.innerHTML = `<svg viewBox="0 0 11 11" width="11" height="11" fill="none" aria-hidden="true" focusable="false"><path d="M2.6 2.6l5.8 5.8M8.4 2.6L2.6 8.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    removeButton.setAttribute("title", "从纸匣移除");
    removeButton.setAttribute("aria-label", `从暂存纸匣移除「${item.title}」`);

    actions.append(pullButton, removeButton);
    slot.append(sourceEl, actions);
    element.append(number, copy, slot);
    return element;
  }

  function renderDrawer() {
    if (!drawerList) return;
    const items = drawerModel.items;
    const count = drawerModel.count;
    drawerList.replaceChildren(...items.map(createDrawerItemElement));
    if (drawerEmpty) drawerEmpty.hidden = items.length > 0;
    if (drawerMeta) {
      drawerMeta.textContent = count > 0 ? `${pad(count)} 张候补` : "空匣";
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
    renderDrawer();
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
    app?.classList.toggle("drawer-open", isDrawerOpen);
    holdingDrawer?.classList.toggle("is-open", isDrawerOpen);
    drawerTrigger?.classList.toggle("is-open", isDrawerOpen);
    drawerTrigger?.setAttribute("aria-expanded", isDrawerOpen ? "true" : "false");
    drawerTrigger?.setAttribute(
      "aria-label",
      isDrawerOpen ? "收起暂存纸匣" : "拉下暂存纸匣",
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
    void refreshDrawer();
    window.requestAnimationFrame(() => {
      if (destroyed || !drawerList || !isDrawerOpen) return;
      drawerList.scrollTop = 0;
    });
    announce("已拉下暂存抽屉。");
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
    announce("已收起暂存抽屉。");
  }

  function toggleDrawer() {
    if (isDrawerOpen) closeDrawer();
    else openDrawer();
  }

  async function submitDrawerForm(form) {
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
      const result = await apiRequest("/api/drawer", {
        method: "POST",
        body: { title, source: "manual" },
      });
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `放入失败（HTTP ${result.status}）`);
      }
      if (input) input.value = "";
      await refreshDrawer();
      if (drawerList) drawerList.scrollTop = drawerList.scrollHeight;
      announce(`已把「${title}」放进暂存抽屉。`);
    } catch (error) {
      announce(`放入暂存抽屉失败：${error.message}`);
    } finally {
      if (!destroyed && submit && submit.isConnected) {
        submit.disabled = false;
      }
    }
  }

  async function pullDrawerItem(item, button) {
    if (!item || (button && button.dataset.busy === "1")) return;
    if (button) {
      button.dataset.busy = "1";
      button.disabled = true;
    }

    try {
      const result = await apiRequest(
        `/api/drawer/${encodeURIComponent(item.id)}/pull`,
        { method: "POST", body: {} },
      );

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

      await refreshNotes();
      await refreshDrawer();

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
        { method: "POST", body: { status } },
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
        { method: "POST" },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `完成失败（HTTP ${result.status}）`);
      }

      const autoPulledNote = result.data.autoPulledNote || null;
      const drawerCount = Number.isInteger(result.data.drawerCount)
        ? result.data.drawerCount
        : null;

      await refreshNotes();
      await refreshDrawer();

      if (autoPulledNote) {
        showCalmReminder(
          `已完成「${note.title}」· 已从暂存抽屉拉出「${autoPulledNote.title}」补位`,
          drawerCount && drawerCount > 0
            ? `抽屉里还剩 ${drawerCount} 条待办`
            : "暂存抽屉已清空",
          4200,
        );
        announce(
          `「${note.title}」已完成，已从暂存抽屉拉出「${autoPulledNote.title}」补位。`,
        );
      } else {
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
      announce(`已从晾衣绳取下「${note.title}」。`);
    } catch (error) {
      noteElement.classList.remove("is-removing");
      delete noteElement.dataset.busy;
      announce(`移除失败：${error.message}`);
      await refreshNotes();
    }
  }

  async function parkNote(note, noteElement) {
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
        { method: "POST", body: {} },
      );
      if (!result.response.ok || !result.data.ok) {
        throw new Error(result.data.error || `暂存失败（HTTP ${result.status}）`);
      }

      const drawerCount = Number.isInteger(result.data.drawerCount)
        ? result.data.drawerCount
        : null;

      await refreshNotes();
      await refreshDrawer();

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

    setComposerError(form, "");
    if (!title) {
      setComposerError(form, "先写下一件真正要紧的事。");
      titleInput?.focus({ preventScroll: true });
      return;
    }

    composerPosting = true;
    setComposerBusy(form, true);

    try {
      if (isEdit && noteId) {
        const result = await apiRequest(
          `/api/notes/${encodeURIComponent(noteId)}`,
          { method: "PATCH", body: { title, detail, color } },
        );

        if (result.response.ok && result.data.ok) {
          // The edited note never left the line: bring it back without the
          // heavy drop-in animation, then let the model refresh settle it.
          quietSyncNoteId = noteId;
          closeComposer();
          await refreshNotes();
          announce(`已更新「${title}」。`);
          return;
        }

        setComposerError(
          form,
          result.data.error || `保存失败（HTTP ${result.status}）`,
        );
        return;
      }

      const result = await postNote({
        title,
        detail,
        source: "manual",
        slot: Number.isInteger(slot) ? slot : undefined,
      });

      if (result.response.ok && result.data.ok) {
        closeComposer();
        await refreshNotes();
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

  // ---------------------------------------------------------------------------
  // Full-capacity feedback
  // ---------------------------------------------------------------------------

  function showCalmReminder(mainText, subText = "", durationMs = 4200) {
    if (!pill) return;
    pill.classList.add("reminder-pill--calm");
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
    pill.classList.remove("is-visible");
    pill.classList.remove("reminder-pill--calm");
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
    pill.classList.remove("reminder-pill--calm");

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
        await refreshDrawer();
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
        ".note, .ghost-slot, .composer, .top-handle, .composer-close, .composer-submit, .drawer-trigger, .holding-drawer, .daily-trigger, .daily-drawer, #rope-grip",
      ),
    );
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
          "#preview-bar, #inspector, .composer, .note, .ghost-slot, .top-handle, .drawer-trigger, .holding-drawer, .daily-trigger, .daily-drawer",
        ),
    );
    const insideDropZone =
      event.clientY <= 408 &&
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

    sse.addEventListener("daily_updated", (event) => {
      const data = parseEventData(event);
      if (data?.daily) {
        applyDaily(data.daily);
      } else if (!applyDaily(data)) {
        void refreshDaily();
      }
    });

    sse.addEventListener("limit_rejected", (event) => {
      const data = parseEventData(event);
      if (!data) return;
      triggerFull(data);
      if (bridge) bridge.requestPeek(5500, "limit_rejected");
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

    drawerForm?.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitDrawerForm(drawerForm);
    });

    drawerForm?.addEventListener("focusin", (event) => {
      if (!bridge) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".drawer-input")
      ) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
    });

    drawerList?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const itemElement = target.closest(".drawer-item");
      if (!itemElement) return;
      const item = drawerModel.items.find(
        (candidate) => candidate.id === itemElement.dataset.drawerId,
      );
      if (!item) return;

      const pullButton = target.closest("[data-drawer-pull]");
      if (pullButton) {
        void pullDrawerItem(item, pullButton);
        return;
      }

      const removeButton = target.closest("[data-drawer-remove]");
      if (removeButton) {
        void removeDrawerItem(item, removeButton);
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

      const action = target.closest("[data-action]");
      if (action) {
        const noteElement = action.closest(".note");
        if (!noteElement) return;
        const note = model.notes.find(
          (candidate) => candidate.id === noteElement.dataset.noteId,
        );
        if (!note) return;
        if (action.dataset.action === "complete") {
          void completeNote(note, noteElement);
        } else if (action.dataset.action === "edit") {
          openEditor(slotRecords.get(note.slot), note);
        } else if (action.dataset.action === "park") {
          void parkNote(note, noteElement);
        } else if (action.dataset.action === "remove") {
          void removeNote(note, noteElement);
        }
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
      void submitComposer(form);
    });

    slotsRoot.addEventListener("focusin", (event) => {
      if (!bridge) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".composer-input")
      ) {
        setInteractive(true, true);
        bridge.focusWindow();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (composerSlot !== null) {
        event.preventDefault();
        closeComposer();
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

    document.addEventListener("pointermove", handlePointerMove, {
      passive: true,
    });
    document.addEventListener("pointerleave", handlePointerLeave);

    window.addEventListener("resize", () => {
      measureScene();
      updateReminderPosition();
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

    lanesToggleButton?.addEventListener("click", () => {
      setShowLanes(!showLanes);
      announce(showLanes ? "三车道角色标签已打开。" : "三车道角色标签已收起。");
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

  window.addEventListener("beforeunload", teardown);
  window.addEventListener("pagehide", teardown);

  void bootstrap();
})();
