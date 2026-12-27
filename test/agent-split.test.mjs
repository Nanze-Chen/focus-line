import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import cp from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import split from "../src/electron/agent-split.cjs";

const { available, suggestSteps, validateGoal } = split;
const text = "准备一场小组读书会";
const steps = ["列出三个讨论问题", "选出一个问题写进提纲"];

const HELP = [
  "  -c, --config <KEY=VALUE>", "  --ephemeral", "  --ignore-user-config",
  "  --skip-git-repo-check", "  --no-read-memories", "  --no-subagents",
  "  --web-search <MODE> [possible values: disabled, cached, live]",
  "  -s, --sandbox <MODE> [possible values: read-only, workspace-write]",
  "  --color <WHEN>", "  --json", "  --output-schema <FILE>",
].join("\n");

// Fake both discovery and the CLI so tests never probe an account or send prompts.
function fakeCli(t, reply, storeQuery = (_cmd, _args, _opts, cb) => cb(new Error("no store"))) {
  t.mock.method(cp, "execFile", storeQuery);
  const isCli = p => /^codex(?:\.exe)?$/.test(path.win32.basename(p));
  const { statSync, realpathSync, accessSync } = fs;
  t.mock.method(fs, "realpathSync", (p, ...args) => isCli(p) ? p : realpathSync(p, ...args));
  t.mock.method(fs, "statSync", (p, ...args) => isCli(p)
    ? { isFile: () => true, uid: 0, mode: 0o755 }
    : statSync(p, ...args));
  t.mock.method(fs, "accessSync", (p, ...args) => isCli(p) ? undefined : accessSync(p, ...args));
  const call = { count: 0, probes: [], help: () => HELP, login: () => 0 };
  t.mock.method(cp, "spawn", (cli, args, options) => {
    if (args.length === 2) {
      const child = new EventEmitter();
      const check = args.join(" ");
      call.probes.push({ cli, args, options, files: fs.readdirSync(options.cwd) });
      child.kill = signal => { call.probeKilled = signal; };
      if (check === "exec --help") child.stdout = new PassThrough();
      queueMicrotask(() => {
        if (check === "exec --help") {
          const help = call.help(cli);
          if (help === null) return;
          child.stdout.write(help);
          child.emit("close", 0);
        } else if (check === "login status") child.emit("close", call.login(cli));
        else assert.fail("Unexpected probe");
      });
      return child;
    }
    call.count++;
    call.killed = null;
    const schemaPath = args[args.indexOf("--output-schema") + 1];
    Object.assign(call, {
      cli, args, options, schema: JSON.parse(fs.readFileSync(schemaPath, "utf8")),
      files: fs.readdirSync(options.cwd),
    });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = signal => {
      call.killed = signal;
      queueMicrotask(() => child.emit("close", null, signal));
      return true;
    };
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", data => { call.prompt = data; });
    child.stdin.on("end", () => {
      if (call.killed) return;
      reply({
        send: event => child.stdout.write(JSON.stringify(event) + "\n"),
        raw: chunk => child.stdout.write(chunk),
        close: code => child.emit("close", code),
      });
    });
    return child;
  });
  return call;
}

function respond({ send, raw, close }, payload) {
  send({ type: "thread.started", thread_id: "example" });
  send({ type: "turn.started" });
  const row = Buffer.from(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: JSON.stringify(payload) },
  }) + "\n");
  // Include split multibyte text, and the last event without a newline.
  for (let i = 0; i < row.length; i += 5) raw(row.subarray(i, i + 5));
  raw(JSON.stringify({ type: "turn.completed" }));
  close(0);
}

test("split accepts only a short, explicit, single-line goal", async t => {
  const called = t.mock.method(cp, "spawn", () => { throw new Error("unexpected launch"); });
  assert.equal(validateGoal("  " + text + "  "), text);
  assert.equal(validateGoal("整理第 2 章，选出《示例》的要点。"), "整理第 2 章，选出《示例》的要点。");
  for (const bad of [
    null, undefined, 7, [], {}, "", "   ", "说明\n下一行", "句尾\n", "行\u2028间",
    "资料\u200b提交", "字".repeat(121), "打开 /tmp/foo", "打开 D:\\temp",
    "a@example.invalid", "https://example.invalid", "example。invalid", "www 站点",
    "密钥示例", "输入 API key", "Bearer example", "1234567890 编号",
    "提交 1 2 3 4 5 6 7", "x".repeat(25), "。。", "0123",
  ]) {
    assert.throws(() => validateGoal(bad), /去敏目标/);
    await assert.rejects(suggestSteps(bad), /去敏目标/);
  }
  assert.equal(called.mock.callCount(), 0);
});

