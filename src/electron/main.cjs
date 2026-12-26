"use strict";

/**
 * Focus-Line Electron main process.
 *
 * The overlay is a transparent, click-through strip pinned to the top edge of
 * the selected display. A 40 ms cursor watcher opens it after a 95 ms dwell,
 * keeps it alive while the pointer is inside the drop zone, and retracts it
 * after a 420 ms grace period. Hovering the very top edge (away from screen
 * corners) is the only gesture required, so the clothesline never steals focus
 * until the user deliberately opens the handwritten composer.
 */

const path = require("node:path");
const fs = require("node:fs");
const zlib = require("node:zlib");
const { CHANNEL: GEORGE_CHANNEL, createGeorgeTaskReader } = require("./george-tasks.cjs");

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  shell,
} = require("electron");

const DEFAULT_PORT = 17373;
const WINDOW_HEIGHT = 556;
const CURSOR_POLL_MS = 40;
const EDGE_DWELL_MS = 95;
const DROP_ZONE_HEIGHT = 530;
const EDGE_INSET = 48;
const RETRACT_GRACE_MS = 420;
const HIDE_AFTER_RETRACT_MS = 520;

const PEEK_MS = {
  note_added: 4200,
  limit_rejected: 5500,
  note_completed: 2800,
};

let mainWindow = null;
let tray = null;
let api = null;
let store = null;
let targetPort = sanitizePort(process.env.FOCUS_LINE_PORT);
let cursorTimer = null;
let externalSyncTimer = null;
let hideWindowTimer = null;
let currentCount = 0;
let triggerSince = 0;
let triggerActive = false;
let graceDeadline = 0;
let displayBounds = { x: 0, y: 0, width: 1220, height: 900 };
let displayWorkArea = { x: 0, y: 0, width: 1220, height: 900 };
let preferredDisplayId = null;
let dragOffset = null;
let quitting = false;
let shutdownStarted = false;
let shutdownComplete = false;
let pendingSecondInstance = false;

/** @type {Array<[string, Function]>} */
let storeHandlers = [];
/** @type {Array<[import("electron").EventEmitter, string, Function]>} */
let screenHandlers = [];

const overlayState = {
  isOpen: false,
  isPinned: false,
  showHandle: false,
  showLanes: false,
  isComposing: false,
  isDrawerOpen: false,
  isInteractive: false,
  peekUntil: 0,
  reason: "boot",
  payload: null,
};

let lastStateSignature = "";
let currentSyncStatus = { enabled: false, state: "disabled", offline: false };
let syncStatusHandler = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sanitizePort(value) {
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  return DEFAULT_PORT;
}

function noteCountFromPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (Number.isInteger(payload.state?.count)) return payload.state.count;
  if (Number.isInteger(payload.count)) return payload.count;
  if (Array.isArray(payload.currentNotes)) return payload.currentNotes.length;
  if (Array.isArray(payload.state?.notes)) return payload.state.notes.length;
  return null;
}

function setCount(count) {
  if (!Number.isInteger(count) || count < 0) return;
  const next = Math.min(3, count);
  if (next !== currentCount) {
    currentCount = next;
    rebuildTrayMenu();
  }
}

function displayPreferencePath() {
  return path.join(app.getPath("userData"), "clothesline-display.json");
}

/**
 * The preference file used to hold a bare display id. Accept both the legacy
 * number/string form and the richer { displayId, showLanes } form so existing
 * display placement keeps working after this upgrade.
 */
function readPreferences() {
  try {
    const raw = JSON.parse(fs.readFileSync(displayPreferencePath(), "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return {
        displayId: raw.displayId ?? null,
        showLanes: typeof raw.showLanes === "boolean" ? raw.showLanes : true,
      };
    }
    return { displayId: raw ?? null, showLanes: true };
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("[Focus-Line] Could not read display preference:", error.message);
    }
    return { displayId: null, showLanes: true };
  }
}

function savePreferences() {
  try {
    fs.writeFileSync(
      displayPreferencePath(),
      JSON.stringify({
        displayId: preferredDisplayId,
        showLanes: Boolean(overlayState.showLanes),
      }),
    );
  } catch (error) {
    console.warn("[Focus-Line] Could not save display preference:", error.message);
  }
}

function computeWindowFrame(bounds, workArea = bounds) {
  const anchor = process.platform === "darwin" && workArea ? workArea : bounds;
  const width = Math.min(anchor.width, 1220);
  return {
    width,
    height: WINDOW_HEIGHT,
    x: Math.round(anchor.x + (anchor.width - width) / 2),
    y: anchor.y,
  };
}

function windowFrame() {
  const display = screen.getAllDisplays().find(d => d.id === preferredDisplayId)
    ?? screen.getPrimaryDisplay();
  displayBounds = display.bounds;
  displayWorkArea = display.workArea || display.bounds;
  return computeWindowFrame(displayBounds, displayWorkArea);
}

