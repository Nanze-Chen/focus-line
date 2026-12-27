import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FocusStore } from "../src/core/store.mjs";
import { createApiServer } from "../src/server/api.mjs";

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "focus-move-"));
  const store = new FocusStore({ dataDir });
  const api = createApiServer({ store, port:0, syncManager:null });
  await api.start();
  t.after(async () => {
    await api.stop();
    await fs.rm(dataDir, {recursive:true,force:true,maxRetries:4});
  });
  const projectId = (await store.addProject({title:"Workshop"})).project.id;
  const note = (await store.addNote({projectId,title:"Tie ribbon",slot:2})).note;
  const card = (await store.addToDrawer({projectId,title:"Pack bag",detail:"Two ribbons"})).item;
  const pocketId = (await store.addPocket(projectId,{title:"Materials"})).pocket.id;
  async function move(item, dest = pocketId) {
    const res = await fetch(`http://127.0.0.1:${api.getPort()}/api/${item.slot?"notes":"drawer"}/${item.id}`, {
      method:"PATCH",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({ pocketId:dest, expectedUpdatedAt:item.updatedAt }),
    });
    return { status:res.status, body:await res.json() };
  }
  return {dataDir,store,projectId,note,card,pocketId,move};
}

test("move changes only the pocket, preserving rope, order, reservation and wait across reload", async t => {
  const {dataDir,store,projectId,note,card,pocketId,move} = await fixture(t);
  const other = (await store.addToDrawer({projectId,title:"Wait for input"})).item;
  const paused = (await store.updateDrawerItem(other.id,{waitingForAgent:true})).item;
  const reserved = (await store.updateNote(note.id,{nextTaskId:card.taskId})).note;
  for (const original of [reserved,card,paused]) {
    assert.equal((await move(original)).status,200);
  }
  const restored=new FocusStore({dataDir});
  const notes=(await restored.listNotes()).notes;
  const items=(await restored.listDrawer()).items;
  assert.deepEqual(notes.map(n=>[n.id,n.slot,n.nextTaskId,n.pocketId]),[[note.id,2,card.taskId,pocketId]]);
  assert.deepEqual(items.map(x=>[x.id,x.taskId,x.pocketId]),[card,other].map(x=>[x.id,x.taskId,pocketId]));
  assert.equal(items[0].detail,card.detail);
  assert.equal(items[1].waitingForAgent,true);
});

test("a competing edit, a foreign pocket and stale drag after pocket removal cannot overwrite state", async t => {
  const {store,projectId,note,card,pocketId,move}=await fixture(t);
  const foreign=(await store.addProject({title:"Second project"})).project;
  const wrong=(await store.addPocket(foreign.id,{title:"Other"})).pocket;
  assert.notEqual((await move(card,wrong.id)).status,200);
  assert.notEqual((await move(note,wrong.id)).status,200);
  const newer=(await store.updateDrawerItem(card.id,{title:"Updated title"})).item;
  assert.equal((await move(card)).status,409);
  assert.equal((await move(newer)).status,200);
  assert.equal((await move(note)).status,200);
  const prior=[(await store.listNotes()).notes[0],(await store.listDrawer()).items[0]];
  assert.ok(prior.every(x=>x.pocketId===pocketId));
  await store.removePocket(projectId,pocketId);
  for (const item of prior) assert.equal((await move(item,null)).status,409);
  const kept=(await store.listDrawer()).items[0];
  assert.equal(kept.title,"Updated title");
  assert.equal(kept.pocketId,null);
  assert.equal((await store.listNotes()).notes[0].pocketId,null);
});
