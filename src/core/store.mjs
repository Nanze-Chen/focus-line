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
  buildCompletedWithAutoPullMessage,
  buildDailyAddedMessage,
  buildDailyCheckedMessage,
  buildDailyHungMessage,
  buildDailyListSummary,
  buildDrawerAddedMessage,
  buildFullReminder,
  buildParkedMessage,
} from "./messages.mjs";

export const MAX_SLOTS = 3;
export const VALID_COLORS = ["cream", "sage", "apricot"];
export const DEFAULT_SLOT_COLORS = { 1: "cream", 2: "sage", 3: "apricot" };

export const DAILY_ROLLOVER_HOUR = 4;
export const DAILY_DATE_LIMIT = 60;

const HISTORY_LIMIT = 100;
const TITLE_MAX = 80;
const DETAIL_MAX = 200;
const REASON_MAX = 120;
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

function toTimestamp(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : Date.now();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : Date.now();
  }
  return Date.now();
}

function formatLocalDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Compute the logical day for a timestamp using the 04:00 local rollover.
 * 00:00 ~ 03:59 local time still belongs to the previous calendar day.
 *
 * @param {Date|string|number} [now]
 * @param {number} [rolloverHour]
 * @returns {string} local `YYYY-MM-DD`
 */
export function getLogicalDateKey(now = new Date(), rolloverHour = DAILY_ROLLOVER_HOUR) {
  const numericHour = Number(rolloverHour);
  const hour = Number.isFinite(numericHour) ? numericHour : DAILY_ROLLOVER_HOUR;
  const shifted = new Date(toTimestamp(now) - hour * 3600_000);
  return formatLocalDateKey(shifted);
}

/**
 * Shift a local date key by whole calendar days. Using the local Date
 * constructor keeps DST transitions from breaking 7-day and streak math.
 *
 * @param {string} dateKey
 * @param {number} deltaDays
 * @returns {string} local `YYYY-MM-DD`
 */
export function shiftDateKey(dateKey, deltaDays = 0) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey));
  if (!match) return String(dateKey);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const numericDelta = Number(deltaDays);
  const delta = Number.isFinite(numericDelta) ? numericDelta : 0;
  return formatLocalDateKey(new Date(year, month - 1, day + delta));
}