function isWindowUsable() {
  return Boolean(mainWindow && !mainWindow.isDestroyed());
}

function cancelHideWindow() {
  if (hideWindowTimer) {
    clearTimeout(hideWindowTimer);
    hideWindowTimer = null;
  }
}

function ensureWindowVisible() {
  cancelHideWindow();
  if (!isWindowUsable()) return;
  if (!mainWindow.isVisible()) {
    try {
      mainWindow.showInactive();
    } catch {
      // Ignore window-manager races while revealing.
    }
  }
  try {
    mainWindow.setAlwaysOnTop(true, "screen-saver");
  } catch {
    // Ignore transient window-manager failures.
  }
}

function scheduleHideWindowIfIdle() {
  cancelHideWindow();
  if (
    !overlayState.isOpen &&
    !overlayState.showHandle &&
    !overlayState.isPinned
  ) {
    hideWindowTimer = setTimeout(() => {
      hideWindowTimer = null;
      if (
        isWindowUsable() &&
        !overlayState.isOpen &&
        !overlayState.showHandle &&
        !overlayState.isPinned
      ) {
        mainWindow.hide();
      }
    }, HIDE_AFTER_RETRACT_MS);
  }
}

function sendToRenderer(channel, payload) {
  if (!isWindowUsable()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  try {
    contents.send(channel, payload);
  } catch {
    // The window may be in the middle of being destroyed.
  }
}

function sendState(force = false) {
  const snapshot = {
    isOpen: Boolean(overlayState.isOpen),
    isPinned: Boolean(overlayState.isPinned),
    showHandle: Boolean(overlayState.showHandle),
    showLanes: Boolean(overlayState.showLanes),
    isDrawerOpen: Boolean(overlayState.isDrawerOpen),
    reason: overlayState.reason,
    payload: overlayState.payload,
  };
  const signature = JSON.stringify(snapshot);
  if (!force && signature === lastStateSignature) return;
  lastStateSignature = signature;
  sendToRenderer("clothesline:state", snapshot);
}

function applyMouseInteractivity() {
  if (!isWindowUsable()) return;
  const shouldBeInteractive =
    overlayState.isOpen &&
    (Boolean(overlayState.isInteractive) ||
      Boolean(overlayState.isComposing) ||
      Boolean(overlayState.isDrawerOpen));
  mainWindow.setIgnoreMouseEvents(!shouldBeInteractive, { forward: true });
}

function showClothesline(reason = "manual", payload = null, durationMs = 0) {
  if (quitting) return;
  const now = Date.now();
  if (durationMs > 0) {
    overlayState.peekUntil = Math.max(overlayState.peekUntil, now + durationMs);
  }
  overlayState.isOpen = true;
  overlayState.reason = reason;
  overlayState.payload = payload ?? null;
  graceDeadline = 0;
  ensureWindowVisible();
  applyMouseInteractivity();
  sendState(true);
}

function retractClothesline(reason = "leave", { force = false } = {}) {
  if (!force && overlayState.isPinned) return;
  if (!overlayState.isOpen) {
    overlayState.peekUntil = 0;
    overlayState.payload = null;
    overlayState.reason = reason;
    sendState();
    return;
  }
  overlayState.isOpen = false;
  overlayState.isInteractive = false;
  overlayState.peekUntil = 0;
  overlayState.reason = reason;
  overlayState.payload = null;
  graceDeadline = 0;
  applyMouseInteractivity();
  sendState(true);
  scheduleHideWindowIfIdle();
}

function setPinned(nextPinned) {
  overlayState.isPinned = Boolean(nextPinned);
  if (overlayState.isPinned) {
    showClothesline("pinned", null, 0);
  } else if (overlayState.isOpen) {
    graceDeadline = 0;
    sendState(true);
  }
  rebuildTrayMenu();
}

function setShowHandle(nextShowHandle) {
  overlayState.showHandle = Boolean(nextShowHandle);
  if (overlayState.showHandle) {
    ensureWindowVisible();
  } else if (!overlayState.isOpen) {
    scheduleHideWindowIfIdle();
  }
  sendState(true);
  rebuildTrayMenu();
}

function handleTrayToggle() {
  if (!overlayState.isOpen) {
    showClothesline("tray_click", null, 6000);
    return;
  }
  if (overlayState.isPinned) {
    overlayState.isPinned = false;
    rebuildTrayMenu();
  }
  retractClothesline("tray_click", { force: true });
}

function handleSecondInstance() {
  if (!isWindowUsable()) {
    pendingSecondInstance = true;
    return;
  }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.showInactive();
  } catch {
    // Ignore transient window-manager failures.
  }
  showClothesline("second_instance", null, 6000);
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

async function setupBackend() {
  // Pass 1 modules are ESM; dynamic import keeps this CommonJS main process
  // loading them without touching a single Pass 1 file.
  const storeModule = await import("../core/store.mjs");
  const apiModule = await import("../server/api.mjs");

  store = new storeModule.FocusStore();
  api = apiModule.createApiServer({
    exchangeFeed: process.platform === "win32"
      ? await require("../platforms/windows.cjs").createFeed().catch(() => {
        console.warn("[Focus-Line] Optional device adapter unavailable. Using local cache.");
        return null;
      })
      : null,
    store,
    rendererDir: path.join(__dirname, "../renderer"),
    host: "127.0.0.1",
    port: targetPort,
    onReload: () => {
      if (isWindowUsable()) {
        mainWindow.webContents.reloadIgnoringCache();
      }
    },
    onRelaunch: () => {
      app.relaunch();
      app.quit();
    },
    onGetDiagnostics: () => collectOverlayDiagnostics(),
  });

  try {
    await api.start();
    targetPort = api.getPort();
    console.log(`[Focus-Line] API listening at http://127.0.0.1:${targetPort}`);
  } catch (error) {
    if (error && error.code === "EADDRINUSE") {
      console.warn(
        `[Focus-Line] Port ${targetPort} is already in use. ` +
          `The overlay will connect to the existing http://127.0.0.1:${targetPort} service.`,
      );
    } else {
      console.error(`[Focus-Line] Local API could not start: ${error?.message || error}`);
    }

    try {
      await api.stop();
    } catch {
      // The failed server may never have opened a socket.
    }
    api = null;
    // Keep the requested port so the renderer can talk to the existing service.
    targetPort = sanitizePort(process.env.FOCUS_LINE_PORT);
  }

  attachStoreListeners();
  attachSyncListeners();

  try {
    const initial = await store.listNotes();
    if (initial && Number.isInteger(initial.count)) setCount(initial.count);
  } catch (error) {
    console.error(`[Focus-Line] Could not read notes: ${error?.message || error}`);
  }

  if (api && api.syncManager) {
    try {
      currentSyncStatus = await api.syncManager.getStatus();
      rebuildTrayMenu();
    } catch {
      // Ignore sync status preload errors.
    }
  }

  // When another process owns the port, keep the tray count in step with it.
  if (!api) {
    void syncExternalCount();
    externalSyncTimer = setInterval(() => {
      void syncExternalCount();
    }, 5000);
    if (typeof externalSyncTimer.unref === "function") externalSyncTimer.unref();
  }
}

async function syncExternalCount() {
  try {
    const response = await fetch(`http://127.0.0.1:${targetPort}/api/notes`, {
      signal: AbortSignal.timeout(900),
    });
    if (!response.ok) return;
    const body = await response.json();
    if (Array.isArray(body?.notes)) setCount(body.notes.length);
  } catch {
    // The external service is allowed to be briefly unavailable.
  }
}

function attachStoreListeners() {
  if (!store) return;

  const onAdded = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    showClothesline("note_added", payload, PEEK_MS.note_added);
  };

  const onRejected = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    showClothesline(
      "limit_rejected",
      {
        attemptedTask: payload.attemptedTask,
        reminder: payload.reminder,
        source: payload.source,
        timestamp: payload.timestamp,
      },
      PEEK_MS.limit_rejected,
    );
  };

  const onCompleted = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    showClothesline(
      "note_completed",
      { note: payload.note, state: payload.state },
      PEEK_MS.note_completed,
    );
  };

  const onRemoved = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    overlayState.reason = "note_removed";
    overlayState.payload = { note: payload.note, state: payload.state };
    sendState(true);
  };

  const onUpdated = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    overlayState.reason = "note_updated";
    overlayState.payload = { note: payload.note, state: payload.state };
    sendState(true);
  };

  const onParked = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    overlayState.reason = "note_parked";
    overlayState.payload = {
      note: payload.note,
      drawerItem: payload.drawerItem,
      state: payload.state,
      drawer: payload.drawer,
    };
    sendState(true);
  };

  const onSyncApplied = (payload = {}) => {
    const count = noteCountFromPayload(payload);
    if (count !== null) setCount(count);
    overlayState.reason = "sync_applied";
    overlayState.payload = { state: payload.state };
    sendState(true);
  };

  storeHandlers = [
    ["note_added", onAdded],
    ["limit_rejected", onRejected],
    ["note_completed", onCompleted],
    ["note_removed", onRemoved],
    ["note_updated", onUpdated],
    ["note_parked", onParked],
    ["sync_applied", onSyncApplied],
  ];

  for (const [eventName, handler] of storeHandlers) {
    store.on(eventName, handler);
  }
}

