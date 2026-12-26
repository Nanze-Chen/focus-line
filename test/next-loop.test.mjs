import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { FocusStore } from "../src/core/store.mjs";
import { mergeFocusData } from "../src/core/sync.mjs";
import { createApiServer } from "../src/server/api.mjs";

async function fixture(t, snapshot) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "focus-next-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const store = new FocusStore({ dataDir });
  if (snapshot) await store.applySyncedData(snapshot);
  return { store, dataDir };
}

test("pick by stable task id, reserve once, reload and continue on the same clip", async (t) => {
  const { store, dataDir } = await fixture(t);
  const a = (await store.addNote({ title: "First", slot: 2 })).note;
  const b = (await store.addNote({ title: "Second" })).note;
  const selected = (await store.addToDrawer({ title: "Follow-up" })).item;
  const alt = (await store.addToDrawer({ title: "Follow-up" })).item;
  const [won, lost] = await Promise.all([a, b].map((n) =>
    store.updateNote(n.id, { nextTaskId: selected.taskId }),
  ));
  assert.equal(won.note.nextTaskId, selected.taskId);
  assert.equal(lost.code, "NEXT_RESERVED");
  assert.equal((await store.pullFromDrawer(selected.id)).code, "NEXT_RESERVED");
  assert.deepEqual((await store.suggestNext()).suggestions.map((s) => s.id), [alt.id]);
  await store.updateDrawerItem(selected.id, { title: "Renamed" });
  const reloaded = new FocusStore({ dataDir });
  const other = await reloaded.completeNote(b.id, { autoPull: "any" });
  assert.equal(other.autoPulledNote.taskId, alt.taskId);
  const done = await reloaded.completeNote(a.id, { autoPull: "off" });
  assert.equal(done.autoPulledNote.taskId, selected.taskId);
  assert.equal(done.autoPulledNote.title, "Renamed");
  assert.equal(done.autoPulledNote.slot, a.slot);
  assert.equal((await reloaded.listDrawer()).count, 0);
});

for (const reason of ["deferred", "waiting", "completed", "deleted"]) {
  test("unavailable choice leaves clip free even in same-project mode / " + reason, async (t) => {
    const { store } = await fixture(t);
    const note = (await store.addNote({ title: "Plan" })).note;
    await store.sliceNote(note.id, { steps: ["Now", "Chosen", "Other"] });
    const [chosen, other] = (await store.listDrawer()).items;
    assert.ok((await store.updateNote(note.id, { nextTaskId: chosen.taskId })).ok);
    if (reason === "deferred") await store.updateDrawerItem(chosen.id, { deferToday: true });
    if (reason === "waiting") await store.updateDrawerItem(chosen.id, { waitingForAgent: true });
    if (reason === "completed") await store.completeDrawerItem(chosen.id);
    if (reason === "deleted") await store.removeDrawerItem(chosen.id);
    const invalid = await store.updateNote(note.id, { nextTaskId: chosen.taskId });
    assert.equal(invalid.code, "NEXT_UNAVAILABLE");
    const done = await store.completeNote(note.id, { autoPull: "same-project" });
    assert.equal(done.autoPulledNote, null);
    assert.deepEqual(done.suggestions.map((s) => s.id), [other.id]);
    assert.equal((await store.listNotes()).count, 0);
  });
}

test("defer until local calendar midnight; wait survives midnight; manual pull clears both", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2030, 0, 1, 23, 59, 59).getTime() });
  const { store, dataDir } = await fixture(t);
  const a = (await store.addNote({ title: "Tomorrow" })).note;
  const b = (await store.addNote({ title: "Delegated" })).note;
  const paused = (await store.parkNote(a.id, { deferToday: true })).drawerItem;
  const waiting = (await store.parkNote(b.id, { waitingForAgent: true })).drawerItem;
  assert.equal(paused.taskId, a.taskId);
  assert.equal(paused.deferredUntil, new Date(2030, 0, 2).toISOString());
  assert.equal(waiting.waitingForAgent, true);
  assert.equal((await store.exportRawData()).history.length, 0);
  const reloaded = new FocusStore({ dataDir });
  assert.equal((await reloaded.listNotes()).count, 0);
  assert.equal((await reloaded.pullFromDrawer()).code, "NO_READY_ITEM");
  assert.deepEqual((await reloaded.suggestNext()).suggestions, []);
  t.mock.timers.tick(1000);
  assert.deepEqual((await reloaded.suggestNext()).suggestions.map((s) => s.taskId), [a.taskId]);
  const now = (await reloaded.addNote({ title: "Now" })).note;
  const pulled = (await reloaded.completeNote(now.id, { autoPull: "any" })).autoPulledNote;
  assert.equal(pulled.taskId, a.taskId);
  assert.equal(pulled.deferredUntil, undefined);
  await reloaded.updateDrawerItem(waiting.id, { deferToday: true });
  const resumed = (await reloaded.pullFromDrawer(waiting.id)).note;
  assert.equal(resumed.taskId, b.taskId);
  assert.equal(resumed.deferredUntil, undefined);
  assert.equal(resumed.waitingForAgent, undefined);
  const parked = (await reloaded.parkNote(resumed.id)).drawerItem;
  assert.equal(parked.waitingForAgent, undefined);
  assert.equal(parked.deferredUntil, undefined);
});

