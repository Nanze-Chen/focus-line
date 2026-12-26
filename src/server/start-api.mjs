#!/usr/bin/env node
/**
 * Standalone Focus-Line API entrypoint.
 *
 * Environment:
 *   FOCUS_LINE_PORT     default 17373
 *   FOCUS_LINE_HOST     default 127.0.0.1
 *   FOCUS_LINE_DATA_DIR default <project>/data
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { FocusStore } from "../core/store.mjs";
import { createApiServer, DEFAULT_PORT } from "./api.mjs";

const rendererDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "renderer",
);

function resolvePort(raw) {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return DEFAULT_PORT;
  }
  return parsed;
}

const host = process.env.FOCUS_LINE_HOST || "127.0.0.1";
const port = resolvePort(process.env.FOCUS_LINE_PORT);

const store = new FocusStore();
// A standalone API or CLI process must not start the desktop task feed.
// Only the running overlay may supply its optional exchangeFeed manager.
const api = createApiServer({ store, rendererDir, host, port });

try {
  await api.start();
  const actualPort = api.getPort();
  console.log(`Focus-Line API listening at http://${host}:${actualPort}`);
  console.log(`  health : http://${host}:${actualPort}/api/health`);
  console.log(`  schema : http://${host}:${actualPort}/api/schema`);
  console.log(`  events : http://${host}:${actualPort}/api/events`);
  console.log(`  data   : ${store.dataDir}`);
} catch (error) {
  console.error(`Focus-Line API failed to start: ${error.message}`);
  process.exitCode = 1;
}

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nFocus-Line API shutting down (${signal})...`);
  try {
    await api.stop();
  } catch (error) {
    console.error(`Shutdown error: ${error.message}`);
  } finally {
    process.exit(0);
  }
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