function attachSyncListeners() {
  if (!api || !api.syncManager) return;
  syncStatusHandler = (status) => {
    if (status && typeof status === "object") {
      currentSyncStatus = status;
      rebuildTrayMenu();
    }
  };
  api.syncManager.on("status", syncStatusHandler);
}

function detachSyncListeners() {
  if (api && api.syncManager && syncStatusHandler) {
    api.syncManager.off("status", syncStatusHandler);
  }
  syncStatusHandler = null;
}

async function triggerManualSyncFromTray() {
  try {
    if (api && api.syncManager) {
      await api.syncManager.syncNow({ reason: "tray_manual" });
      return;
    }
    await fetch(`http://127.0.0.1:${targetPort}/api/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "tray_manual" }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    console.warn(`[Focus-Line] Manual sync failed: ${error?.message || error}`);
  }
}

function detachStoreListeners() {
  if (store) {
    for (const [eventName, handler] of storeHandlers) {
      store.off(eventName, handler);
    }
  }
  storeHandlers = [];
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

let closeSplit = null;
function registerIpc() {
  closeSplit = require("./split-ipc.cjs").installSplit({
    ipcMain, dialog, engine: require("./agent-split.cjs"),
    host: () => ({ mainWindow, targetPort, ownsApi: Boolean(api) }),
  });
  ipcMain.handle(GEORGE_CHANNEL, createGeorgeTaskReader(() => ({
    mainWindow, targetPort, ownsApi: Boolean(api),
  })));

  ipcMain.on("overlay:rope-drag", (event, phase) => {
    if (!isWindowUsable() || event.sender !== mainWindow.webContents) return;
    const point = screen.getCursorScreenPoint();
    if (phase === "start" && overlayState.isOpen) {
      const frame = mainWindow.getBounds();
      dragOffset = { x: point.x - frame.x, y: point.y - frame.y };
      graceDeadline = 0;
    } else if (dragOffset && (phase === "drop" || phase === "cancel")) {
      dragOffset = null;
      if (phase === "drop") {
        preferredDisplayId = screen.getDisplayNearestPoint(point).id;
        savePreferences();
      }
      mainWindow.setBounds(windowFrame(), false);
      showClothesline("rope_drag", null, 1500);
    }
  });
  ipcMain.on("overlay:set-interactive", (_event, interactive) => {
    if (!isWindowUsable()) return;
    overlayState.isInteractive = Boolean(interactive);
    applyMouseInteractivity();
  });

  ipcMain.on("overlay:focus-window", () => {
    if (!isWindowUsable()) return;
    // Called only after the user deliberately clicks into the quick-add input.
    mainWindow.focus();
  });

  ipcMain.on("overlay:set-drawer-open", (_event, open) => {
    if (!isWindowUsable()) return;
    const next = Boolean(open);
    const wasOpen = overlayState.isDrawerOpen;
    overlayState.isDrawerOpen = next;
    if (overlayState.isOpen) {
      if (next) {
        overlayState.peekUntil = 0;
        graceDeadline = 0;
      } else if (wasOpen) {
        graceDeadline = Date.now() + RETRACT_GRACE_MS;
      }
    }
    applyMouseInteractivity();
    sendState(true);
    if (!next) scheduleHideWindowIfIdle();
  });

  ipcMain.on("overlay:set-composing", (_event, composing) => {
    overlayState.isComposing = Boolean(composing);
    if (overlayState.isComposing && overlayState.isOpen) {
      overlayState.reason = "composing";
      overlayState.peekUntil = 0;
      graceDeadline = 0;
    }
    sendState(true);
    applyMouseInteractivity();
  });

  ipcMain.on("overlay:request-retract", () => {
    retractClothesline("renderer_request");
  });

  const handlePeek = (_event, options = {}) => {
    const rawDuration = Number(options?.durationMs);
    const durationMs =
      Number.isFinite(rawDuration) && rawDuration > 0
        ? Math.min(Math.max(Math.floor(rawDuration), 500), 30000)
        : 4000;
    const reason =
      typeof options?.reason === "string" && options.reason.trim()
        ? options.reason.trim()
        : "renderer_peek";
    showClothesline(reason, options?.payload ?? null, durationMs);
  };

  ipcMain.on("overlay:peek", handlePeek);
  ipcMain.on("overlay:request-peek", handlePeek);

  ipcMain.handle("overlay:get-config", () => ({
    port: targetPort,
    isPinned: overlayState.isPinned,
    showHandle: overlayState.showHandle,
    showLanes: overlayState.showLanes,
    isOpen: overlayState.isOpen,
  }));

  ipcMain.handle("overlay:get-state", () => ({
    isOpen: overlayState.isOpen,
    isPinned: overlayState.isPinned,
    showHandle: overlayState.showHandle,
    showLanes: overlayState.showLanes,
    isDrawerOpen: overlayState.isDrawerOpen,
    reason: overlayState.reason,
    payload: overlayState.payload,
  }));
}

function registerScreenListeners() {
  const onDisplayChange = () => {
    dragOffset = null;
    const frame = windowFrame();
    if (!isWindowUsable()) return;
    try {
      mainWindow.setBounds(frame, false);
    } catch {
      // A display can disappear between reading the bounds and setting them.
    }
    sendToRenderer("clothesline:geometry", {
      width: frame.width,
      height: frame.height,
      x: frame.x,
      y: frame.y,
    });
  };

  screen.on("display-metrics-changed", onDisplayChange);
  screen.on("display-added", onDisplayChange);
  screen.on("display-removed", onDisplayChange);
  screenHandlers = [
    [screen, "display-metrics-changed", onDisplayChange],
    [screen, "display-added", onDisplayChange],
    [screen, "display-removed", onDisplayChange],
  ];
}

async function loadOverlayPage() {
  if (!isWindowUsable()) return;

  const liveUrl = `http://127.0.0.1:${targetPort}/?mode=overlay`;
  try {
    await mainWindow.loadURL(liveUrl);
    return;
  } catch (error) {
    console.warn(
      `[Focus-Line] Could not load ${liveUrl} (${error?.message || error}). ` +
        "Falling back to the local renderer file.",
    );
  }

  try {
    await mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"), {
      query: { mode: "overlay", apiPort: String(targetPort) },
    });
  } catch (error) {
    console.error(`[Focus-Line] Renderer failed to load: ${error?.message || error}`);
  }
}