test("split uses stdin and an isolated, ephemeral read-only CLI session", async t => {
  const call = fakeCli(t, io => respond(io, { steps }));
  assert.deepEqual(await suggestSteps(" " + text + " "), steps);
  assert.equal(call.count, 1);
  const { cli, args, options, files, schema, prompt } = call;
  assert.ok(path.isAbsolute(cli));
  assert.equal(options.shell, false);
  assert.deepEqual(files, []);
  assert.equal(fs.existsSync(path.dirname(options.cwd)), false);
  assert.equal(options.env.OPENAI_API_KEY, undefined);
  assert.equal(options.env.NODE_OPTIONS, undefined);
  assert.equal(args.join(" ").includes(text), false);
  assert.equal(args.at(-1), "-");
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)), { goal: text });
  for (const flag of ["--ephemeral", "--no-read-memories", "--ignore-user-config",
    "--no-subagents", "--json", "project_doc_max_bytes=0", "mcp_servers={}",
    "features.shell_tool=false", "features.hooks=false"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("--web-search") + 1], "disabled");
  assert.deepEqual(schema.required, ["steps"]);
  assert.equal(schema.additionalProperties, false);
});

test("split rejects malformed, overlong, duplicate or sensitive output", async t => {
  const queue = [
    {}, null, { steps, other: "do not use" }, { steps: ["一步"] },
    { steps: ["重复", "重复"] }, { steps: ["写清楚", "一".repeat(31)] },
    { steps: ["制作草稿", "点击 https://example.invalid"] },
    { steps: ["读资料", "写入密钥"] }, { steps: ["一步", false] },
    { steps: ["一", "二", "三", "四", "五", "六"] },
  ];
  fakeCli(t, io => respond(io, queue.shift()));
  while (queue.length) await assert.rejects(suggestSteps(text), /未收到合适/);
});

test("split rejects tool calls, invalid events, excessive output and CLI failures", async t => {
  const cases = [
    io => io.send({ type: "item.started", item: { type: "command_execution" } }),
    io => io.send({ type: "item.completed", item: { type: "mcp_tool_call" } }),
    io => io.raw("bad\n"),
    io => io.raw("a".repeat(256 * 1024 + 1)),
    io => io.send({ type: "error", message: "do not expose this" }),
    io => io.close(3),
  ];
  const call = fakeCli(t, io => cases.shift()(io));
  while (cases.length) {
    await assert.rejects(suggestSteps(text), /未收到合适|无法使用已有/);
    assert.equal(fs.existsSync(path.dirname(call.options.cwd)), false);
  }
});

test("split cancellation and timeout terminate the child and remove scratch state", async t => {
  const call = fakeCli(t, () => {});
  const controller = new AbortController();
  const pending = suggestSteps(text, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, /已取消/);
  await assert.rejects(suggestSteps(text, { signal: controller.signal }), /已取消/);
  assert.equal(call.count, 1);
  assert.equal(call.killed, "SIGKILL");
  assert.equal(fs.existsSync(path.dirname(call.options.cwd)), false);
  const { setTimeout } = globalThis;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => setTimeout(fn, ms === 90000 ? 1 : ms, ...args));
  await assert.rejects(suggestSteps(text), /超时/);
  assert.equal(call.count, 2);
  assert.equal(fs.existsSync(path.dirname(call.options.cwd)), false);
});

