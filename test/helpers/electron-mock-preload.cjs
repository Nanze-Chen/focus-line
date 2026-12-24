"use strict";

const { contextBridge } = require("electron");

const calls = {
  setInteractive: [],
  focusWindow: 0,
  setDrawerOpen: [],
};

contextBridge.exposeInMainWorld("focusLineBridge", {
  isElectron: true,
  ropeDrag() {},
  setInteractive(interactive) {
    calls.setInteractive.push(Boolean(interactive));
  },
  focusWindow() {
    calls.focusWindow += 1;
  },
  setComposing() {},
  setDrawerOpen(open) {
    calls.setDrawerOpen.push(Boolean(open));
  },
  requestPeek() {},
  requestRetract() {},
  getConfig() {
    return Promise.resolve({
      port: Number(new URLSearchParams(window.location.search).get("apiPort")) || 17373,
      isPinned: false,
      showHandle: true,
      showLanes: true,
      isOpen: true,
    });
  },
  onStateChange() {
    return () => {};
  },
  __getCalls() {
    return JSON.parse(JSON.stringify(calls));
  },
});