async function createOverlayWindow() {
  if (quitting) return;
  const frame = windowFrame();

  mainWindow = new BrowserWindow({
    ...frame,
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    title: "",
    autoHideMenuBar: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: "#00000000",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.on("page-title-updated", (event) => {
    event.preventDefault();
  });
  mainWindow.setTitle("");
  const enableAllWorkspaces = () => {
    try {
      mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      // Only supported on some platforms.
    }
  };
  // On macOS, changing the process type before the first show can leave
  // the overlay off screen even when Electron reports it as visible.
  if (process.platform === "darwin") mainWindow.once("show", enableAllWorkspaces);
  else enableAllWorkspaces();
  mainWindow.setSkipTaskbar(true);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setIgnoreMouseEvents(true, { forward: true });

  let shown = false;
  const revealOnce = () => {
    if (shown || !isWindowUsable() || quitting) return;
    shown = true;
    if (!overlayState.isOpen && !overlayState.showHandle) return;
    try {
      mainWindow.showInactive();
    } catch {
      // Ignore window-manager races during shutdown.
    }
  };

  mainWindow.once("ready-to-show", revealOnce);

  mainWindow.webContents.on("did-finish-load", () => {
    sendState(true);
    sendToRenderer("clothesline:geometry", {
      width: frame.width,
      height: frame.height,
      x: frame.x,
      y: frame.y,
    });
    if (pendingSecondInstance) {
      pendingSecondInstance = false;
      showClothesline("second_instance", null, 6000);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    if (!quitting) app.quit();
  });

  await loadOverlayPage();
  revealOnce();
}

// ---------------------------------------------------------------------------
// Cursor watcher
// ---------------------------------------------------------------------------

function startCursorWatcher() {
  if (cursorTimer) return;
  cursorTimer = setInterval(pollCursor, CURSOR_POLL_MS);
}

function pollCursor() {
  if (!isWindowUsable() || quitting) return;

  const bounds = displayBounds;
  const workArea = displayWorkArea || bounds;

  const winBounds = computeWindowFrame(bounds, workArea);

  let point;
  try {
    point = screen.getCursorScreenPoint();
  } catch {
    return;
  }

  const now = Date.now();

  if (dragOffset) {
    const x = point.x - dragOffset.x;
    const y = point.y - dragOffset.y;
    const frame = mainWindow.getBounds();
    if (frame.x !== x || frame.y !== y) mainWindow.setPosition(x, y, false);
    return;
  }

  const inHorizontalTrigger =
    point.x >= winBounds.x + EDGE_INSET &&
    point.x <= winBounds.x + winBounds.width - EDGE_INSET;
  const inVerticalTrigger =
    (point.y >= bounds.y && point.y <= bounds.y + 4) ||
    (process.platform === "darwin" &&
      point.y >= workArea.y &&
      point.y <= workArea.y + 5);
  const inTrigger = inHorizontalTrigger && inVerticalTrigger;

  if (inTrigger) {
    if (!triggerActive) {
      triggerActive = true;
      triggerSince = now;
    }
    if (now - triggerSince >= EDGE_DWELL_MS && !overlayState.isOpen) {
      showClothesline("edge_hover", null, 0);
    }
  } else {
    triggerActive = false;
    triggerSince = 0;
  }

  const insideDropZone =
    point.y >= bounds.y &&
    point.y <= winBounds.y + DROP_ZONE_HEIGHT &&
    point.x >= winBounds.x &&
    point.x <= winBounds.x + winBounds.width;

  const heldOpen =
    overlayState.isPinned || now < overlayState.peekUntil;

  if (!overlayState.isOpen) {
    graceDeadline = 0;
    return;
  }

  if (insideDropZone || heldOpen) {
    graceDeadline = 0;
    return;
  }

  if (!graceDeadline) {
    graceDeadline = now + RETRACT_GRACE_MS;
    return;
  }

  if (now >= graceDeadline) {
    retractClothesline("left_drop_zone");
  }
}

// ---------------------------------------------------------------------------
// Programmatic tray icon (pure JS PNG, no binary assets)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function buildTrayPng() {
  const SIZE = 32;
  const SCALE = 4;
  const DIM = SIZE * SCALE;
  const pixels = new Uint8ClampedArray(DIM * DIM * 4);

  function blend(x, y, red, green, blue, alpha) {
    if (x < 0 || y < 0 || x >= DIM || y >= DIM || alpha <= 0) return;
    const index = (y * DIM + x) * 4;
    const sourceAlpha = Math.min(1, alpha);
    const destinationAlpha = pixels[index + 3] / 255;
    const outAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
    if (outAlpha <= 0) return;
    pixels[index] = Math.round(
      (red * sourceAlpha + pixels[index] * destinationAlpha * (1 - sourceAlpha)) /
        outAlpha,
    );
    pixels[index + 1] = Math.round(
      (green * sourceAlpha +
        pixels[index + 1] * destinationAlpha * (1 - sourceAlpha)) /
        outAlpha,
    );
    pixels[index + 2] = Math.round(
      (blue * sourceAlpha +
        pixels[index + 2] * destinationAlpha * (1 - sourceAlpha)) /
        outAlpha,
    );
    pixels[index + 3] = Math.round(outAlpha * 255);
  }

  function fillCircle(cx, cy, radius, color, opacity = 1) {
    const left = Math.floor((cx - radius) * SCALE);
    const right = Math.ceil((cx + radius) * SCALE);
    const top = Math.floor((cy - radius) * SCALE);
    const bottom = Math.ceil((cy + radius) * SCALE);
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const px = (x + 0.5) / SCALE;
        const py = (y + 0.5) / SCALE;
        if ((px - cx) ** 2 + (py - cy) ** 2 <= radius ** 2) {
          blend(x, y, color[0], color[1], color[2], opacity);
        }
      }
    }
  }

  function insideRoundedRect(x, y, left, top, right, bottom, radius) {
    if (x < left || x > right || y < top || y > bottom) return false;
    const clampedX = Math.max(left + radius, Math.min(right - radius, x));
    const clampedY = Math.max(top + radius, Math.min(bottom - radius, y));
    return (x - clampedX) ** 2 + (y - clampedY) ** 2 <= radius ** 2;
  }

  // Warm linen rounded square with a quiet stitched border.
  const outer = [243, 233, 216];
  const border = [205, 185, 157];
  const inner = [250, 244, 233];
  for (let y = 0; y < DIM; y += 1) {
    for (let x = 0; x < DIM; x += 1) {
      const px = (x + 0.5) / SCALE;
      const py = (y + 0.5) / SCALE;
      if (insideRoundedRect(px, py, 1.5, 1.5, 30.5, 30.5, 8.2)) {
        if (!insideRoundedRect(px, py, 2.7, 2.7, 29.3, 29.3, 7.1)) {
          blend(x, y, border[0], border[1], border[2], 0.9);
        } else {
          blend(x, y, outer[0], outer[1], outer[2], 0.98);
        }
      }
    }
  }

  // Soft top light on the linen.
  for (let y = 0; y < 11 * SCALE; y += 1) {
    for (let x = 5 * SCALE; x < 27 * SCALE; x += 1) {
      const px = (x + 0.5) / SCALE;
      const py = (y + 0.5) / SCALE;
      if (insideRoundedRect(px, py, 2.7, 2.7, 29.3, 29.3, 7.1)) {
        const opacity = Math.max(0, 1 - py / 11) * 0.18;
        blend(x, y, 255, 252, 245, opacity);
      }
    }
  }

  // Curved twine: a tiny echo of the desktop clothesline.
  const points = [];
  for (let step = 0; step <= 120; step += 1) {
    const t = step / 120;
    const oneMinus = 1 - t;
    points.push({
      x: oneMinus * oneMinus * 5.4 + 2 * oneMinus * t * 16 + t * t * 26.6,
      y: oneMinus * oneMinus * 12.8 + 2 * oneMinus * t * 19.4 + t * t * 12.8,
    });
  }
  for (const point of points) {
    fillCircle(point.x, point.y + 0.8, 1.02, [102, 76, 47], 0.2);
    fillCircle(point.x, point.y, 0.8, [155, 125, 93], 0.95);
    fillCircle(point.x - 0.22, point.y - 0.22, 0.24, [215, 194, 164], 0.75);
  }

  // Three small paper dots: cream, sage, apricot.
  fillCircle(9.8, 21.9, 2.45, [113, 84, 54], 0.18);
  fillCircle(16, 23.1, 2.45, [113, 84, 54], 0.18);
  fillCircle(22.2, 21.9, 2.45, [113, 84, 54], 0.18);
  fillCircle(9.8, 21.3, 2.2, [247, 239, 224], 1);
  fillCircle(16, 22.5, 2.2, [157, 176, 139], 1);
  fillCircle(22.2, 21.3, 2.2, [220, 165, 131], 1);
  fillCircle(9.2, 20.7, 0.65, inner, 0.7);
  fillCircle(15.4, 21.9, 0.65, [224, 233, 210], 0.55);
  fillCircle(21.6, 20.7, 0.65, [255, 238, 222], 0.55);

  // Downsample 4x for calm, anti-aliased tray edges.
  const image = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      let alphaSum = 0;
      let redSum = 0;
      let greenSum = 0;
      let blueSum = 0;
      for (let sy = 0; sy < SCALE; sy += 1) {
        for (let sx = 0; sx < SCALE; sx += 1) {
          const index = ((y * SCALE + sy) * DIM + (x * SCALE + sx)) * 4;
          const alpha = pixels[index + 3] / 255;
          alphaSum += alpha;
          redSum += pixels[index] * alpha;
          greenSum += pixels[index + 1] * alpha;
          blueSum += pixels[index + 2] * alpha;
        }
      }
      const out = (y * SIZE + x) * 4;
      const alpha = alphaSum / (SCALE * SCALE);
      image[out + 3] = Math.round(alpha * 255);
      if (alphaSum > 0) {
        image[out] = Math.round(redSum / alphaSum);
        image[out + 1] = Math.round(greenSum / alphaSum);
        image[out + 2] = Math.round(blueSum / alphaSum);
      }
    }
  }

  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    raw[y * (SIZE * 4 + 1)] = 0; // PNG filter: none
    image.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createTrayIcon() {
  try {
    const png = buildTrayPng();
    const scaleFactor = process.platform === "darwin" ? 2 : 1;
    const image = nativeImage.createFromBuffer(png, { scaleFactor });
    if (!image.isEmpty()) return image;
  } catch (error) {
    console.warn(`[Focus-Line] Could not draw tray icon: ${error?.message || error}`);
  }
  return nativeImage.createEmpty();
}

