/**
 * Focus-Line persistence core.
 *
 * The store enforces the one rule the whole product is built around:
 * the clothesline can never hold more than three active notes.
 *
 * All mutations run through an internal promise-chain mutex, so even a burst
 * of concurrent addNote() calls is serialized and can never exceed MAX_SLOTS.
 */

import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildAddedMessage,
  buildCompletedMessage,
  buildFullReminder,
} from "./messages.mjs";

export const MAX_SLOTS = 3;
export const VALID_COLORS = ["cream", "sage", "apricot"];
export const DEFAULT_SLOT_COLORS = { 1: "cream", 2: "sage", 3: "apricot" };

const HISTORY_LIMIT = 100;
const TITLE_MAX = 80;
const DETAIL_MAX = 200;
const WINDOWS_RENAME_ERRORS = new Set([
  "EPERM",
  "EACCES",
  "EEXIST",
  "ENOTEMPTY",
  "EBUSY",
]);

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function invalidInput(error) {
  return { ok: false, code: "INVALID_INPUT", status: 400, error };
}

function normalizeSlot(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= MAX_SLOTS
      ? value
      : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-3]$/.test(trimmed)) return null;
    return Number(trimmed);
  }
  return null;
}

function cloneNote(note) {
  return { ...note };
}

export class FocusStore extends EventEmitter {
  /**
   * @param {{ dataDir?: string }} [options]
   */
  constructor({ dataDir } = {}) {
    super();

    const configured =
      dataDir || process.env.FOCUS_LINE_DATA_DIR || path.join(PROJECT_ROOT, "data");

    this.projectRoot = PROJECT_ROOT;
    this.dataDir = path.resolve(configured);
    this.notesFile = path.join(this.dataDir, "notes.json");
    this.historyFile = path.join(this.dataDir, "history.json");

    this.notes = [];
    this.history = [];

    this._queue = Promise.resolve();
    this._loadPromise = null;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  async listNotes() {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const state = this._state();
      return {
        ok: true,
        notes: state.notes,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
        statusMessage: this._statusMessage(state),
      };
    });
  }

  async checkCapacity() {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const notes = this._snapshotNotes();
      const count = notes.length;
      const isFull = count >= MAX_SLOTS;
      const remainingSlots = Math.max(0, MAX_SLOTS - count);

      return {
        ok: true,
        canAdd: !isFull,
        isFull,
        count,
        maxSlots: MAX_SLOTS,
        remainingSlots,
        currentNotes: notes,
        shouldRemindUser: isFull,
        reminder: isFull
          ? buildFullReminder({ attemptedTask: "", currentNotes: notes })
          : null,
      };
    });
  }

  async addNote(input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const { title, detail = "", source = "manual", color, slot } =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};

      if (typeof title !== "string") {
        return invalidInput("title 必须是非空字符串");
      }
      const cleanTitle = title.trim();
      if (cleanTitle.length === 0) {
        return invalidInput("title 不能为空");
      }
      if (cleanTitle.length > TITLE_MAX) {
        return invalidInput(`title 最多 ${TITLE_MAX} 个字符`);
      }

      if (detail !== undefined && detail !== null && typeof detail !== "string") {
        return invalidInput("detail 必须是字符串");
      }
      const cleanDetail = typeof detail === "string" ? detail.trim() : "";
      if (cleanDetail.length > DETAIL_MAX) {
        return invalidInput(`detail 最多 ${DETAIL_MAX} 个字符`);
      }

      const cleanSource =
        typeof source === "string" && source.trim().length > 0
          ? source.trim()
          : "manual";

      const notes = this._snapshotNotes();

      if (notes.length >= MAX_SLOTS) {
        const reminder = buildFullReminder({
          attemptedTask: cleanTitle,
          currentNotes: notes,
        });

        const rejection = {
          ok: false,
          status: 409,
          code: "CLOTHESLINE_FULL",
          reason: "MAX_FOCUS_LIMIT_REACHED",
          canAdd: false,
          count: notes.length,
          maxSlots: MAX_SLOTS,
          remainingSlots: 0,
          isFull: true,
          attemptedTask: cleanTitle,
          currentNotes: notes,
          shouldRemindUser: true,
          reminder,
        };

        this.emit("limit_rejected", {
          attemptedTask: cleanTitle,
          source: cleanSource,
          currentNotes: notes,
          reminder,
          timestamp: new Date().toISOString(),
        });

        return rejection;
      }

      const usedSlots = new Set(notes.map((note) => note.slot));
      const requestedSlot = normalizeSlot(slot);
      const chosenSlot =
        requestedSlot && !usedSlots.has(requestedSlot)
          ? requestedSlot
          : [1, 2, 3].find((candidate) => !usedSlots.has(candidate));

      const chosenColor = VALID_COLORS.includes(color)
        ? color
        : DEFAULT_SLOT_COLORS[chosenSlot];

      let id;
      do {
        id = `note_${randomBytes(4).toString("hex")}`;
      } while (this.notes.some((note) => note.id === id));

      const note = {
        id,
        slot: chosenSlot,
        title: cleanTitle,
        detail: cleanDetail,
        color: chosenColor,
        source: cleanSource,
        createdAt: new Date().toISOString(),
      };

      this.notes.push(note);
      this._sortNotes();

      try {
        await this._persistNotes();
      } catch (error) {
        this.notes = this.notes.filter((candidate) => candidate.id !== note.id);
        throw error;
      }

      const state = this._state();
      const { agentMessage, spokenText } = buildAddedMessage({
        note,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_added", { note: cloneNote(note), state: this._state() });

      return {
        ok: true,
        status: 201,
        code: "NOTE_ADDED",
        note: cloneNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
        agentMessage,
        spokenText,
      };
    });
  }

  async findNote(idOrSlot) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const index = this._findIndex(idOrSlot);
      return index === -1 ? null : cloneNote(this.notes[index]);
    });
  }

  async completeNote(idOrSlot) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const previousNotes = this.notes.map(cloneNote);
      const previousHistory = this.history.map((entry) => ({ ...entry }));

      const [note] = this.notes.splice(index, 1);
      const completedAt = new Date().toISOString();
      this.history.push({ ...note, completedAt });
      if (this.history.length > HISTORY_LIMIT) {
        this.history = this.history.slice(-HISTORY_LIMIT);
      }

      try {
        await this._persistNotes();
        await this._persistHistory();
      } catch (error) {
        this.notes = previousNotes;
        this.history = previousHistory;
        throw error;
      }

      const state = this._state();
      const { agentMessage, spokenText } = buildCompletedMessage({
        note,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_completed", {
        note: { ...note, completedAt },
        state: this._state(),
      });

      return {
        ok: true,
        status: 200,
        code: "NOTE_COMPLETED",
        note: cloneNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
        agentMessage,
        spokenText,
      };
    });
  }

  async removeNote(idOrSlot) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const previousNotes = this.notes.map(cloneNote);
      const [note] = this.notes.splice(index, 1);

      try {
        await this._persistNotes();
      } catch (error) {
        this.notes = previousNotes;
        throw error;
      }

      const state = this._state();
      this.emit("note_removed", { note: cloneNote(note), state: this._state() });

      return {
        ok: true,
        status: 200,
        code: "NOTE_REMOVED",
        note: cloneNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
      };
    });
  }

  async updateNote(idOrSlot, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return invalidInput("更新内容必须是一个对象");
      }

      const { title, detail, color } = input;
      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const current = this.notes[index];
      const next = cloneNote(current);

      if (title !== undefined) {
        if (typeof title !== "string") {
          return invalidInput("title 必须是字符串");
        }
        const cleanTitle = title.trim();
        if (cleanTitle.length === 0) {
          return invalidInput("title 不能为空");
        }
        if (cleanTitle.length > TITLE_MAX) {
          return invalidInput(`title 最多 ${TITLE_MAX} 个字符`);
        }
        next.title = cleanTitle;
      }

      if (detail !== undefined) {
        if (detail !== null && typeof detail !== "string") {
          return invalidInput("detail 必须是字符串");
        }
        const cleanDetail = typeof detail === "string" ? detail.trim() : "";
        if (cleanDetail.length > DETAIL_MAX) {
          return invalidInput(`detail 最多 ${DETAIL_MAX} 个字符`);
        }
        next.detail = cleanDetail;
      }

      if (color !== undefined) {
        if (!VALID_COLORS.includes(color)) {
          return invalidInput(`color 必须是以下之一：${VALID_COLORS.join(", ")}`);
        }
        next.color = color;
      }

      this.notes[index] = next;
      this._sortNotes();

      try {
        await this._persistNotes();
      } catch (error) {
        this.notes[index] = current;
        this._sortNotes();
        throw error;
      }

      this.emit("note_updated", { note: cloneNote(next), state: this._state() });

      return {
        ok: true,
        status: 200,
        code: "NOTE_UPDATED",
        note: cloneNote(next),
      };
    });
  }

  async getHistory(limit = 20) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const parsed = Number.parseInt(limit, 10);
      const safeLimit =
        Number.isFinite(parsed) && parsed > 0
          ? Math.min(parsed, HISTORY_LIMIT)
          : 20;

      const recent = this.history
        .slice(-safeLimit)
        .reverse()
        .map((entry) => ({ ...entry }));

      return { ok: true, history: recent };
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  _withLock(task) {
    const run = this._queue.then(task, task);
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  _notFound(idOrSlot) {
    return {
      ok: false,
      status: 404,
      code: "NOTE_NOT_FOUND",
      error: `找不到便签：${String(idOrSlot)}`,
    };
  }

  _state() {
    const notes = this._snapshotNotes();
    const count = notes.length;
    const remainingSlots = Math.max(0, MAX_SLOTS - count);
    return {
      notes,
      count,
      maxSlots: MAX_SLOTS,
      remainingSlots,
      isFull: count >= MAX_SLOTS,
      canAdd: count < MAX_SLOTS,
    };
  }

  _statusMessage(state) {
    if (state.count === 0) {
      return "晾衣绳还是空的，挂上一件最重要的事吧。";
    }
    if (state.isFull) {
      return "晾衣绳已经挂满 3 张便签了，先完成一件事再挂新的。";
    }
    return `晾衣绳上还有 ${state.remainingSlots} 个空位，保持专注，一次只挂最重要的事。`;
  }

  _snapshotNotes() {
    return this.notes
      .map(cloneNote)
      .sort((a, b) => Number(a.slot) - Number(b.slot));
  }

  _sortNotes() {
    this.notes.sort((a, b) => Number(a.slot) - Number(b.slot));
  }

  _findIndex(idOrSlot) {
    if (idOrSlot === undefined || idOrSlot === null) return -1;

    if (typeof idOrSlot === "number") {
      const slot = normalizeSlot(idOrSlot);
      return slot === null
        ? -1
        : this.notes.findIndex((note) => note.slot === slot);
    }

    const text = String(idOrSlot).trim();
    if (text.length === 0) return -1;

    const byId = this.notes.findIndex((note) => note.id === text);
    if (byId !== -1) return byId;

    const slot = normalizeSlot(text);
    return slot === null
      ? -1
      : this.notes.findIndex((note) => note.slot === slot);
  }

  _ensureLoaded() {
    if (!this._loadPromise) {
      this._loadPromise = this._load().catch((error) => {
        // Allow a later call to retry after a transient read failure.
        this._loadPromise = null;
        throw error;
      });
    }
    return this._loadPromise;
  }

  async _load() {
    await fs.mkdir(this.dataDir, { recursive: true });

    const [rawNotes, rawHistory] = await Promise.all([
      this._readArray(this.notesFile, "notes"),
      this._readArray(this.historyFile, "history"),
    ]);

    const seenSlots = new Set();
    const notes = [];
    for (const raw of rawNotes) {
      const note = this._normalizeNote(raw);
      if (note && !seenSlots.has(note.slot)) {
        seenSlots.add(note.slot);
        notes.push(note);
      }
    }
    notes.sort((a, b) => a.slot - b.slot);
    this.notes = notes.slice(0, MAX_SLOTS);

    this.history = rawHistory
      .filter((entry) => entry && typeof entry === "object")
      .slice(-HISTORY_LIMIT)
      .map((entry) => ({ ...entry }));
  }

  async _readArray(file, key) {
    let text;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }

    if (!text.trim()) return [];

    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed[key])) return parsed[key];
    return [];
  }

  _normalizeNote(raw) {
    if (!raw || typeof raw !== "object") return null;
    const slot = normalizeSlot(raw.slot);
    if (slot === null) return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    return {
      id:
        typeof raw.id === "string" && raw.id.length > 0
          ? raw.id
          : `note_${randomBytes(4).toString("hex")}`,
      slot,
      title: raw.title.trim(),
      detail: typeof raw.detail === "string" ? raw.detail : "",
      color: VALID_COLORS.includes(raw.color)
        ? raw.color
        : DEFAULT_SLOT_COLORS[slot],
      source:
        typeof raw.source === "string" && raw.source.length > 0
          ? raw.source
          : "manual",
      createdAt:
        typeof raw.createdAt === "string"
          ? raw.createdAt
          : new Date().toISOString(),
    };
  }

  async _persistNotes() {
    await this._atomicWrite(
      this.notesFile,
      `${JSON.stringify(this._snapshotNotes(), null, 2)}\n`,
    );
  }

  async _persistHistory() {
    await this._atomicWrite(
      this.historyFile,
      `${JSON.stringify(this.history, null, 2)}\n`,
    );
  }

  /**
   * Write via a temp file + rename. On Windows an antivirus or another process
   * can temporarily lock the destination, so we retry with a safe fallback.
   */
  async _atomicWrite(file, text) {
    await fs.mkdir(path.dirname(file), { recursive: true });

    const tempFile = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tempFile, text, "utf8");

    try {
      await fs.rename(tempFile, file);
      return;
    } catch (error) {
      if (!WINDOWS_RENAME_ERRORS.has(error.code)) {
        await fs.rm(tempFile, { force: true }).catch(() => {});
        throw error;
      }
    }

    try {
      await fs.rm(file, { force: true });
      await fs.rename(tempFile, file);
      return;
    } catch {
      // Last resort: write in place so data is not lost. This is only reached
      // on Windows when the destination cannot be atomically replaced.
      try {
        await fs.writeFile(file, text, "utf8");
      } finally {
        await fs.rm(tempFile, { force: true }).catch(() => {});
      }
    }
  }
}
