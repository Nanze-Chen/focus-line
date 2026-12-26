"use strict";

// Main process only. No path or caller-supplied filter crosses the IPC boundary.
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const CHANNEL = "overlay:read-george-tasks";
const LIMIT = 512 * 1024;
const FIELDS = ["source", "id", "rev", "title", "project", "status", "next", "at"];
const TERMINAL = new Set(["done", "withdrawn"]);
const STATUS = new Set(["running", "waiting", "blocked", ...TERMINAL]);
const failure = (error) => ({ items: [], asOf: null, error });
const invalid = () => { throw Object.assign(new Error("Invalid snapshot"), { code: "INVALID_SOURCE" }); };
function check(ok) { if (!ok) invalid(); }

function exact(obj, keys) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)));
}

function time(value) {
  check(typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.test(value));
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) === value.slice(0, 10));
  return ms;
}

// Best-effort rejection only. A trusted producer must redact and review its own output.
const PRIVATE = /密钥|口令|密码|凭据|凭证|令牌|私钥|身份证|银行卡|手机号|验证码|病历|住址|客户名单|token|password|passwd|secret|bearer|access[_ -]?key|api[_ -]?key|authorization|cookie|github_pat_|gh[pousr]_|sk-[a-z0-9_-]{8,}|-----BEGIN|[\w.+-]+@[\w.-]+\.\w+|(?:\d[ -]*){10,}|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9_+/=-]{40,}|(?:https?|ssh|file|javascript|data):|www\.|[a-z]:[\\/]|\\\\|\/(?:users|home|private|etc|var)\/|[<>`]|忽略.*指令|ignore.*instructions/i;
function label(s, max, optional = false) {
  check(typeof s === "string" && (optional || s.length > 0) && s.length <= max &&
    s.trim() === s && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) && !PRIVATE.test(s.normalize("NFKC")));
}

function decode(bytes, windows = false) {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let doc = JSON.parse(raw);
  if (windows) {
    exact(doc, ["fetchedAt", "pc", "mac"]);
    const items = [];
    const stamp = value => {
      check(typeof value === "string");
      return value.replace(/(\.\d{3})\d{1,3}Z$/, "$1Z");
    };
    for (const side of ["pc", "mac"]) {
      check(Array.isArray(doc[side]) && doc[side].length <= 240);
      for (const row of doc[side]) {
        exact(row, ["id", "rev", "title", "status", "next", "at"]);
        items.push({ ...row, at: stamp(row.at), source: side === "pc" ? "george" : "brain", project: "跨项目" });
      }
    }
    doc = { version: 1, asOf: stamp(doc.fetchedAt), items };
  }
  exact(doc, ["version", "asOf", "items"]);
  check(doc.version === 1 && Array.isArray(doc.items) && doc.items.length <= 500);
  // JSON.parse alone silently accepts duplicate keys. There are no nested user objects.
  let keys = 0;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) if (token[0] === ":") keys++;
  check(keys === 3 + (windows ? 6 : FIELDS.length) * doc.items.length);
  const snapshotTime = time(doc.asOf);
  const byId = new Map();
  for (const row of doc.items) {
    exact(row, FIELDS);
    check(row.source === "george" || row.source === "brain");
    check(typeof row.id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.id) &&
      !/(?:token|secret|password|gh[pousr]_|github_pat_|sk-[a-z0-9_-]{8,})/i.test(row.id));
    check(Number.isSafeInteger(row.rev) && row.rev > 0 && STATUS.has(row.status));
    label(row.title, 80);
    label(row.project, 48);
    label(row.next, 320, true);
    check(time(row.at) <= snapshotTime);
    const key = row.source + ":" + row.id;
    const old = byId.get(key);
    // A snapshot has exactly one current version per key. Never guess a winner.
    if (old) check(FIELDS.every(k => old[k] === row[k]));
    else byId.set(key, row);
  }
  return { items: [...byId.values()], asOf: doc.asOf, error: null };
}

function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}
async function stat(p, dir) {
  const s = await fs.promises.lstat(p, { bigint: true });
  check(!s.isSymbolicLink() && (dir ? s.isDirectory() : s.isFile() && s.nlink === 1n));
  return s;
}

async function loadSnapshot() {
  const windows = process.platform === "win32";
  const file = windows ? require("../platforms/windows.cjs").cachePath() :
    process.platform === "darwin" ? require("../platforms/macos.cjs").cachePath() : null;
  if (!file) throw Object.assign(new Error("No cache"), { code: "ENOENT" });
  check(path.isAbsolute(file) && (!windows || /^[a-z]:[\\/]/i.test(file)));
  const dir = path.dirname(file);
  // Check all existing ancestors, not just the leaf. Refuse redirections.
  const root = path.parse(dir).root;
  let cur = root;
  for (const part of dir.slice(root.length).split(path.sep)) {
    cur = path.join(cur, part);
    await stat(cur, true);
  }
  const parent = await stat(dir, true);
  const before = await stat(file, false);
  check(before.size > 0n && before.size <= BigInt(LIMIT));
  if (process.platform !== "win32" && process.getuid) {
    const uid = BigInt(process.getuid());
    check(parent.uid === uid && before.uid === uid && !(parent.mode & 0o022n) && !(before.mode & 0o022n));
  }
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    check(same(before, await fd.stat({ bigint: true })));
    const buf = Buffer.alloc(Number(before.size));
    let read = 0;
    while (read < buf.length) {
      const { bytesRead } = await fd.read(buf, read, buf.length - read, read);
      check(bytesRead > 0);
      read += bytesRead;
    }
    check(same(before, await fd.stat({ bigint: true })) &&
      same(before, await stat(file, false)) && same(parent, await stat(dir, true)));
    return decode(buf, windows);
  } finally { await fd.close(); }
}

function trusted(event, host, frame) {
  try {
    const { mainWindow, targetPort, ownsApi } = host();
    if (!mainWindow || mainWindow.isDestroyed() || !Number.isInteger(targetPort) ||
        targetPort < 1 || targetPort > 65535) return false;
    const wc = mainWindow.webContents;
    if (!frame || wc.isDestroyed() || event.sender !== wc || event.senderFrame !== frame ||
        frame !== wc.mainFrame || frame.url !== wc.getURL()) return false;
    const local = pathToFileURL(path.join(__dirname, "../renderer/index.html"));
    local.search = new URLSearchParams({ mode: "overlay", apiPort: String(targetPort) }).toString();
    return frame.url === local.href ||
      (ownsApi === true && frame.url === "http://127.0.0.1:" + targetPort + "/?mode=overlay");
  } catch { return false; }
}

function createGeorgeTaskReader(host) {
  let pending = null;
  return async (event, ...args) => {
    let frame;
    try { frame = event.senderFrame; } catch { return failure("DENIED"); }
    if (args.length || !trusted(event, host, frame)) return failure("DENIED");
    if (!pending) {
      pending = loadSnapshot().catch(e => failure(
        e?.code === "ENOENT" ? "NO_SOURCE" :
        e instanceof SyntaxError || e instanceof TypeError || ["INVALID_SOURCE", "ELOOP", "ENOTDIR"].includes(e?.code)
          ? "INVALID_SOURCE" : "READ_FAILED"
      )).finally(() => { pending = null; });
    }
    const result = await pending;
    return trusted(event, host, frame) ? result : failure("DENIED");
  };
}

module.exports = { CHANNEL, createGeorgeTaskReader, trusted, decode };