function rebuildTrayMenu() {
  if (!tray) return;

  const count = Math.min(3, Math.max(0, currentCount));
  const syncStateLabel = !currentSyncStatus?.enabled
    ? "未启用"
    : currentSyncStatus.state === "syncing"
      ? "正在同步…"
      : currentSyncStatus.offline || currentSyncStatus.state === "offline"
        ? "离线暂存中（联网自动同步）"
        : currentSyncStatus.state === "error"
          ? "同步异常"
          : "已同步";
  const template = [
    {
      label: `当前专注便签：${count}/3`,
      enabled: false,
    },
    {
      label: `跨设备私有同步：${syncStateLabel}`,
      enabled: false,
    },
    ...(currentSyncStatus?.enabled
      ? [
          {
            label: "立即同步跨设备数据",
            click: () => {
              void triggerManualSyncFromTray();
            },
          },
        ]
      : []),
    { type: "separator" },
    {
      label: "拉下晾衣绳看看",
      click: () => showClothesline("tray_peek", null, 6000),
    },
    {
      label: "固定展开在顶部",
      type: "checkbox",
      checked: overlayState.isPinned,
      click: (menuItem) => setPinned(menuItem.checked),
    },
    {
      label: "显示顶部细微提示线",
      type: "checkbox",
      checked: overlayState.showHandle,
      click: (menuItem) => setShowHandle(menuItem.checked),
    },
    { type: "separator" },
    {
      label: "在浏览器打开预览页",
      click: () => {
        void shell.openExternal(`http://127.0.0.1:${targetPort}/preview`);
      },
    },
    {
      label: "复制本地 API 地址",
      click: () => {
        clipboard.writeText(`http://127.0.0.1:${targetPort}`);
      },
    },
    {
      label: "复制诊断快照（用于提 Bug 单）",
      click: () => {
        void copyDiagnosticSnapshotToClipboard();
      },
    },
    { type: "separator" },
    {
      label: "退出 Focus-Line",
      click: () => app.quit(),
    },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  tray.setToolTip("Focus-Line · 晾衣绳专注便签");
  tray.on("click", handleTrayToggle);
  rebuildTrayMenu();
}

async function collectOverlayDiagnostics() {
  let renderer = null;
  if (isWindowUsable()) {
    try {
      renderer = await Promise.race([
        mainWindow.webContents.executeJavaScript(
          "window.__focusLineGetUiSnapshot ? window.__focusLineGetUiSnapshot() : null",
        ),
        new Promise((resolve) => setTimeout(() => resolve(null), 400)),
      ]);
    } catch {
      renderer = null;
    }
  }

  let windowBounds = null;
  if (isWindowUsable()) {
    try {
      windowBounds = mainWindow.getBounds();
    } catch {
      windowBounds = null;
    }
  }

  return {
    overlay: {
      isOpen: overlayState.isOpen,
      isPinned: overlayState.isPinned,
      showHandle: overlayState.showHandle,
      isDrawerOpen: overlayState.isDrawerOpen,
      isComposing: overlayState.isComposing,
      isInteractive: overlayState.isInteractive,
      reason: overlayState.reason,
      windowBounds,
      displayBounds,
    },
    renderer,
  };
}

async function copyDiagnosticSnapshotToClipboard() {
  try {
    let markdown = null;
    try {
      const response = await fetch(
        `http://127.0.0.1:${targetPort}/api/snapshot`,
        { signal: AbortSignal.timeout(1500) },
      );
      if (response.ok) {
        const body = await response.json();
        if (body && typeof body.markdown === "string") {
          markdown = body.markdown;
        }
      }
    } catch {
      // Fall back to direct store export when the HTTP socket is busy.
    }

    if (!markdown && store) {
      const uiState = await collectOverlayDiagnostics();
      const exported = await store.exportSnapshot({
        app: { port: targetPort },
        uiState,
      });
      if (exported && exported.ok) {
        markdown = exported.markdown;
      }
    }

    if (markdown) {
      clipboard.writeText(markdown);
      showClothesline("snapshot_copied", null, 2800);
    }
  } catch (error) {
    console.warn(
      `[Focus-Line] Could not copy diagnostic snapshot: ${error?.message || error}`,
    );
  }
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function cleanupScreenListeners() {
  for (const [emitter, eventName, handler] of screenHandlers) {
    try {
      emitter.removeListener(eventName, handler);
    } catch {
      // Already disposed.
    }
  }
  screenHandlers = [];
}

async function shutdown() {
  closeSplit?.();
  if (process.platform === "darwin") require("../platforms/macos.cjs").stop();
  quitting = true;
  cancelHideWindow();
  if (cursorTimer) {
    clearInterval(cursorTimer);
    cursorTimer = null;
  }
  if (externalSyncTimer) {
    clearInterval(externalSyncTimer);
    externalSyncTimer = null;
  }

  cleanupScreenListeners();
  detachSyncListeners();
  detachStoreListeners();

  if (tray) {
    try {
      tray.destroy();
    } catch {
      // Already gone.
    }
    tray = null;
  }

  if (isWindowUsable()) {
    try {
      mainWindow.destroy();
    } catch {
      // Already gone.
    }
    mainWindow = null;
  }

  if (api) {
    try {
      await api.stop();
    } catch {
      // Best effort during shutdown.
    }
    api = null;
  }

  try {
    ipcMain.removeHandler(GEORGE_CHANNEL);
    ipcMain.removeHandler("overlay:get-config");
    ipcMain.removeHandler("overlay:get-state");
  } catch {
    // Ignore double removal.
  }
}

function registerAppLifecycle() {
  app.on("second-instance", handleSecondInstance);

  app.on("before-quit", (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    cancelHideWindow();
    if (shutdownStarted) return;
    shutdownStarted = true;
    void shutdown().finally(() => {
      shutdownComplete = true;
      app.quit();
    });
  });

  app.on("window-all-closed", () => {
    if (!quitting) app.quit();
  });

  app.on("activate", () => {
    if (!isWindowUsable() && !quitting) {
      void createOverlayWindow();
    }
  });
}

async function bootstrap() {
  const preferences = readPreferences();
  preferredDisplayId = preferences.displayId;
  overlayState.showLanes = false;
  app.setAppUserModelId("com.focusline.clothesline");
  registerIpc();
  registerAppLifecycle();
  registerScreenListeners();

  try {
    await setupBackend();
  } catch (error) {
    console.error(`[Focus-Line] Backend failed: ${error?.stack || error}`);
    dialog.showErrorBox(
      "Focus-Line 无法启动",
      `本地专注服务启动失败：\n${error?.message || error}\n\n请确认依赖已安装后重试。`,
    );
    app.quit();
    return;
  }

  if (quitting || shutdownStarted) return;

  await createOverlayWindow();
  if (quitting || shutdownStarted) return;
  createTray();
  startCursorWatcher();
  if (api && process.platform === "darwin") require("../platforms/macos.cjs").start();

  try {
    powerMonitor.on("resume", () => {
      if (!quitting && api && api.syncManager && currentSyncStatus?.enabled) {
        void api.syncManager.syncNow({ reason: "system_resume" });
      }
    });
  } catch {
    // Ignore powerMonitor registration failures on headless environments.
  }

  if (pendingSecondInstance) {
    pendingSecondInstance = false;
    showClothesline("second_instance", null, 6000);
  }

  // A direct double-click from the user's own desktop is our only chance to
  // prove Focus-Line is alive on the real Winsta0\Default desktop.
  if (overlayState.reason === "boot") {
    showClothesline("boot_peek", null, 2600);
  }
}

if (!app.requestSingleInstanceLock()) {
  // A second launch asks the existing instance to peek instead of creating a
  // duplicate transparent window (and a duplicate API server).
  app.quit();
} else {
  app.whenReady().then(bootstrap).catch((error) => {
    console.error(`[Focus-Line] Fatal startup error: ${error?.stack || error}`);
    app.quit();
  });
}
