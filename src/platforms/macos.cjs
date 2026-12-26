"use strict";
const path = require("node:path");
const fs = require("node:fs");
const cachePath = () => path.join(require("node:os").homedir(), "Library", "Application Support", "FocusLine-Bridge", "tasks.v1.json");

// Project exchange. Exit with Focus-Line. Never forward notes or renderer input.
let exchangeTimer = null;
let exchangeChild = null;
function startProjectExchange() {
  if (process.platform !== "darwin" || exchangeTimer) return;
  const root = path.join(require("node:os").homedir(), "Library", "Application Support", "FocusLine-Bridge");
  let config;
  try {
    const dir = path.resolve(__dirname, "../../local-adapters");
    const file = path.join(dir, "mac.json");
    if (!fs.existsSync(file) || fs.realpathSync.native(file) !== file) return;
    for (const name of [dir, file]) {
      const stat = fs.lstatSync(name);
      if (stat.uid !== process.getuid() || stat.mode & 0o022 ||
          (name === dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 4096)) return;
    }
    config = JSON.parse(fs.readFileSync(file, "utf8"));
    const names = ["sync.cjs", "local.cjs", "cards.cjs", "exchange.cjs", "stages.cjs"];
    if (!path.isAbsolute(config.node) || !/^\d+\n$/.test(config.flag) ||
        Object.keys(config.expected).length !== names.length ||
        !names.every(key => /^[a-f0-9]{64}$/.test(config.expected[key]))) return;
  } catch { return; }
  const { expected, node } = config;
  function tick() {
    if (exchangeChild) return;
    try {
      const folder = fs.lstatSync(root);
      if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o077) ||
          fs.realpathSync.native(root) !== root) return;
      const flag = path.join(root, "enable-project-sync");
      if (!fs.existsSync(flag) || !fs.lstatSync(flag).isFile() ||
          fs.readFileSync(flag, "utf8") !== config.flag) return;
      for (const [name, digest] of Object.entries(expected)) {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
            require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== digest) return;
      }
      const env = { HOME: require("node:os").homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
      const child = require("node:child_process").spawn(node, [path.join(root,"sync.cjs"),"sync"], {
        cwd: root, env, stdio: "ignore", shell: false, detached: false,
      });
      exchangeChild = child;
      const release = () => { if (exchangeChild === child) exchangeChild = null; };
      child.once("error", release);
      child.once("exit", release);
    } catch { /* next tick retries without sending local details */ }
  }
  tick();
  exchangeTimer = setInterval(tick, 90000);
  exchangeTimer.unref();
}
function stopProjectExchange() {
  if (exchangeTimer) clearInterval(exchangeTimer);
  exchangeTimer = null;
  // Already issued work can finish its guarded write and release the disk lock.
}

module.exports = { cachePath, start: startProjectExchange, stop: stopProjectExchange };
