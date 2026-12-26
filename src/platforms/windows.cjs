"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function cachePath() {
  const base = process.env.APPDATA;
  if (process.platform !== "win32" || !base || !/^[A-Za-z]:[\\/]/.test(base)) return null;
  return path.win32.join(base, "focus-line", "exchange-cache", "tasks-cache.json");
}

// The private implementation remains local. Never search PATH, a configured
// URL, a parent directory, or another installation for a replacement.
async function createFeed() {
  if (process.platform !== "win32") return null;
  const root = await fs.realpath(path.resolve(__dirname, "..", ".."));
  const dir = path.join(root, "local-adapters");
  const file = path.join(dir, "windows.mjs");
  try {
    const folder = await fs.lstat(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || await fs.realpath(dir) !== dir) {
      throw new Error("Invalid local adapter directory");
    }
    const entry = await fs.lstat(file);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || await fs.realpath(file) !== file) {
      throw new Error("Invalid local adapter path");
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const adapter = await import(pathToFileURL(file).href);
  if (typeof adapter.createFeed !== "function") throw new Error("Invalid local adapter");
  const feed = await adapter.createFeed();
  if (feed == null) return null;
  if (!["start", "stop", "getFeed", "refresh", "on", "off"].every((name) => typeof feed[name] === "function")) {
    throw new Error("Invalid local feed");
  }
  return feed;
}

module.exports = { cachePath, createFeed };