test("daily skip preserves ritual, done honors preselection, ordinary park options rejected", async (t) => {
  const { store } = await fixture(t);
  const { item } = await store.addDaily({ title: "Routine" });
  const { note } = await store.hangDaily(item.id, { slot: 2 });
  for (const option of [{ deferToday: true }, { waitingForAgent: true }]) {
    assert.equal((await store.parkNote(note.id, option)).code, "INVALID_INPUT");
  }
  assert.equal((await store.listDrawer()).count, 0);
  const skip = await store.checkDaily(item.id, { status: "skip" });
  assert.equal(skip.item.todayStatus, "skipped");
  await store.checkDaily(item.id, { status: "undo" });
  const nextNote = (await store.hangDaily(item.id, { slot: 2 })).note;
  const chosen = (await store.addToDrawer({ title: "Selected" })).item;
  await store.updateNote(nextNote.id, { nextTaskId: chosen.taskId });
  const done = await store.checkDaily(item.id, { status: "done", autoPull: "off" });
  assert.equal(done.item.todayStatus, "done");
  assert.equal(done.autoPulledNote.taskId, chosen.taskId);
  assert.equal(done.autoPulledNote.slot, nextNote.slot);
});

test("API handles explicit clears and rejects stale split, park and edit without mutation", async (t) => {
  const { store, dataDir } = await fixture(t);
  const api = createApiServer({ store, rendererDir: path.join(dataDir, "renderer"), port: 0 });
  await api.start();
  t.after(() => api.stop());
  async function call(route, body, status = 200, method = "PATCH") {
    const result = await fetch("http://127.0.0.1:" + api.getPort() + "/api/" + route, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const json = await result.json();
    assert.equal(result.status, status, JSON.stringify(json));
    return json;
  }
  const { note } = await store.addNote({ title: "Draft" });
  const { item } = await store.addToDrawer({ title: "Next" });
  const route = "notes/" + note.id;
  const drawer = "drawer/" + item.id;
  await call(drawer, { deferToday: "yes" }, 400);
  await call(drawer, { deferToday: true, waitingForAgent: true });
  await call(route, { nextTaskId: item.taskId }, 409);
  await call(drawer, { deferToday: false, waitingForAgent: false });
  await call(route, { nextTaskId: item.taskId, expectedUpdatedAt: note.updatedAt });
  await call(route, { nextTaskId: null, title: "Edited" });
  const snapshot = await store.exportRawData();
  assert.equal(snapshot.notes[0].nextTaskId, undefined);
  const stale = { expectedUpdatedAt: note.updatedAt };
  await call(route, { ...stale, title: "Stale" }, 409);
  await call(route + "/park", { ...stale, waitingForAgent: true }, 409, "POST");
  const rejected = await call(route + "/slice", { ...stale, steps: ["Old"] }, 409, "POST");
  assert.equal(rejected.code, "STALE_NOTE");
  assert.deepEqual(await store.exportRawData(), snapshot);
  await call(route + "/slice", {
    expectedUpdatedAt: snapshot.notes[0].updatedAt, steps: ["New", "Later"],
  }, 200, "POST");
  const parked = await call(route + "/park", { waitingForAgent: true }, 200, "POST");
  assert.equal(parked.drawerItem.waitingForAgent, true);
});

test("independent offline edits, legacy omission and explicit clears merge by field", async (t) => {
  const { store } = await fixture(t);
  const { note } = await store.addNote({ title: "Now" });
  const { item } = await store.addToDrawer({ title: "Next" });
  const base = await store.exportRawData();
  const { store: other } = await fixture(t, base);
  await store.updateNote(note.id, { nextTaskId: item.taskId });
  await store.updateDrawerItem(item.id, { deferToday: true });
  await other.updateNote(note.id, { title: "Edited" });
  await other.updateDrawerItem(item.id, { waitingForAgent: true });
  const local = await store.exportRawData();
  const remote = await other.exportRawData();
  const merged = mergeFocusData({ base, local, remote }).data;
  assert.deepEqual(merged, mergeFocusData({ base, local: remote, remote: local }).data);
  assert.equal(merged.notes[0].nextTaskId, item.taskId);
  assert.equal(merged.notes[0].title, "Edited");
  assert.equal(merged.drawer[0].waitingForAgent, true);
  assert.equal(merged.drawer[0].deferredUntil, local.drawer[0].deferredUntil);
  const legacy = structuredClone(merged);
  delete legacy.notes[0].nextTaskId;
  delete legacy.drawer[0].deferredUntil;
  delete legacy.drawer[0].waitingForAgent;
  legacy.drawer[0].detail = "Other edit";
  const preserved = mergeFocusData({ base: merged, local: merged, remote: legacy }).data;
  assert.equal(preserved.notes[0].nextTaskId, item.taskId);
  assert.equal(preserved.drawer[0].waitingForAgent, true);
  assert.equal(preserved.drawer[0].deferredUntil, local.drawer[0].deferredUntil);
  await store.applySyncedData(merged);
  await store.updateNote(note.id, { nextTaskId: null });
  await store.updateDrawerItem(item.id, { deferToday: false, waitingForAgent: false });
  const cleared = mergeFocusData({
    base: merged, local: await store.exportRawData(), remote: legacy,
  }).data;
  assert.equal(cleared.drawer[0].detail, "Other edit");
  assert.equal(cleared.notes[0].nextTaskId, undefined);
  assert.equal(cleared.drawer[0].waitingForAgent, undefined);
  assert.equal(cleared.drawer[0].deferredUntil, undefined);
});

test("a parked task keeps its stable id, reservation and holds through completion and undo", async (t) => {
  const { store, dataDir } = await fixture(t);
  const owner = (await store.addNote({ title: "Owner" })).note;
  const follow = (await store.addNote({ title: "Next" })).note;
  const paused = (await store.parkNote(follow.id, { deferToday: true })).drawerItem;
  assert.notEqual(paused.id, paused.taskId);
  await store.completeDrawerItem(paused.id);
  const reloaded = new FocusStore({ dataDir });
  await reloaded.uncompleteDrawerItem(paused.id);
  const [restored] = (await reloaded.listDrawer()).items;
  assert.equal(restored.deferredUntil, paused.deferredUntil);
  assert.deepEqual(restored.fieldAt, paused.fieldAt);
  await reloaded.updateDrawerItem(restored.id, { deferToday: false });
  await reloaded.updateNote(owner.id, { nextTaskId: follow.taskId });
  const waiting = (await reloaded.parkNote(owner.id, { waitingForAgent: true })).drawerItem;
  const pulled = (await reloaded.pullFromDrawer(waiting.id)).note;
  assert.equal(pulled.nextTaskId, follow.taskId);
  const done = await reloaded.completeNote(pulled.id, { autoPull: "off" });
  assert.equal(done.autoPulledNote.taskId, follow.taskId);
});

test("offline duplicate claims neither steal a reserved task nor pull a random replacement", async (t) => {
  const { store } = await fixture(t);
  const a = (await store.addNote({ title: "A" })).note;
  const b = (await store.addNote({ title: "B" })).note;
  const target = (await store.addToDrawer({ title: "Target" })).item;
  const untouched = (await store.addToDrawer({ title: "Other" })).item;
  const base = await store.exportRawData();
  const { store: other } = await fixture(t, base);
  await store.updateNote(a.id, { nextTaskId: target.taskId });
  await other.updateNote(b.id, { nextTaskId: target.taskId });
  const local = await store.exportRawData();
  const remote = await other.exportRawData();
  const merged = mergeFocusData({ base, local, remote }).data;
  assert.deepEqual(merged, mergeFocusData({ base, local: remote, remote: local }).data);
  await store.applySyncedData(merged);
  assert.equal((await store.completeNote(a.id, { autoPull: "any" })).autoPulledNote, null);
  const done = await store.completeNote(b.id, { autoPull: "any" });
  assert.equal(done.autoPulledNote.taskId, target.taskId);
  assert.deepEqual((await store.listDrawer()).items.map((x) => x.id), [untouched.id]);
  assert.equal((await store.listNotes()).count, 1);
});
