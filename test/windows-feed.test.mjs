import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { FocusStore } from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

const sample = { ok: true, tasks: [{ title: "Synthetic step" }] };

async function sandbox(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "focus-platform-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

// Load just the adapter entrypoint with a synthetic platform, cache root and
// project root. No import can access a developer's actual local adapter.
async function adapter(t, platform = "win32") {
  const root = await sandbox(t);
  const code = await fs.readFile(new URL("../src/platforms/windows.cjs", import.meta.url), "utf8");
  const load = vm.compileFunction(code, ["module", "require", "process", "__dirname"], {
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  const mod = {};
  load(mod, createRequire(import.meta.url), {
    platform, env: { APPDATA: "C:\\Synthetic" },
  }, path.join(root, "src", "platforms"));
  return { ...mod.exports, root, folder: path.join(root, "local-adapters") };
}

test("Windows loader uses only the fixed optional local factory and cache path", async (t) => {
  const mac = await adapter(t, "darwin");
  assert.equal(await mac.createFeed(), null);
  assert.equal(mac.cachePath(), null);
  const win = await adapter(t);
  assert.equal(await win.createFeed(), null);
  assert.equal(win.cachePath(), "C:\\Synthetic\\focus-line\\exchange-cache\\tasks-cache.json");
  await fs.mkdir(win.folder);
  assert.equal(await win.createFeed(), null);
  await fs.writeFile(path.join(win.folder, "windows.mjs"), `
    export function createFeed() {
      return { fake: true, start(){}, stop(){}, getFeed(){}, refresh(){}, on(){}, off(){} };
    }
  `);
  assert.equal((await win.createFeed()).fake, true);
});

test("Windows loader rejects a redirected folder or linked adapter", async (t) => {
  const { root, folder, createFeed } = await adapter(t);
  const other = path.join(root, "other");
  await fs.mkdir(other);
  await fs.symlink(other, folder, "junction");
  await assert.rejects(createFeed(), /Invalid local adapter directory/);
  await fs.unlink(folder);
  await fs.mkdir(folder);
  const linked = path.join(root, "other.mjs");
  await fs.writeFile(linked, 'throw new Error("must not import");');
  await fs.link(linked, path.join(folder, "windows.mjs"));
  await assert.rejects(createFeed(), /Invalid local adapter path/);
});

async function setup(t, { disabled = false, nonLocal = false, fail = false } = {}) {
  const dataDir = await sandbox(t);
  const store = new FocusStore({ dataDir });
  const calls = [];
  const feed = Object.assign(new EventEmitter(), {
    start() {
      calls.push(["start", api.server.listening]);
      if (fail) throw new Error("Synthetic diagnostic");
    },
    stop() { calls.push(["stop", this.listenerCount("updated")]); },
    getFeed({ forceRefresh }) { calls.push(["get", forceRefresh]); return sample; },
    refresh({ reason }) { calls.push(["refresh", reason]); return sample; },
  });
  const api = createApiServer({ store, port: 0, exchangeFeed: disabled ? null : feed });
  t.after(() => api.stop());
  if (nonLocal) {
    // Simulate a public listener without opening a non-loopback socket.
    const address = api.server.address.bind(api.server);
    api.server.address = () => ({ ...address(), address: "0.0.0.0" });
  }
  await api.start();
  const origin = "http://127.0.0.1:" + api.getPort();
  return { api, feed, calls, origin, url: origin + "/api/exchange" };
}

test("desktop manager starts after listen, serves reads and refresh, tears down once", async (t) => {
  const { api, feed, calls, origin, url } = await setup(t);
  await api.start();
  assert.deepEqual(calls, [["start", true]]);
  assert.equal(feed.listenerCount("updated"), 1);
  const response = await fetch(url, { headers: { origin } });
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), sample);
  assert.deepEqual(await (await fetch(url + "?refresh=1")).json(), sample);
  assert.deepEqual(await (await fetch(url + "/refresh", { method: "POST" })).json(), sample);
  assert.equal((await fetch(url + "/refresh")).status, 405);
  await api.stop();
  await api.stop();
  assert.deepEqual(calls.slice(1), [["get", false], ["get", true], ["refresh", "manual"], ["stop", 0]]);
});

test("disabled or non-loopback servers do not start the manager", async (t) => {
  for (const options of [{ disabled: true }, { nonLocal: true }]) {
    const { api, calls, url } = await setup(t, options);
    assert.equal((await fetch(url)).status, 404);
    await api.stop();
    assert.deepEqual(calls, []);
  }
});

test("failed feed startup or refresh keeps the local API usable and hides diagnostics", async (t) => {
  const failed = await setup(t, { fail: true });
  assert.equal((await fetch(failed.url)).status, 404);
  assert.equal((await fetch(failed.origin + "/api/health")).status, 200);
  assert.deepEqual(failed.calls, [["start", true], ["stop", 0]]);
  const { feed, url } = await setup(t);
  feed.refresh = () => { throw new Error("Synthetic diagnostic"); };
  const response = await fetch(url + "/refresh", { method: "POST" });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /Synthetic diagnostic/);
});

test("untrusted browser requests cannot read or refresh, including preflights and wrong hosts", async (t) => {
  const { calls, url, origin } = await setup(t);
  for (const headers of [
    { origin: "null" }, { origin: "https://other.invalid" },
    { origin: origin.replace("127.0.0.1", "localhost") },
    { referer: "https://other.invalid/" },
  ]) {
    for (const method of ["GET", "POST", "OPTIONS"]) {
      const r = await fetch(url + (method === "POST" ? "/refresh" : ""), { headers, method });
      assert.equal(r.status, 403);
      assert.equal(r.headers.has("access-control-allow-origin"), false);
    }
  }
  for (const headers of [{ Host: "other.invalid" }, { "sec-fetch-site": "cross-site" }]) {
    const status = await new Promise((resolve, reject) => {
      http.get(url, { headers }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
    });
    assert.equal(status, 403);
  }
  assert.deepEqual(calls, [["start", true]]);
});

test("only a local same-origin SSE stream receives the exchange payload", async (t) => {
  const { api, origin, feed } = await setup(t);
  async function events(source) {
    const response = await fetch(origin + "/api/events", {
      headers: { origin: source }, signal: AbortSignal.timeout(4000),
    });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel());
    async function until(event) {
      let text = "";
      while (!text.includes("event: " + event + "\n") || !text.endsWith("\n\n")) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        text += value;
      }
      return text;
    }
    await until("init");
    return { until, cors: response.headers.get("access-control-allow-origin") };
  }
  const local = await events(origin);
  const open = await events("https://other.invalid");
  assert.equal(local.cors, null);
  assert.equal(open.cors, "*");
  feed.emit("updated", sample);
  api.broadcast("ui_peek", { durationMs: 10 });
  assert.match(await local.until("ui_peek"), /exchange_updated[\s\S]*Synthetic step/);
  assert.doesNotMatch(await open.until("ui_peek"), /exchange_updated|Synthetic step/);
});
