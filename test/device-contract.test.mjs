import test from "node:test";
import assert from "node:assert/strict";
import reader from "../src/electron/george-tasks.cjs";
import ipc from "../src/electron/split-ipc.cjs";

const at = "2026-01-01T00:00:00.123Z";
const card = { id:"demo", rev:2, title:"校对提纲", status:"running", next:"检查首段", at };
const bytes = doc => Buffer.from(JSON.stringify(doc));

test("device caches project the same running, waiting, blocked and terminal cards", () => {
  const rows = ["running","waiting","blocked","done","withdrawn"].map((status, i) => ({
    ...card, status, id:"sample-" + i,
  }));
  const mac = reader.decode(bytes({version:1, asOf:at,
    items:rows.map((r,i) => ({...r, project:"跨项目", source:i ? "brain" : "george"}))}));
  const win = reader.decode(bytes({fetchedAt:at.replace("Z","456Z"),
    pc:[rows[0],rows[0]], mac:rows.slice(1)}), true);
  assert.deepEqual(win, mac);
});

test("device caches fail closed on conflicting versions, private extras and repeated keys", () => {
  for (const pc of [[card,{...card,rev:3}],[{...card,note:"unexpected"}],
    [{...card,next:"https://example.invalid"}], [{...card,status:"unknown"}]]) {
    assert.throws(() => reader.decode(bytes({fetchedAt:at,pc,mac:[]}),true));
  }
  assert.throws(() => reader.decode(Buffer.from(
    JSON.stringify({fetchedAt:at,pc:[],mac:[]}).replace('"pc":','"pc":[],"pc":')),true));
});

test("split requires a fresh native confirmation from the app-owned main frame", async () => {
  const frame = {url:"http://127.0.0.1:18080/?mode=overlay"};
  const sender = {mainFrame:frame,isDestroyed:()=>false,getURL:()=>frame.url};
  const event = {sender,senderFrame:frame};
  const host = () => ({mainWindow:{webContents:sender,isDestroyed:()=>false},targetPort:18080,ownsApi:true});
  let calls=0, prompts=0, run, consent=false;
  const ipcMain = {handle(name, fn){if (name === ipc.START) run=fn;},on(){},removeHandler(){},removeAllListeners(){}};
  const dialog = {showMessageBox: async (_,opts) => {
    assert.equal(opts.defaultId,0);
    assert.equal(opts.cancelId,0);
    prompts++;
    return {response:Number(consent)};
  }};
  const engine = {validateGoal:s=>s, suggestSteps:async()=>{calls++; return ["列出目标","核对首段"];}};
  const close=ipc.installSplit({host,ipcMain,dialog,engine});
  assert.ok((await run({...event,senderFrame:{...frame}},card.title)).error);
  assert.ok((await run(event,card.title,card)).error);
  assert.equal(prompts,0);
  assert.ok((await run(event,card.title)).cancelled);
  assert.equal(calls,0);
  consent=true;
  assert.equal((await run(event,card.title)).steps.length,2);
  consent=false;
  assert.ok((await run(event,card.title)).cancelled);
  assert.equal(prompts,3);
  assert.equal(calls,1);
  close();
});

test("split discovery is local, argument-free, coalesced and checked again after navigation", async () => {
  const frame = {url:"http://127.0.0.1:18080/?mode=overlay"};
  const sender = {mainFrame:frame,isDestroyed:()=>false,getURL:()=>frame.url};
  const event = {sender,senderFrame:frame};
  const host = () => ({mainWindow:{webContents:sender,isDestroyed:()=>false},targetPort:18080,ownsApi:true});
  let calls=0, check;
  const ipcMain = {handle(name, fn){if(name===ipc.AVAILABLE)check=fn;},on(){},removeHandler(){},removeAllListeners(){}};
  const engine = {async available(){calls++;return true;}};
  const close=ipc.installSplit({host,ipcMain,engine});
  assert.equal(await check({...event,senderFrame:{...frame}}),false);
  assert.equal(await check(event,card.title),false);
  assert.equal(calls,0);
  assert.deepEqual(await Promise.all([check(event),check(event)]),[true,true]);
  assert.equal(calls,1);
  const pending=check(event);
  frame.url="about:blank";
  assert.equal(await pending,false);
  close();
});
