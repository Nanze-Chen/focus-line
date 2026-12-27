"use strict";

/**
 * Narrow, context-isolated bridge between the washi-paper renderer and the
 * Electron overlay. No Node primitives or unrestricted ipcRenderer access are
 * exposed to page scripts.
 */

const { contextBridge, ipcRenderer } = require("electron");

const STATE_CHANNEL = "clothesline:state";

contextBridge.exposeInMainWorld("focusLineBridge", {
  isElectron: true,

  ropeDrag(phase) {
    ipcRenderer.send("overlay:rope-drag", phase);
  },

  setInteractive(interactive) {
    ipcRenderer.send("overlay:set-interactive", Boolean(interactive));
  },

  focusWindow() {
    ipcRenderer.send("overlay:focus-window");
  },

  setComposing(composing) {
    ipcRenderer.send("overlay:set-composing", Boolean(composing));
  },

  setDrawerOpen(open) {
    ipcRenderer.send("overlay:set-drawer-open", Boolean(open));
  },

  requestPeek(durationMs, reason) {
    ipcRenderer.send("overlay:peek", {
      durationMs: Number(durationMs) || 4000,
      reason: typeof reason === "string" ? reason : "renderer_peek",
    });
  },

  requestRetract() {
    ipcRenderer.send("overlay:request-retract");
  },

  splitAvailable() {
    return ipcRenderer.invoke("overlay:split-available");
  },
  suggestSteps(goal) {
    return ipcRenderer.invoke("overlay:split-preview", goal);
  },
  cancelSplit() {
    ipcRenderer.send("overlay:split-cancel");
  },
  readGeorgeTasks() {
    return ipcRenderer.invoke("overlay:read-george-tasks");
  },

  getConfig() {
    return ipcRenderer.invoke("overlay:get-config");
  },

  onStateChange(callback) {
    if (typeof callback !== "function") {
      return () => {};
    }

    const listener = (_event, state) => {
      callback(state);
    };

    ipcRenderer.on(STATE_CHANNEL, listener);

    return () => {
      ipcRenderer.removeListener(STATE_CHANNEL, listener);
    };
  },
});