function normalizeDateList(value) {
  if (!Array.isArray(value)) return [];
  const unique = new Set();
  for (const entry of value) {
    if (typeof entry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry)) {
      unique.add(entry);
    }
  }
  return [...unique].sort().slice(-DAILY_DATE_LIMIT);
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
    this.drawerFile = path.join(this.dataDir, "drawer.json");
    this.dailyFile = path.join(this.dataDir, "daily.json");

    this.notes = [];
    this.history = [];
    this.drawer = [];
    this.daily = [];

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

  async listDrawer() {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const drawer = this._drawerState();
      return { ok: true, items: drawer.items, count: drawer.count };
    });
  }

  // ---------------------------------------------------------------------------
  // Daily rituals (今日日课)
  // ---------------------------------------------------------------------------

  async listDaily({ now } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      return this._dailySnapshot(getLogicalDateKey(now));
    });
  }

  async addDaily(input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const { title, detail = "", source = "manual", now } =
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

      const item = {
        id: this._newDailyId(),
        title: cleanTitle,
        detail: cleanDetail,
        source: cleanSource,
        createdAt: new Date().toISOString(),
        completedDates: [],
        skippedDates: [],
      };

      this.daily.push(item);

      try {
        await this._persistDaily();
      } catch (error) {
        this.daily = this.daily.filter((candidate) => candidate.id !== item.id);
        throw error;
      }

      const snapshot = this._dailySnapshot(getLogicalDateKey(now));
      const enriched = snapshot.items.find((entry) => entry.id === item.id);
      const { agentMessage, spokenText } = buildDailyAddedMessage({
        item: enriched,
        totalCount: snapshot.totalCount,
      });

      this.emit("daily_updated", snapshot);

      return {
        ok: true,
        status: 201,
        code: "DAILY_ADDED",
        item: enriched,
        daily: snapshot,
        agentMessage,
        spokenText,
      };
    });
  }

  async updateDaily(id, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return invalidInput("更新内容必须是一个对象");
      }

      const index = this._findDailyIndex(id);
      if (index === -1) {
        return this._dailyNotFound(id);
      }

      const current = this.daily[index];
      const next = {
        ...current,
        completedDates: [...current.completedDates],
        skippedDates: [...current.skippedDates],
      };
      const { title, detail, now } = input;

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

      this.daily[index] = next;

      const linkedNotes = this.notes.filter((note) => note.dailyId === id);
      const noteChanged = linkedNotes.length > 0 && (title !== undefined || detail !== undefined);
      for (const note of linkedNotes) {
        if (title !== undefined) note.title = next.title;
        if (detail !== undefined) note.detail = next.detail;
      }

      try {
        await this._persistDaily();
        if (noteChanged) await this._persistNotes();
      } catch (error) {
        this.daily[index] = current;
        throw error;
      }

      if (noteChanged) {
        for (const note of linkedNotes) {
          this.emit("note_updated", {
            note: cloneNote(note),
            state: this._state(),
          });
        }
      }

      const dateKey = getLogicalDateKey(now);
      const snapshot = this._dailySnapshot(dateKey);
      this.emit("daily_updated", snapshot);

      return {
        ok: true,
        status: 200,
        code: "DAILY_UPDATED",
        item: snapshot.items.find((entry) => entry.id === id) || null,
        daily: snapshot,
      };
    });
  }

  async removeDaily(id, { now } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findDailyIndex(id);
      if (index === -1) {
        return this._dailyNotFound(id);
      }

      const [removed] = this.daily.splice(index, 1);
      const linkedNotes = this.notes.filter((note) => note.dailyId === id);
      for (const note of linkedNotes) {
        note.dailyId = null;
      }

      try {
        await this._persistDaily();
        if (linkedNotes.length > 0) await this._persistNotes();
      } catch (error) {
        this.daily.splice(index, 0, removed);
        throw error;
      }

      for (const note of linkedNotes) {
        this.emit("note_updated", {
          note: cloneNote(note),
          state: this._state(),
        });
      }

      const snapshot = this._dailySnapshot(getLogicalDateKey(now));
      this.emit("daily_updated", snapshot);

      return {
        ok: true,
        status: 200,
        code: "DAILY_REMOVED",
        item: {
          ...removed,
          completedDates: [...removed.completedDates],
          skippedDates: [...removed.skippedDates],
        },
        daily: snapshot,
      };
    });
  }

  async checkDaily(id, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};

      const index = this._findDailyIndex(id);
      if (index === -1) {
        return this._dailyNotFound(id);
      }

      const item = this.daily[index];
      const now = source.now;
      const dateKey = getLogicalDateKey(now);
      const completedSet = new Set(item.completedDates);
      const skippedSet = new Set(item.skippedDates);

      let status = source.status;
      if (status === undefined || status === null || status === "") {
        status =
          completedSet.has(dateKey) || skippedSet.has(dateKey) ? "undo" : "done";
      }

      if (!["done", "skip", "undo"].includes(status)) {
        return invalidInput("status 必须是 done、skip 或 undo");
      }

      const previousDaily = this.daily.map((entry) => ({
        ...entry,
        completedDates: [...entry.completedDates],
        skippedDates: [...entry.skippedDates],
      }));
      const previousNotes = this.notes.map(cloneNote);
      const previousHistory = this.history.map((entry) => ({ ...entry }));
      const previousDrawer = this.drawer.map(cloneNote);

      if (status === "done") {
        completedSet.add(dateKey);
        skippedSet.delete(dateKey);
      } else if (status === "skip") {
        skippedSet.add(dateKey);
        completedSet.delete(dateKey);
      } else {
        completedSet.delete(dateKey);
        skippedSet.delete(dateKey);
      }
      item.completedDates = normalizeDateList([...completedSet]);
      item.skippedDates = normalizeDateList([...skippedSet]);

      let hungNote = null;
      let autoPulledNote = null;
      let completedAt = null;

      if (status === "done" || status === "skip") {
        const hungIndex = this.notes.findIndex((note) => note.dailyId === id);
        if (hungIndex !== -1) {
          [hungNote] = this.notes.splice(hungIndex, 1);
          const freedSlot = hungNote.slot;

          if (status === "done") {
            completedAt = new Date().toISOString();
            this.history.push({ ...hungNote, completedAt });
            if (this.history.length > HISTORY_LIMIT) {
              this.history = this.history.slice(-HISTORY_LIMIT);
            }

            if (this.drawer.length > 0) {
              const nextItem = this.drawer.shift();
              autoPulledNote = {
                id: this._newNoteId(),
                slot: freedSlot,
                title: nextItem.title,
                detail: nextItem.detail,
                color: VALID_COLORS.includes(nextItem.color)
                  ? nextItem.color
                  : DEFAULT_SLOT_COLORS[freedSlot],
                source: nextItem.source,
                dailyId: null,
                createdAt: new Date().toISOString(),
              };
              this.notes.push(autoPulledNote);
              this._sortNotes();
            }
          }
        }
      }

      try {
        await this._persistDaily();
        if (hungNote) {
          await this._persistNotes();
          if (status === "done") {
            await this._persistHistory();
            if (autoPulledNote) await this._persistDrawer();
          }
        }
      } catch (error) {
        this.daily = previousDaily;
        this.notes = previousNotes;
        this.history = previousHistory;
        this.drawer = previousDrawer;
        throw error;
      }

      if (hungNote) {
        if (status === "done") {
          this.emit("note_completed", {
            note: { ...hungNote, completedAt },
            ...(autoPulledNote
              ? { autoPulledNote: cloneNote(autoPulledNote) }
              : {}),
            state: this._state(),
          });
          if (autoPulledNote) {
            this.emit("note_added", {
              note: cloneNote(autoPulledNote),
              state: this._state(),
              autoPulled: true,
            });
            this.emit("drawer_updated", this._drawerState());
          }
        } else {
          this.emit("note_removed", {
            note: cloneNote(hungNote),
            state: this._state(),
          });
        }
      }

      const snapshot = this._dailySnapshot(dateKey);
      const enriched = snapshot.items.find((entry) => entry.id === id);
      const { agentMessage, spokenText } = buildDailyCheckedMessage({
        item: enriched,
        status,
        doneCount: snapshot.doneCount,
        skippedCount: snapshot.skippedCount,
        totalCount: snapshot.totalCount,
        pendingCount: snapshot.pendingCount,
        autoPulledNote,
      });

      this.emit("daily_updated", snapshot);

      return {
        ok: true,
        status: 200,
        code: "DAILY_CHECKED",
        item: enriched,
        autoPulledNote: autoPulledNote || null,
        daily: snapshot,
        agentMessage,
        spokenText,
      };
    });
  }

  async hangDaily(id, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};

      const index = this._findDailyIndex(id);
      if (index === -1) {
        return this._dailyNotFound(id);
      }

      const item = this.daily[index];
      const now = source.now;
      const dateKey = getLogicalDateKey(now);

      const existingHungNote = this.notes.find((note) => note.dailyId === id);
      if (existingHungNote) {
        return {
          ok: false,
          status: 409,
          code: "DAILY_ALREADY_HUNG",
          error: "这项日课已经挂在晾衣绳上了。",
          note: cloneNote(existingHungNote),
        };
      }

      const notes = this._snapshotNotes();

      if (notes.length >= MAX_SLOTS) {
        const reminder = buildFullReminder({
          attemptedTask: item.title,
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
          attemptedTask: item.title,
          currentNotes: notes,
          shouldRemindUser: true,
          reminder,
        };

        this.emit("limit_rejected", {
          attemptedTask: item.title,
          source: item.source || "daily",
          currentNotes: notes,
          reminder,
          timestamp: new Date().toISOString(),
        });

        return rejection;
      }

      const usedSlots = new Set(notes.map((note) => note.slot));
      const requestedSlot = normalizeSlot(source.slot);
      const chosenSlot =
        requestedSlot && !usedSlots.has(requestedSlot)
          ? requestedSlot
          : [1, 2, 3].find((candidate) => !usedSlots.has(candidate));

      const note = {
        id: this._newNoteId(),
        slot: chosenSlot,
        title: item.title,
        detail: item.detail,
        color: DEFAULT_SLOT_COLORS[chosenSlot],
        source: item.source || "daily",
        dailyId: item.id,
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
      const snapshot = this._dailySnapshot(dateKey);
      const enriched = snapshot.items.find((entry) => entry.id === id);
      const { agentMessage, spokenText } = buildDailyHungMessage({
        item: enriched,
        note: cloneNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_added", { note: cloneNote(note), state: this._state() });
      this.emit("daily_updated", snapshot);

      return {
        ok: true,
        status: 201,
        code: "DAILY_HUNG",
        item: enriched,
        note: cloneNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
        daily: snapshot,
        agentMessage,
        spokenText,
      };
    });
  }


  async addToDrawer(input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const { title, detail = "", color, source = "manual", reason = "" } =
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

      if (reason !== undefined && reason !== null && typeof reason !== "string") {
        return invalidInput("reason 必须是字符串");
      }
      const cleanReason = typeof reason === "string" ? reason.trim() : "";
      if (cleanReason.length > REASON_MAX) {
        return invalidInput(`reason 最多 ${REASON_MAX} 个字符`);
      }

      const cleanSource =
        typeof source === "string" && source.trim().length > 0
          ? source.trim()
          : "manual";
      const cleanColor = VALID_COLORS.includes(color) ? color : null;

      const item = {
        id: this._newDrawerId(),
        title: cleanTitle,
        detail: cleanDetail,
        color: cleanColor,
        source: cleanSource,
        parkedAt: new Date().toISOString(),
        reason: cleanReason,
      };

      this.drawer.push(item);

      try {
        await this._persistDrawer();
      } catch (error) {
        this.drawer = this.drawer.filter((candidate) => candidate.id !== item.id);
        throw error;
      }

      const drawer = this._drawerState();
      this.emit("drawer_updated", this._drawerState());

      const { agentMessage, spokenText } = buildDrawerAddedMessage({
        item: cloneNote(item),
        drawerCount: drawer.count,
      });

      return {
        ok: true,
        status: 201,
        code: "DRAWER_ADDED",
        item: cloneNote(item),
        drawerCount: drawer.count,
        agentMessage,
        spokenText,
      };
    });
  }

  async updateDrawerItem(id, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return invalidInput("更新内容必须是一个对象");
      }

      const index = this._findDrawerIndex(id);
      if (index === -1) {
        return this._drawerItemNotFound(id);
      }

      const current = this.drawer[index];
      const next = cloneNote(current);
      const { title, detail, color } = input;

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
        if (color !== null && !VALID_COLORS.includes(color)) {
          return invalidInput(`color 必须是以下之一：${VALID_COLORS.join(", ")}`);
        }
        next.color = color === null ? null : color;
      }

      this.drawer[index] = next;

      try {
        await this._persistDrawer();
      } catch (error) {
        this.drawer[index] = current;
        throw error;
      }

      this.emit("drawer_updated", this._drawerState());

      return {
        ok: true,
        status: 200,
        code: "DRAWER_UPDATED",
        item: cloneNote(next),
      };
    });
  }

  async removeDrawerItem(id) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findDrawerIndex(id);
      if (index === -1) {
        return this._drawerItemNotFound(id);
      }

      const [item] = this.drawer.splice(index, 1);

      try {
        await this._persistDrawer();
      } catch (error) {
        this.drawer.splice(index, 0, item);
        throw error;
      }

      const drawer = this._drawerState();
      this.emit("drawer_updated", this._drawerState());

      return {
        ok: true,
        status: 200,
        code: "DRAWER_REMOVED",
        item: cloneNote(item),
        drawerCount: drawer.count,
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

      const { title, detail = "", source = "manual", color, slot, dailyId } =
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
        dailyId:
          typeof dailyId === "string" && dailyId.trim().length > 0
            ? dailyId.trim()
            : null,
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

  async completeNote(idOrSlot, { autoPull = true, now } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const previousNotes = this.notes.map(cloneNote);
      const previousHistory = this.history.map((entry) => ({ ...entry }));
      const previousDrawer = this.drawer.map(cloneNote);
      const previousDaily = this.daily.map((item) => ({
        ...item,
        completedDates: [...item.completedDates],
        skippedDates: [...item.skippedDates],
      }));

      const [note] = this.notes.splice(index, 1);
      const completedAt = new Date().toISOString();
      this.history.push({ ...note, completedAt });
      if (this.history.length > HISTORY_LIMIT) {
        this.history = this.history.slice(-HISTORY_LIMIT);
      }

      const linkedDaily = note.dailyId
        ? this.daily.find((item) => item.id === note.dailyId) || null
        : null;
      if (linkedDaily) {
        const dateKey = getLogicalDateKey(now);
        const completedDates = new Set(linkedDaily.completedDates);
        const skippedDates = new Set(linkedDaily.skippedDates);
        completedDates.add(dateKey);
        skippedDates.delete(dateKey);
        linkedDaily.completedDates = normalizeDateList([...completedDates]);
        linkedDaily.skippedDates = normalizeDateList([...skippedDates]);
      }

      let autoPulledNote = null;
      if (autoPull !== false && this.drawer.length > 0) {
        const nextItem = this.drawer.shift();
        autoPulledNote = {
          id: this._newNoteId(),
          slot: note.slot,
          title: nextItem.title,
          detail: nextItem.detail,
          color: VALID_COLORS.includes(nextItem.color)
            ? nextItem.color
            : DEFAULT_SLOT_COLORS[note.slot],
          source: nextItem.source,
          dailyId: null,
          createdAt: new Date().toISOString(),
        };
        this.notes.push(autoPulledNote);
        this._sortNotes();
      }

      try {
        await this._persistNotes();
        await this._persistHistory();
        if (autoPulledNote) {
          await this._persistDrawer();
        }
        if (linkedDaily) {
          await this._persistDaily();
        }
      } catch (error) {
        this.notes = previousNotes;
        this.history = previousHistory;
        this.drawer = previousDrawer;
        this.daily = previousDaily;
        throw error;
      }

      if (linkedDaily) {
        this.emit("daily_updated", this._dailySnapshot(getLogicalDateKey(now)));
      }

      const state = this._state();
      const drawerCount = this.drawer.length;

      if (autoPulledNote) {
        const { agentMessage, spokenText } = buildCompletedWithAutoPullMessage({
          completedNote: note,
          autoPulledNote,
          drawerCount,
          count: state.count,
          maxSlots: MAX_SLOTS,
          remainingSlots: state.remainingSlots,
        });

        this.emit("note_completed", {
          note: { ...note, completedAt },
          autoPulledNote: cloneNote(autoPulledNote),
          state: this._state(),
        });
        this.emit("note_added", {
          note: cloneNote(autoPulledNote),
          state: this._state(),
          autoPulled: true,
        });
        this.emit("drawer_updated", this._drawerState());

        return {
          ok: true,
          status: 200,
          code: "NOTE_COMPLETED",
          note: cloneNote(note),
          autoPulledNote: cloneNote(autoPulledNote),
          drawerCount,
          count: state.count,
          maxSlots: MAX_SLOTS,
          remainingSlots: state.remainingSlots,
          isFull: state.isFull,
          canAdd: state.canAdd,
          agentMessage,
          spokenText,
        };
      }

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
        autoPulledNote: null,
        drawerCount,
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

  async parkNote(idOrSlot, { reason = "" } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      if (reason !== undefined && reason !== null && typeof reason !== "string") {
        return invalidInput("reason 必须是字符串");
      }
      const cleanReason = typeof reason === "string" ? reason.trim() : "";
      if (cleanReason.length > REASON_MAX) {
        return invalidInput(`reason 最多 ${REASON_MAX} 个字符`);
      }

      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);

      const [note] = this.notes.splice(index, 1);
      const drawerItem = {
        id: this._newDrawerId(),
        title: note.title,
        detail: note.detail,
        color: VALID_COLORS.includes(note.color) ? note.color : null,
        source: note.source,
        parkedAt: new Date().toISOString(),
        reason: cleanReason,
      };
      this.drawer.push(drawerItem);

      try {
        await this._persistNotes();
        await this._persistDrawer();
      } catch (error) {
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      const state = this._state();
      const drawer = this._drawerState();
      const { agentMessage, spokenText } = buildParkedMessage({
        note,
        drawerCount: drawer.count,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_parked", {
        note: cloneNote(note),
        drawerItem: cloneNote(drawerItem),
        state: this._state(),
        drawer: this._drawerState(),
      });
      this.emit("drawer_updated", this._drawerState());

      return {
        ok: true,
        status: 200,
        code: "NOTE_PARKED",
        note: cloneNote(note),
        drawerItem: cloneNote(drawerItem),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        isFull: state.isFull,
        canAdd: state.canAdd,
        drawerCount: drawer.count,
        agentMessage,
        spokenText,
      };
    });
  }

  async pullFromDrawer(id, { slot } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      let index;
      if (id === undefined || id === null || String(id).trim() === "") {
        if (this.drawer.length === 0) {
          return {
            ok: false,
            status: 404,
            code: "DRAWER_EMPTY",
            error: "暂存抽屉里目前没有便签。",
          };
        }
        index = 0;
      } else {
        index = this._findDrawerIndex(id);
        if (index === -1) {
          return this._drawerItemNotFound(id);
        }
      }

      const notes = this._snapshotNotes();

      if (notes.length >= MAX_SLOTS) {
        const item = this.drawer[index];
        const reminder = buildFullReminder({
          attemptedTask: item.title,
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
          attemptedTask: item.title,
          currentNotes: notes,
          shouldRemindUser: true,
          reminder,
        };

        this.emit("limit_rejected", {
          attemptedTask: item.title,
          source: item.source,
          currentNotes: notes,
          reminder,
          timestamp: new Date().toISOString(),
        });

        return rejection;
      }

      const item = this.drawer[index];
      const usedSlots = new Set(notes.map((note) => note.slot));
      const requestedSlot = normalizeSlot(slot);
      const chosenSlot =
        requestedSlot && !usedSlots.has(requestedSlot)
          ? requestedSlot
          : [1, 2, 3].find((candidate) => !usedSlots.has(candidate));

      const chosenColor = VALID_COLORS.includes(item.color)
        ? item.color
        : DEFAULT_SLOT_COLORS[chosenSlot];

      const note = {
        id: this._newNoteId(),
        slot: chosenSlot,
        title: item.title,
        detail: item.detail,
        color: chosenColor,
        source: item.source,
        dailyId: null,
        createdAt: new Date().toISOString(),
      };

      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);

      this.drawer.splice(index, 1);
      this.notes.push(note);
      this._sortNotes();

      try {
        await this._persistDrawer();
        await this._persistNotes();
      } catch (error) {
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      const state = this._state();
      const drawer = this._drawerState();
      const { agentMessage, spokenText } = buildAddedMessage({
        note,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_added", {
        note: cloneNote(note),
        state: this._state(),
        pulledFromDrawer: true,
      });
      this.emit("drawer_updated", this._drawerState());

      return {
        ok: true,
        status: 200,
        code: "DRAWER_PULLED",
        note: cloneNote(note),
        drawerCount: drawer.count,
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

  _drawerItemNotFound(id) {
    return {
      ok: false,
      status: 404,
      code: "DRAWER_ITEM_NOT_FOUND",
      error: `找不到暂存便签：${String(id)}`,
    };
  }

  _dailyNotFound(id) {
    return {
      ok: false,
      status: 404,
      code: "DAILY_NOT_FOUND",
      error: `找不到日课：${String(id)}`,
    };
  }

  _findDailyIndex(id) {
    if (id === undefined || id === null) return -1;
    const text = String(id).trim();
    if (text.length === 0) return -1;
    return this.daily.findIndex((item) => item.id === text);
  }

  _findDrawerIndex(id) {
    if (id === undefined || id === null) return -1;
    const text = String(id).trim();
    if (text.length === 0) return -1;
    return this.drawer.findIndex((item) => item.id === text);
  }

  _newNoteId() {
    let id;
    do {
      id = `note_${randomBytes(4).toString("hex")}`;
    } while (this.notes.some((note) => note.id === id));
    return id;
  }

  _newDrawerId() {
    let id;
    do {
      id = `drawer_${randomBytes(4).toString("hex")}`;
    } while (this.drawer.some((item) => item.id === id));
    return id;
  }

  _newDailyId() {
    let id;
    do {
      id = `daily_${randomBytes(4).toString("hex")}`;
    } while (this.daily.some((item) => item.id === id));
    return id;
  }

  _dailySnapshot(dateKey) {
    const key = dateKey || getLogicalDateKey();
    const items = this.daily.map((item) => this._enrichDailyItem(item, key));
    const totalCount = items.length;
    const doneCount = items.filter((item) => item.todayStatus === "done").length;
    const skippedCount = items.filter(
      (item) => item.todayStatus === "skipped",
    ).length;
    const settledCount = doneCount + skippedCount;
    const pendingCount = Math.max(0, totalCount - settledCount);
    const allSettled = totalCount > 0 && pendingCount === 0;

    const { summaryText, spokenText } = buildDailyListSummary({
      dateKey: key,
      items,
      totalCount,
      doneCount,
      skippedCount,
      pendingCount,
      allSettled,
    });

    return {
      ok: true,
      dateKey: key,
      rolloverHour: DAILY_ROLLOVER_HOUR,
      items,
      totalCount,
      doneCount,
      skippedCount,
      settledCount,
      pendingCount,
      allSettled,
      summaryText,
      spokenText,
    };
  }

  _enrichDailyItem(item, dateKey) {
    const key = dateKey || getLogicalDateKey();
    const completedSet = new Set(item.completedDates);
    const skippedSet = new Set(item.skippedDates);
    const todayStatus = completedSet.has(key)
      ? "done"
      : skippedSet.has(key)
        ? "skipped"
        : "pending";

    const hung = this.notes.find((note) => note.dailyId === item.id) || null;

    const recent7 = [];
    for (let offset = -6; offset <= 0; offset += 1) {
      const day = shiftDateKey(key, offset);
      const status = completedSet.has(day)
        ? "done"
        : skippedSet.has(day)
          ? "skipped"
          : day === key
            ? "pending"
            : "missed";
      recent7.push({ dateKey: day, isToday: day === key, status });
    }

    let streak = 0;
    let cursor = todayStatus === "done" ? key : shiftDateKey(key, -1);
    for (let step = 0; step < DAILY_DATE_LIMIT; step += 1) {
      if (completedSet.has(cursor)) {
        streak += 1;
      } else if (skippedSet.has(cursor)) {
        // A skipped day bridges the streak without incrementing it.
      } else {
        break;
      }
      cursor = shiftDateKey(cursor, -1);
    }

    return {
      ...item,
      todayStatus,
      hungNote: hung ? cloneNote(hung) : null,
      hungSlot: hung ? hung.slot : null,
      streak,
      recent7,
    };
  }

  _drawerState() {
    return {
      items: this.drawer.map(cloneNote),
      count: this.drawer.length,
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

    const [rawNotes, rawHistory, rawDrawer, rawDaily] = await Promise.all([
      this._readArray(this.notesFile, "notes"),
      this._readArray(this.historyFile, "history"),
      this._readArray(this.drawerFile, "drawer"),
      this._readArray(this.dailyFile, "daily"),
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

    const seenDrawerIds = new Set();
    const drawer = [];
    for (const raw of rawDrawer) {
      const item = this._normalizeDrawerItem(raw);
      if (!item) continue;
      if (seenDrawerIds.has(item.id)) {
        item.id = `drawer_${randomBytes(4).toString("hex")}`;
      }
      seenDrawerIds.add(item.id);
      drawer.push(item);
    }
    this.drawer = drawer;

    const seenDailyIds = new Set();
    const daily = [];
    for (const raw of rawDaily) {
      const item = this._normalizeDailyItem(raw);
      if (!item) continue;
      if (seenDailyIds.has(item.id)) {
        item.id = `daily_${randomBytes(4).toString("hex")}`;
      }
      seenDailyIds.add(item.id);
      daily.push(item);
    }
    this.daily = daily;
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
      dailyId:
        typeof raw.dailyId === "string" && raw.dailyId ? raw.dailyId : null,
      createdAt:
        typeof raw.createdAt === "string"
          ? raw.createdAt
          : new Date().toISOString(),
    };
  }

  _normalizeDailyItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    return {
      id:
        typeof raw.id === "string" && raw.id.length > 0
          ? raw.id
          : `daily_${randomBytes(4).toString("hex")}`,
      title: raw.title.trim().slice(0, TITLE_MAX),
      detail:
        typeof raw.detail === "string"
          ? raw.detail.trim().slice(0, DETAIL_MAX)
          : "",
      source:
        typeof raw.source === "string" && raw.source.length > 0
          ? raw.source
          : "manual",
      createdAt:
        typeof raw.createdAt === "string"
          ? raw.createdAt
          : new Date().toISOString(),
      completedDates: normalizeDateList(raw.completedDates),
      skippedDates: normalizeDateList(raw.skippedDates),
    };
  }

  _normalizeDrawerItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    return {
      id:
        typeof raw.id === "string" && raw.id.length > 0
          ? raw.id
          : `drawer_${randomBytes(4).toString("hex")}`,
      title: raw.title.trim(),
      detail:
        typeof raw.detail === "string" ? raw.detail.trim().slice(0, DETAIL_MAX) : "",
      color: VALID_COLORS.includes(raw.color) ? raw.color : null,
      source:
        typeof raw.source === "string" && raw.source.length > 0
          ? raw.source
          : "manual",
      parkedAt:
        typeof raw.parkedAt === "string"
          ? raw.parkedAt
          : new Date().toISOString(),
      reason:
        typeof raw.reason === "string"
          ? raw.reason.trim().slice(0, REASON_MAX)
          : "",
    };
  }

  async _persistNotes() {
    await this._atomicWrite(
      this.notesFile,
      `${JSON.stringify(this._snapshotNotes(), null, 2)}\n`,
    );
  }

  async _persistDrawer() {
    await this._atomicWrite(
      this.drawerFile,
      `${JSON.stringify(this._drawerState().items, null, 2)}\n`,
    );
  }

  async _persistHistory() {
    await this._atomicWrite(
      this.historyFile,
      `${JSON.stringify(this.history, null, 2)}\n`,
    );
  }

  async _persistDaily() {
    await this._atomicWrite(
      this.dailyFile,
      `${JSON.stringify(this.daily, null, 2)}\n`,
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