test("Windows resolves a signed Store package without passing task content to PowerShell", async t => {
  t.mock.method(os, "platform", () => "win32");
  const fullName = "OpenAI.Codex_1.2.3.4_x64__abcdefghijklm";
  const store = {
    signature: "Store", name: "OpenAI.Codex", fullName,
    location: path.win32.join("C:\\Program Files", "WindowsApps", fullName),
    status: "Ok", development: false,
  };
  const seen = [];
  let data = store;
  const call = fakeCli(t, io => respond(io, { steps }), (cli, args, options, cb) => {
    seen.push({ cli, args, options });
    cb(null, JSON.stringify(data));
  });
  assert.deepEqual(await suggestSteps(text), steps);
  assert.equal(call.cli, path.win32.join(store.location, "app", "resources", "codex.exe"));
  assert.equal(seen.length, 1);
  assert.match(seen[0].cli, /^[a-z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(seen[0].options.shell, false);
  assert.ok(seen[0].options.timeout < 10000);
  assert.ok(seen[0].args.includes("-NoProfile"));
  assert.ok(seen[0].args.includes("-NonInteractive"));
  assert.match(seen[0].args.at(-1), /Get-AppxPackage -Name OpenAI\.Codex /);
  assert.ok(!seen[0].args.join(" ").includes(text));
  assert.doesNotMatch(seen[0].args.join(" "), /bypass|recurse|executionpolicy/i);
  for (const bad of [
    { name: "other" }, { signature: "Developer" }, { development: true },
    { status: "Error" }, { location: "D:\\fake" }, { fullName: "../other" },
  ]) {
    data = { ...store, ...bad };
    await suggestSteps(text);
    assert.doesNotMatch(call.cli, /WindowsApps/);
  }
});

test("availability runs only isolated help and login exit probes, with no task or login output", async t => {
  const call = fakeCli(t, () => assert.fail("must not send a goal"));
  assert.equal(await available(), true);
  assert.equal(call.count, 0);
  assert.deepEqual(call.probes.map(p => p.args), [["exec", "--help"], ["login", "status"]]);
  for (const { options, files } of call.probes) {
    assert.deepEqual(files, []);
    assert.equal(fs.existsSync(options.cwd), false);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio[0], "ignore");
    assert.equal(options.stdio[2], "ignore");
  }
  assert.equal(call.probes[1].options.stdio[1], "ignore");
});

test("an older CLI cannot fall back to a persistent or less restricted session", async t => {
  const call = fakeCli(t, () => assert.fail("no inference"));
  for (const flag of ["--ephemeral", "--ignore-user-config", "--no-subagents",
    "--no-read-memories", "--sandbox", "--web-search", "--output-schema",
    "--skip-git-repo-check", "--json", "--config", "--color", "disabled", "read-only"]) {
    call.help = () => HELP.replace(flag, flag.startsWith("--") ? flag + "-other" : "not-supported");
    assert.equal(await available(), false, flag);
  }
  await assert.rejects(suggestSteps(text), /无法使用已有/);
  assert.ok(call.probes.every(p => p.args[1] === "--help"));
  assert.equal(call.count, 0);
});

test("the first compatible, logged-in CLI is used, and send always probes again", async t => {
  const call = fakeCli(t, io => respond(io, { steps }));
  const searched = new Set();
  call.help = cli => {
    searched.add(cli);
    return cli === [...searched][0] ? HELP.replace("--ephemeral", "") : HELP;
  };
  call.login = cli => cli === [...searched][1] ? 1 : 0;
  assert.equal(await available(), true);
  assert.equal(searched.size, 3);
  assert.deepEqual(await suggestSteps(text), steps);
  assert.equal(call.cli, [...searched][2]);
  assert.equal(call.count, 1);
  call.login = () => 1;
  await assert.rejects(suggestSteps(text), /无法使用已有/);
  assert.equal(call.count, 1);
  assert.equal(await available(), false);
  assert.ok(call.probes.every(p => !fs.existsSync(p.options.cwd)));
});

test("a hung or cancelled capability probe is bounded and cannot start inference", async t => {
  const call = fakeCli(t, () => assert.fail("no inference"));
  call.help = () => null;
  const controller = new AbortController();
  const pending = suggestSteps(text, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, /已取消/);
  assert.equal(call.probeKilled, "SIGKILL");
  const { setTimeout } = globalThis;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => setTimeout(fn, ms === 4000 ? 1 : ms, ...args));
  call.probeKilled = null;
  assert.equal(await available(), false);
  assert.equal(call.probeKilled, "SIGKILL");
  assert.ok(call.probes.every(p => !fs.existsSync(p.options.cwd)));
  assert.equal(call.count, 0);
});
