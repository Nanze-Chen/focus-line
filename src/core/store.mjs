/**
 * Focus-Line persistence core.
 *
 * The store enforces the one rule the whole product is built around:
 * the clothesline can never hold more than three active notes.
 *
 * All mutations run through an internal promise-chain mutex, so even a burst
 * of concurrent addNote() calls is serialized and can never exceed MAX_SLOTS.
 */

import { AsyncLocalStorage } from "node:async_hooks";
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
  buildDrawerCompletedMessage,
  buildDrawerUncompletedMessage,
  buildFullReminder,
  buildNoteSlicedMessage,
  buildParkedMessage,
  buildProjectBaysFullReminder,
  buildProjectSlicedMessage,
} from "./messages.mjs";

export const VALID_AUTO_PULL_MODES = ["off", "same-project", "any"];

export function normalizeAutoPullMode(raw, defaultMode = "any") {
  if (raw === undefined) {
    return { valid: true, mode: defaultMode };
  }
  if (raw === true || raw === "any") {
    return { valid: true, mode: "any" };
  }
  if (raw === false || raw === "off") {
    return { valid: true, mode: "off" };
  }
  if (raw === "same-project") {
    return { valid: true, mode: "same-project" };
  }
  return {
    valid: false,
    error: `autoPull 必须是 boolean 或以下之一：${VALID_AUTO_PULL_MODES.join(", ")}`,
  };
}

export const MAX_SLOTS = 3;
export const MAX_PROJECT_BAYS = 4;
export const MAX_PROJECT_POCKETS = 12;
export const POCKET_TITLE_MAX = 36;
export const RESONANCE_TOKEN_MAX = 16;
export const VALID_RESONANCE_ROLES = ["feeds", "awaits"];
export const VALID_COLORS = ["cream", "sage", "apricot"];
export const DEFAULT_SLOT_COLORS = { 1: "cream", 2: "sage", 3: "apricot" };

export const SINGLE_CHAR_PRESETS = new Set(["甲", "乙", "丙", "丁"]);

export const DAILY_ROLLOVER_HOUR = 4;
export const DAILY_DATE_LIMIT = 60;
export const SNAPSHOT_SCHEMA = "focus-line.snapshot/v1";

const HISTORY_LIMIT = 100;
const TITLE_MAX = 80;
const DETAIL_MAX = 200;
const REASON_MAX = 120;
const PROJECT_TITLE_MAX = 60;
const PROJECT_STEP_MAX = 80;
const MAX_PROJECT_STEPS = 12;
const PROJECT_COLOR_CYCLE = ["sage", "apricot", "cream"];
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

function conflict(code, error) {
  return { ok: false, status: 409, code, error };
}

function staleNote() {
  return conflict("STALE_NOTE", "这张便签刚被修改，请核对最新内容后重试。");
}

function nextEditTime(item) {
  const previous = Date.parse(item.updatedAt);
  return new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
}

// "Today" follows the local calendar, not a fixed 24h period or the daily ritual rollover.
function nextMidnight() {
  const date = new Date();
  date.setHours(24, 0, 0, 0);
  return date.toISOString();
}

// Omit inactive fields to preserve the shape of old records. A clear is still
// stamped in fieldAt so offline merges can distinguish it from a stale edit.
export function taskPreferences(raw, inDrawer) {
  const fields = {};
  if (typeof raw.nextTaskId === "string" && raw.nextTaskId.trim()) {
    fields.nextTaskId = raw.nextTaskId.trim();
  }
  if (inDrawer && typeof raw.deferredUntil === "string" && Number.isFinite(Date.parse(raw.deferredUntil))) {
    fields.deferredUntil = new Date(raw.deferredUntil).toISOString();
  }
  if (inDrawer && raw.waitingForAgent === true) fields.waitingForAgent = true;
  return fields;
}

function normalizeProjectId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizePocketId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function cleanResonanceToken(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^[#〔\[\]〕\s]+/u, "")
    .replace(/[#〔\[\]〕\s]+$/u, "")
    .trim();
}

export function parseResonanceInput(raw) {
  if (raw === undefined) {
    return { provided: false, valid: true, value: undefined };
  }
  if (raw === null || raw === "") {
    return { provided: true, valid: true, value: null };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      provided: true,
      valid: false,
      error: "resonance 必须是 { token, role } 对象或 null",
    };
  }
  if (raw.token === null || raw.token === "") {
    return { provided: true, valid: true, value: null };
  }
  if (typeof raw.token !== "string") {
    return {
      provided: true,
      valid: false,
      error: "resonance 必须是 { token, role } 对象或 null",
    };
  }
  const token = cleanResonanceToken(raw.token);
  if (token.length < 1 || token.length > RESONANCE_TOKEN_MAX) {
    return {
      provided: true,
      valid: false,
      error: `resonance.token 必须是 1..${RESONANCE_TOKEN_MAX} 个字符`,
    };
  }
  const role = raw.role === undefined ? "feeds" : raw.role;
  if (!VALID_RESONANCE_ROLES.includes(role)) {
    return {
      provided: true,
      valid: false,
      error: `resonance.role 必须是以下之一：${VALID_RESONANCE_ROLES.join(", ")}`,
    };
  }
  return { provided: true, valid: true, value: { token, role } };
}

function normalizeLoadedResonance(raw) {
  const parsed = parseResonanceInput(raw);
  if (!parsed.valid || !parsed.value) return null;
  return { token: parsed.value.token, role: parsed.value.role };
}

function normalizeLoadedFieldAt(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  let hasAny = false;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string" && Number.isFinite(Date.parse(val))) {
      out[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function stampFields(entity, fields, nowIso) {
  entity.updatedAt = nowIso;
  if (!Array.isArray(fields) || fields.length === 0) return entity;
  const nextFieldAt = entity.fieldAt ? { ...entity.fieldAt } : {};
  for (const field of fields) {
    nextFieldAt[field] = nowIso;
  }
  entity.fieldAt = nextFieldAt;
  return entity;
}

function normalizePockets(rawPockets) {
  if (!Array.isArray(rawPockets)) return [];
  const pockets = [];
  const seenIds = new Set();
  for (const raw of rawPockets) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const id = normalizePocketId(raw.id);
    if (!id || seenIds.has(id)) continue;
    if (typeof raw.title !== "string") continue;
    const title = raw.title.trim().slice(0, POCKET_TITLE_MAX);
    if (title.length === 0) continue;
    seenIds.add(id);
    const createdAt =
      typeof raw.createdAt === "string"
        ? raw.createdAt
        : new Date().toISOString();
    const pocket = {
      id,
      title,
      createdAt,
      updatedAt:
        typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
    };
    const fieldAt = normalizeLoadedFieldAt(raw.fieldAt);
    if (fieldAt) pocket.fieldAt = fieldAt;
    pockets.push(pocket);
    if (pockets.length >= MAX_PROJECT_POCKETS) break;
  }
  return pockets;
}

function cloneProject(project) {
  const cloned = {
    ...project,
    pockets: Array.isArray(project.pockets)
      ? project.pockets.map((pocket) => ({
          ...pocket,
          ...(pocket.fieldAt ? { fieldAt: { ...pocket.fieldAt } } : {}),
        }))
      : [],
  };
  if (project.fieldAt) {
    cloned.fieldAt = { ...project.fieldAt };
  }
  return cloned;
}

/**
 * Normalize the flexible step list accepted by sliceNote / sliceProject.
 * Elements may be plain strings or `{ title, detail }` objects. Empty
 * entries are filtered out before the 1..12 step validation runs.
 *
 * @param {unknown} rawSteps
 * @returns {Array<{ title: string, detail: string }> | null}
 */
function normalizeSliceSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return null;

  const steps = [];
  for (const raw of rawSteps) {
    let title = "";
    let detail = "";
    let pocketId;
    let pocketTitle;
    let resonance;

    if (typeof raw === "string") {
      title = raw.trim();
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (typeof raw.title !== "string") return null;
      title = raw.title.trim();
      if (raw.detail !== undefined && raw.detail !== null) {
        if (typeof raw.detail !== "string") return null;
        detail = raw.detail.trim();
      }

      if (raw.pocketId !== undefined && raw.pocketId !== null) {
        if (typeof raw.pocketId !== "string") return null;
        const cleanPocketId = raw.pocketId.trim();
        pocketId = cleanPocketId.length > 0 ? cleanPocketId : null;
      } else if (raw.pocketId === null) {
        pocketId = null;
      }

      if (raw.pocketTitle !== undefined && raw.pocketTitle !== null) {
        if (typeof raw.pocketTitle !== "string") return null;
        const cleanPocketTitle = raw.pocketTitle.trim();
        if (cleanPocketTitle.length > POCKET_TITLE_MAX) return null;
        pocketTitle =
          cleanPocketTitle.length > 0 ? cleanPocketTitle : undefined;
      }

      if (raw.resonance !== undefined) {
        const parsedResonance = parseResonanceInput(raw.resonance);
        if (!parsedResonance.valid) return null;
        resonance = parsedResonance.value;
      }
    } else {
      return null;
    }

    if (title.length === 0) continue;
    if (title.length > PROJECT_STEP_MAX) return null;
    if (detail.length > DETAIL_MAX) return null;

    steps.push({ title, detail, pocketId, pocketTitle, resonance });
  }

  if (steps.length === 0 || steps.length > MAX_PROJECT_STEPS) return null;
  return steps;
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
  const cloned = {
    ...note,
    resonance: note.resonance ? { ...note.resonance } : null,
  };
  if (note.fieldAt) {
    cloned.fieldAt = { ...note.fieldAt };
  }
  return cloned;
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
    this.projectsFile = path.join(this.dataDir, "projects.json");

    this.notes = [];
    this.history = [];
    this.drawer = [];
    this.daily = [];
    this.projects = [];
    this._drawerUndoBuffer = new Map();
    this._applyingRemoteSync = false;
    this._lockStorage = new AsyncLocalStorage();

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
  // Project dividers (长期主线隔板)
  // ---------------------------------------------------------------------------

  async listProjects({ includeArchived = false } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      return this._projectListState(includeArchived === true);
    });
  }

  async addProject(input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      const { title, color } = source;
      const cleanSource =
        typeof source.source === "string" && source.source.trim().length > 0
          ? source.source.trim()
          : "manual";

      if (typeof title !== "string") {
        return invalidInput("title 必须是非空字符串");
      }
      const cleanTitle = title.trim();
      if (cleanTitle.length === 0) {
        return invalidInput("title 不能为空");
      }
      if (cleanTitle.length > PROJECT_TITLE_MAX) {
        return invalidInput(`title 最多 ${PROJECT_TITLE_MAX} 个字符`);
      }

      // Reusing an existing active project always succeeds, even at 4/4.
      const existing =
        this._findActiveProjectByTitle(cleanTitle) || null;
      if (existing) {
        return {
          ok: true,
          status: 200,
          code: "PROJECT_EXISTS",
          project: this._enrichProject(existing),
          projects: this._projectListState(false),
        };
      }

      if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
        return this._rejectProjectBaysFull(cleanTitle, cleanSource);
      }

      const activeCount = this.projects.filter(
        (project) => project.status === "active",
      ).length;
      const chosenColor = VALID_COLORS.includes(color)
        ? color
        : PROJECT_COLOR_CYCLE[activeCount % PROJECT_COLOR_CYCLE.length];

      const nowIso = new Date().toISOString();
      const project = {
        id: this._newProjectId(),
        title: cleanTitle,
        color: chosenColor,
        status: "active",
        createdAt: nowIso,
        updatedAt: nowIso,
        archivedAt: null,
        pockets: [],
      };

      this.projects.push(project);

      try {
        await this._persistProjects();
      } catch (error) {
        this.projects = this.projects.filter(
          (candidate) => candidate.id !== project.id,
        );
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));

      return {
        ok: true,
        status: 201,
        code: "PROJECT_ADDED",
        project: this._enrichProject(project),
        projects: this._projectListState(false),
      };
    });
  }

  async updateProject(id, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return invalidInput("更新内容必须是一个对象");
      }

      const index = this._findProjectIndex(id);
      if (index === -1) {
        return this._projectNotFound(id);
      }

      const current = this.projects[index];
      const next = cloneProject(current);
      const { title, color, status } = input;
      const nowIso = new Date().toISOString();
      const changedFields = [];

      if (title !== undefined) {
        if (typeof title !== "string") {
          return invalidInput("title 必须是字符串");
        }
        const cleanTitle = title.trim();
        if (cleanTitle.length === 0) {
          return invalidInput("title 不能为空");
        }
        if (cleanTitle.length > PROJECT_TITLE_MAX) {
          return invalidInput(`title 最多 ${PROJECT_TITLE_MAX} 个字符`);
        }
        next.title = cleanTitle;
        changedFields.push("title");
      }

      if (color !== undefined) {
        if (!VALID_COLORS.includes(color)) {
          return invalidInput(`color 必须是以下之一：${VALID_COLORS.join(", ")}`);
        }
        next.color = color;
        changedFields.push("color");
      }

      if (status !== undefined) {
        if (!["active", "archived"].includes(status)) {
          return invalidInput("status 必须是 active 或 archived");
        }
        next.status = status;
        next.archivedAt = status === "archived" ? nowIso : null;
        changedFields.push("status", "archivedAt");
      }

      stampFields(next, changedFields, nowIso);

      if (current.status !== "active" && next.status === "active") {
        if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
          return this._rejectProjectBaysFull(next.title, "manual");
        }
      }

      const colorChanged = color !== undefined && color !== current.color;
      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);
      const touchedNotes = colorChanged
        ? this.notes.filter((note) => note.projectId === current.id)
        : [];
      const touchedDrawer = colorChanged
        ? this.drawer.filter((item) => item.projectId === current.id)
        : [];

      for (const note of touchedNotes) note.color = next.color;
      for (const item of touchedDrawer) item.color = next.color;
      this.projects[index] = next;

      try {
        await this._persistProjects();
        if (touchedNotes.length > 0) await this._persistNotes();
        if (touchedDrawer.length > 0) await this._persistDrawer();
      } catch (error) {
        this.projects[index] = current;
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));
      for (const note of touchedNotes) {
        this.emit("note_updated", {
          note: this._enrichNote(note),
          state: this._state(),
        });
      }
      if (touchedDrawer.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }

      return {
        ok: true,
        status: 200,
        code: "PROJECT_UPDATED",
        project: this._enrichProject(next),
        projects: this._projectListState(false),
      };
    });
  }

  async archiveProject(id) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findProjectIndex(id);
      if (index === -1) {
        return this._projectNotFound(id);
      }

      const current = this.projects[index];
      const nowIso = new Date().toISOString();
      const next = stampFields(
        {
          ...cloneProject(current),
          status: "archived",
          archivedAt: nowIso,
        },
        ["status", "archivedAt"],
        nowIso,
      );
      this.projects[index] = next;

      try {
        await this._persistProjects();
      } catch (error) {
        this.projects[index] = current;
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));

      return {
        ok: true,
        status: 200,
        code: "PROJECT_ARCHIVED",
        project: this._enrichProject(next),
        projects: this._projectListState(false),
      };
    });
  }

  async removeProject(id) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findProjectIndex(id);
      if (index === -1) {
        return this._projectNotFound(id);
      }

      const [removed] = this.projects.splice(index, 1);
      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);
      const touchedNotes = this.notes.filter(
        (note) => note.projectId === removed.id,
      );
      const touchedDrawer = this.drawer.filter(
        (item) => item.projectId === removed.id,
      );

      for (const note of touchedNotes) {
        note.projectId = null;
        note.pocketId = null;
      }
      for (const item of touchedDrawer) {
        item.projectId = null;
        item.pocketId = null;
      }

      try {
        await this._persistProjects();
        if (touchedNotes.length > 0) await this._persistNotes();
        if (touchedDrawer.length > 0) await this._persistDrawer();
      } catch (error) {
        this.projects.splice(index, 0, removed);
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));
      if (touchedDrawer.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }
      for (const note of touchedNotes) {
        this.emit("note_updated", {
          note: this._enrichNote(note),
          state: this._state(),
        });
      }

      return {
        ok: true,
        status: 200,
        code: "PROJECT_REMOVED",
        project: { ...removed },
        projects: this._projectListState(false),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Sub-branch card pockets (并行牌袋)
  // ---------------------------------------------------------------------------

  async addPocket(projectId, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findProjectIndex(projectId);
      if (index === -1) {
        return this._projectNotFound(projectId);
      }
      const project = this.projects[index];
      if (!Array.isArray(project.pockets)) project.pockets = [];

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      if (typeof source.title !== "string") {
        return invalidInput("title 必须是非空字符串");
      }
      const cleanTitle = source.title.trim();
      if (cleanTitle.length === 0) {
        return invalidInput("title 不能为空");
      }
      if (cleanTitle.length > POCKET_TITLE_MAX) {
        return invalidInput(`title 最多 ${POCKET_TITLE_MAX} 个字符`);
      }

      const existing = project.pockets.find(
        (pocket) => pocket.title.toLowerCase() === cleanTitle.toLowerCase(),
      );
      if (existing) {
        return {
          ok: true,
          status: 200,
          code: "POCKET_EXISTS",
          pocket: this._enrichPocket(project, existing),
          project: this._enrichProject(project),
          projects: this._projectListState(false),
        };
      }

      if (project.pockets.length >= MAX_PROJECT_POCKETS) {
        return {
          ok: false,
          status: 409,
          code: "PROJECT_POCKETS_FULL",
          error: `单个主线木格最多容纳 ${MAX_PROJECT_POCKETS} 个并行牌袋，请先合并或拆去不再使用的牌袋。`,
        };
      }

      const nowIso = new Date().toISOString();
      const pocket = {
        id: this._newPocketId(),
        title: cleanTitle,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      project.pockets.push(pocket);
      project.updatedAt = nowIso;

      try {
        await this._persistProjects();
      } catch (error) {
        project.pockets = project.pockets.filter(
          (candidate) => candidate.id !== pocket.id,
        );
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));

      return {
        ok: true,
        status: 201,
        code: "POCKET_ADDED",
        pocket: this._enrichPocket(project, pocket),
        project: this._enrichProject(project),
        projects: this._projectListState(false),
      };
    });
  }

  async updatePocket(projectId, pocketId, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findProjectIndex(projectId);
      if (index === -1) {
        return this._projectNotFound(projectId);
      }
      const project = this.projects[index];
      if (!Array.isArray(project.pockets)) project.pockets = [];

      const pocketIndex = project.pockets.findIndex(
        (pocket) => pocket.id === normalizePocketId(pocketId),
      );
      if (pocketIndex === -1) {
        return this._pocketNotFound(pocketId);
      }

      const current = project.pockets[pocketIndex];
      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      if (typeof source.title !== "string") {
        return invalidInput("title 必须是非空字符串");
      }
      const cleanTitle = source.title.trim();
      if (cleanTitle.length === 0) {
        return invalidInput("title 不能为空");
      }
      if (cleanTitle.length > POCKET_TITLE_MAX) {
        return invalidInput(`title 最多 ${POCKET_TITLE_MAX} 个字符`);
      }

      const duplicate = project.pockets.find(
        (pocket) =>
          pocket.id !== current.id &&
          pocket.title.toLowerCase() === cleanTitle.toLowerCase(),
      );
      if (duplicate) {
        return invalidInput(`牌袋「${cleanTitle}」已经存在`);
      }

      const nowIso = new Date().toISOString();
      const nextPocket = stampFields(
        { ...current, title: cleanTitle },
        ["title"],
        nowIso,
      );
      project.pockets[pocketIndex] = nextPocket;
      project.updatedAt = nowIso;

      const touchedDrawer = this.drawer.filter(
        (item) => item.pocketId === current.id,
      );
      const touchedNotes = this.notes.filter(
        (note) => note.pocketId === current.id,
      );

      try {
        await this._persistProjects();
      } catch (error) {
        project.pockets[pocketIndex] = current;
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));
      if (touchedDrawer.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }
      for (const note of touchedNotes) {
        this.emit("note_updated", {
          note: this._enrichNote(note),
          state: this._state(),
        });
      }

      return {
        ok: true,
        status: 200,
        code: "POCKET_UPDATED",
        pocket: this._enrichPocket(project, nextPocket),
        project: this._enrichProject(project),
        projects: this._projectListState(false),
      };
    });
  }

  async removePocket(projectId, pocketId) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findProjectIndex(projectId);
      if (index === -1) {
        return this._projectNotFound(projectId);
      }
      const project = this.projects[index];
      if (!Array.isArray(project.pockets)) project.pockets = [];

      const pocketIndex = project.pockets.findIndex(
        (pocket) => pocket.id === normalizePocketId(pocketId),
      );
      if (pocketIndex === -1) {
        return this._pocketNotFound(pocketId);
      }

      const [removed] = project.pockets.splice(pocketIndex, 1);
      const touchedNotes = this.notes.filter(
        (note) => note.pocketId === removed.id,
      );
      const touchedDrawer = this.drawer.filter(
        (item) => item.pocketId === removed.id,
      );
      // Removing a pocket is a placement edit too. A drag that started
      // before this change must not restore a stale assignment.
      const affected = [...touchedNotes, ...touchedDrawer];
      const originals = affected.map(entry => ({ ...entry }));
      for (const entry of affected) {
        entry.pocketId = null;
        stampFields(entry, ["pocketId"], nextEditTime(entry));
      }

      try {
        await this._persistProjects();
        if (touchedNotes.length > 0) await this._persistNotes();
        if (touchedDrawer.length > 0) await this._persistDrawer();
      } catch (error) {
        project.pockets.splice(pocketIndex, 0, removed);
        affected.forEach((entry, i) => {
          if (!Object.hasOwn(originals[i], "fieldAt")) delete entry.fieldAt;
          Object.assign(entry, originals[i]);
        });
        throw error;
      }

      this.emit("projects_updated", this._projectListState(false));
      if (touchedDrawer.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }
      for (const note of touchedNotes) {
        this.emit("note_updated", {
          note: this._enrichNote(note),
          state: this._state(),
        });
      }

      return {
        ok: true,
        status: 200,
        code: "POCKET_REMOVED",
        pocket: { ...removed },
        project: this._enrichProject(project),
        projects: this._projectListState(false),
      };
    });
  }

  async sliceNote(idOrSlot, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};

      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const targetNote = this.notes[index];
      if (source.expectedUpdatedAt !== undefined && source.expectedUpdatedAt !== targetNote.updatedAt) {
        return staleNote();
      }
      const steps = normalizeSliceSteps(source.steps);
      if (!steps) {
        return invalidInput(
          `steps 必须是 1..${MAX_PROJECT_STEPS} 个非空步骤，每个步骤最多 ${PROJECT_STEP_MAX} 个字符`,
        );
      }

      const originalTitle = targetNote.title;
      const requestedTitle =
        typeof source.projectTitle === "string" &&
        source.projectTitle.trim().length > 0
          ? source.projectTitle.trim().slice(0, PROJECT_TITLE_MAX)
          : null;
      const requestedColor = VALID_COLORS.includes(source.color)
        ? source.color
        : null;

      const previousProjects = this.projects.map(cloneProject);
      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);

      let project = null;
      const existingProject = targetNote.projectId
        ? this.projects.find(
            (candidate) =>
              candidate.id === targetNote.projectId &&
              candidate.status === "active",
          ) || null
        : null;
      const keepsExistingProject =
        existingProject !== null &&
        (requestedTitle === null ||
          requestedTitle.toLowerCase() === existingProject.title.toLowerCase());

      if (keepsExistingProject) {
        project = existingProject;
        if (requestedColor && project.color !== requestedColor) {
          project.color = requestedColor;
        }
      } else {
        const resolvedProjectTitle =
          requestedTitle || originalTitle.slice(0, PROJECT_TITLE_MAX);
        project = this._findActiveProjectByTitle(resolvedProjectTitle);

        if (!project) {
          if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
            return this._rejectProjectBaysFull(
              resolvedProjectTitle,
              targetNote.source || "manual",
            );
          }
          const activeCount = this.projects.filter(
            (candidate) => candidate.status === "active",
          ).length;
          const chosenColor =
            requestedColor ||
            (VALID_COLORS.includes(targetNote.color)
              ? targetNote.color
              : PROJECT_COLOR_CYCLE[activeCount % PROJECT_COLOR_CYCLE.length]);
          project = {
            id: this._newProjectId(),
            title: resolvedProjectTitle,
            color: chosenColor,
            status: "active",
            createdAt: new Date().toISOString(),
            archivedAt: null,
            pockets: [],
          };
          this.projects.push(project);
        } else if (requestedColor && project.color !== requestedColor) {
          project.color = requestedColor;
        }
      }

      const stepPockets = this._resolveSliceStepPockets(project, steps, source);
      if (!stepPockets.ok) {
        this.projects = previousProjects;
        return stepPockets;
      }
      const resolvedSteps = stepPockets.steps;

      const nowIso = nextEditTime(targetNote);
      const firstStep = resolvedSteps[0];
      const activeNote = stampFields(
        {
          ...targetNote,
          taskId: targetNote.taskId || targetNote.id,
          title: firstStep.title,
          detail: firstStep.detail,
          color: project.color,
          projectId: project.id,
          pocketId: firstStep.pocketId || null,
          resonance: firstStep.resonance
            ? { ...firstStep.resonance }
            : targetNote.resonance
              ? { ...targetNote.resonance }
              : null,
          dailyId: null,
          createdAt: nowIso,
        },
        ["title", "detail", "color", "projectId", "pocketId", "resonance"],
        nowIso,
      );
      this.notes[index] = activeNote;

      const queuedItems = [];
      for (const step of resolvedSteps.slice(1)) {
        const itemId = this._newDrawerId();
        const item = {
          id: itemId,
          taskId: itemId,
          title: step.title,
          detail: step.detail,
          color: project.color,
          projectId: project.id,
          pocketId: step.pocketId || null,
          resonance: step.resonance ? { ...step.resonance } : null,
          source: targetNote.source || "manual",
          parkedAt: nowIso,
          updatedAt: nowIso,
          reason: "",
        };
        this.drawer.push(item);
        queuedItems.push(item);
      }

      try {
        await this._persistProjects();
        await this._persistNotes();
        if (queuedItems.length > 0) await this._persistDrawer();
      } catch (error) {
        this.projects = previousProjects;
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      const enrichedProject = this._enrichProject(project);
      const enrichedActiveNote = this._enrichNote(activeNote);

      this.emit("note_updated", {
        note: enrichedActiveNote,
        state: this._state(),
      });
      if (queuedItems.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }
      this.emit("projects_updated", this._projectListState(false));

      const { agentMessage, spokenText } = buildNoteSlicedMessage({
        originalTitle,
        project: enrichedProject,
        activeNote: enrichedActiveNote,
        queuedCount: queuedItems.length,
      });

      return {
        ok: true,
        status: 200,
        code: "NOTE_SLICED",
        project: enrichedProject,
        activeNote: enrichedActiveNote,
        queuedItems: queuedItems.map((item) => this._enrichDrawerItem(item)),
        drawerCount: this.drawer.length,
        agentMessage,
        spokenText,
      };
    });
  }

  async sliceProject(input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};

      const steps = normalizeSliceSteps(source.steps);
      if (!steps) {
        return invalidInput(
          `steps 必须是 1..${MAX_PROJECT_STEPS} 个非空步骤，每个步骤最多 ${PROJECT_STEP_MAX} 个字符`,
        );
      }

      const projectId = normalizeProjectId(source.projectId);
      const requestedTitle =
        typeof source.projectTitle === "string" &&
        source.projectTitle.trim().length > 0
          ? source.projectTitle.trim().slice(0, PROJECT_TITLE_MAX)
          : null;
      const requestedColor = VALID_COLORS.includes(source.color)
        ? source.color
        : null;
      const sourceName =
        typeof source.source === "string" && source.source.trim().length > 0
          ? source.source.trim()
          : "manual";

      const previousProjects = this.projects.map(cloneProject);
      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);

      let project = null;
      if (projectId) {
        project =
          this.projects.find((candidate) => candidate.id === projectId) || null;
        if (!project) {
          return this._projectNotFound(projectId);
        }
        if (project.status !== "active") {
          if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
            return this._rejectProjectBaysFull(project.title, sourceName);
          }
          project.status = "active";
          project.archivedAt = null;
        }
        if (requestedColor && project.color !== requestedColor) {
          project.color = requestedColor;
        }
      } else {
        if (!requestedTitle) {
          return invalidInput("projectTitle 或 projectId 至少需要一个");
        }
        project = this._findActiveProjectByTitle(requestedTitle);
        if (!project) {
          if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
            return this._rejectProjectBaysFull(requestedTitle, sourceName);
          }
          const activeCount = this.projects.filter(
            (candidate) => candidate.status === "active",
          ).length;
          project = {
            id: this._newProjectId(),
            title: requestedTitle,
            color:
              requestedColor ||
              PROJECT_COLOR_CYCLE[activeCount % PROJECT_COLOR_CYCLE.length],
            status: "active",
            createdAt: new Date().toISOString(),
            archivedAt: null,
            pockets: [],
          };
          this.projects.push(project);
        } else if (requestedColor && project.color !== requestedColor) {
          project.color = requestedColor;
        }
      }

      const stepPockets = this._resolveSliceStepPockets(project, steps, source);
      if (!stepPockets.ok) {
        this.projects = previousProjects;
        return stepPockets;
      }
      const resolvedSteps = stepPockets.steps;

      const hangFirst = source.hangFirst !== false;
      const nowIso = new Date().toISOString();

      const makeDrawerItem = (step) => {
        const itemId = this._newDrawerId();
        return {
          id: itemId,
          taskId: itemId,
          title: step.title,
          detail: step.detail,
          color: project.color,
          projectId: project.id,
          pocketId: step.pocketId || null,
          resonance: step.resonance ? { ...step.resonance } : null,
          source: sourceName,
          parkedAt: nowIso,
          updatedAt: nowIso,
          reason: "",
        };
      };

      let hungNote = null;
      const queuedItems = [];

      if (hangFirst && this.notes.length < MAX_SLOTS) {
        const usedSlots = new Set(this.notes.map((note) => note.slot));
        const requestedSlot = normalizeSlot(source.slot);
        const chosenSlot =
          requestedSlot && !usedSlots.has(requestedSlot)
            ? requestedSlot
            : [1, 2, 3].find((candidate) => !usedSlots.has(candidate));

        const noteId = this._newNoteId();
        hungNote = {
          id: noteId,
          taskId: noteId,
          slot: chosenSlot,
          title: resolvedSteps[0].title,
          detail: resolvedSteps[0].detail,
          color: project.color,
          source: sourceName,
          dailyId: null,
          projectId: project.id,
          pocketId: resolvedSteps[0].pocketId || null,
          resonance: resolvedSteps[0].resonance
            ? { ...resolvedSteps[0].resonance }
            : null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.notes.push(hungNote);
        this._sortNotes();

        for (const step of resolvedSteps.slice(1)) {
          const item = makeDrawerItem(step);
          this.drawer.push(item);
          queuedItems.push(item);
        }
      } else {
        for (const step of resolvedSteps) {
          const item = makeDrawerItem(step);
          this.drawer.push(item);
          queuedItems.push(item);
        }
      }

      const clotheslineFull = this.notes.length >= MAX_SLOTS;

      try {
        await this._persistProjects();
        await this._persistDrawer();
        if (hungNote) await this._persistNotes();
      } catch (error) {
        this.projects = previousProjects;
        this.notes = previousNotes;
        this.drawer = previousDrawer;
        throw error;
      }

      const enrichedProject = this._enrichProject(project);
      const enrichedHungNote = hungNote ? this._enrichNote(hungNote) : null;

      this.emit("projects_updated", this._projectListState(false));
      this.emit("drawer_updated", this._drawerState());
      if (enrichedHungNote) {
        this.emit("note_added", {
          note: enrichedHungNote,
          state: this._state(),
        });
      }

      const { agentMessage, spokenText } = buildProjectSlicedMessage({
        project: enrichedProject,
        hungNote: enrichedHungNote,
        queuedCount: queuedItems.length,
        clotheslineFull,
      });

      return {
        ok: true,
        status: 201,
        code: "PROJECT_SLICED",
        project: enrichedProject,
        hungNote: enrichedHungNote,
        queuedItems: queuedItems.map((item) => this._enrichDrawerItem(item)),
        clotheslineFull,
        count: this.notes.length,
        drawerCount: this.drawer.length,
        agentMessage,
        spokenText,
      };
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

      const nowIso = new Date().toISOString();
      const item = {
        id: this._newDailyId(),
        title: cleanTitle,
        detail: cleanDetail,
        source: cleanSource,
        createdAt: nowIso,
        updatedAt: nowIso,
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

      const nowIso = new Date().toISOString();
      const changedFields = [];
      if (title !== undefined) changedFields.push("title");
      if (detail !== undefined) changedFields.push("detail");
      stampFields(next, changedFields, nowIso);

      this.daily[index] = next;

      const linkedNotes = this.notes.filter((note) => note.dailyId === id);
      const noteChanged = linkedNotes.length > 0 && (title !== undefined || detail !== undefined);
      for (const note of linkedNotes) {
        if (title !== undefined) note.title = next.title;
        if (detail !== undefined) note.detail = next.detail;
        stampFields(note, changedFields, nowIso);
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

      const parsedAutoPull = normalizeAutoPullMode(source.autoPull, "off");
      if (!parsedAutoPull.valid) {
        return invalidInput(parsedAutoPull.error);
      }
      const autoPullMode = parsedAutoPull.mode;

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
      item.updatedAt = new Date().toISOString();

      let hungNote = null;
      let autoPulledNote = null;
      let completedAt = null;
      let suggestions = [];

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

            const nextIndex = this._pickAutoPullDrawerIndex({
              mode: autoPullMode,
              completedNote: hungNote,
              unlockedIds: new Set(),
            });
            if (nextIndex !== -1) {
              const [nextItem] = this.drawer.splice(nextIndex, 1);
              autoPulledNote = this._drawerItemToNote(nextItem, freedSlot);
              this.notes.push(autoPulledNote);
              this._sortNotes();
            } else {
              suggestions = this._buildNextSuggestions({
                completedNote: hungNote,
                unlockedIds: new Set(),
                limit: 3,
              });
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
        autoPulledNote: autoPulledNote ? this._enrichNote(autoPulledNote) : null,
        suggestions,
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

      const nowIso = new Date().toISOString();
      const noteId = this._newNoteId();
      const note = {
        id: noteId,
        taskId: noteId,
        slot: chosenSlot,
        title: item.title,
        detail: item.detail,
        color: DEFAULT_SLOT_COLORS[chosenSlot],
        source: item.source || "daily",
        dailyId: item.id,
        createdAt: nowIso,
        updatedAt: nowIso,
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

      const {
        title,
        detail = "",
        color,
        source = "manual",
        reason = "",
        projectId,
        pocketId,
        pocketTitle,
        resonance,
      } = input && typeof input === "object" && !Array.isArray(input)
        ? input
        : {};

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
      const requestedProjectId = normalizeProjectId(projectId);
      const project = requestedProjectId
        ? this.projects.find(
            (candidate) => candidate.id === requestedProjectId,
          ) || null
        : null;

      if (
        pocketId !== undefined &&
        pocketId !== null &&
        typeof pocketId !== "string"
      ) {
        return invalidInput("pocketId 必须是字符串或 null");
      }
      if (
        pocketTitle !== undefined &&
        pocketTitle !== null &&
        typeof pocketTitle !== "string"
      ) {
        return invalidInput("pocketTitle 必须是字符串或 null");
      }

      const pocketRequested =
        (typeof pocketId === "string" && pocketId.trim().length > 0) ||
        (typeof pocketTitle === "string" && pocketTitle.trim().length > 0);
      if (!project && pocketRequested) {
        return requestedProjectId
          ? this._projectNotFound(projectId)
          : invalidInput("指定牌袋时必须先归属一条主线项目");
      }

      const parsedResonance = parseResonanceInput(resonance);
      if (!parsedResonance.valid) {
        return invalidInput(parsedResonance.error);
      }

      let pocketResolution = { ok: true, pocketId: null, pocketCreated: false };
      if (project) {
        pocketResolution = this._resolvePocketInLock(project, {
          pocketId,
          pocketTitle,
        });
        if (!pocketResolution.ok) return pocketResolution;
      }

      const cleanProjectId = project ? project.id : null;
      const cleanColor = VALID_COLORS.includes(color)
        ? color
        : project && VALID_COLORS.includes(project.color)
          ? project.color
          : null;

      const nowIso = new Date().toISOString();
      const itemId = this._newDrawerId();
      const item = {
        id: itemId,
        taskId: itemId,
        title: cleanTitle,
        detail: cleanDetail,
        color: cleanColor,
        projectId: cleanProjectId,
        pocketId: pocketResolution.pocketId || null,
        resonance: parsedResonance.value ?? null,
        source: cleanSource,
        parkedAt: nowIso,
        updatedAt: nowIso,
        reason: cleanReason,
      };

      this.drawer.push(item);

      try {
        if (pocketResolution.pocketCreated) {
          await this._persistProjects();
        }
        await this._persistDrawer();
      } catch (error) {
        this.drawer = this.drawer.filter((candidate) => candidate.id !== item.id);
        if (pocketResolution.pocketCreated && project) {
          project.pockets = project.pockets.filter(
            (pocket) => pocket.id !== pocketResolution.pocketId,
          );
        }
        throw error;
      }

      const drawer = this._drawerState();
      this.emit("drawer_updated", drawer);
      if (cleanProjectId || pocketResolution.pocketCreated) {
        this.emit("projects_updated", this._projectListState(false));
      }

      const enrichedItem = this._enrichDrawerItem(item);
      const { agentMessage, spokenText } = buildDrawerAddedMessage({
        item: cloneNote(item),
        drawerCount: drawer.count,
      });

      return {
        ok: true,
        status: 201,
        code: "DRAWER_ADDED",
        item: enrichedItem,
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
      if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== current.updatedAt) {
        return staleNote();
      }
      const next = cloneNote(current);
      if (input.deferToday !== undefined && typeof input.deferToday !== "boolean") {
        return invalidInput("deferToday 必须是布尔值");
      }
      if (input.waitingForAgent !== undefined && typeof input.waitingForAgent !== "boolean") {
        return invalidInput("waitingForAgent 必须是布尔值");
      }
      const { title, detail, color, projectId } = input;

      if (input.resonance !== undefined) {
        const parsedResonance = parseResonanceInput(input.resonance);
        if (!parsedResonance.valid) {
          return invalidInput(parsedResonance.error);
        }
        next.resonance = parsedResonance.value ?? null;
      }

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

      if (projectId !== undefined) {
        if (projectId === null || projectId === "") {
          next.projectId = null;
        } else if (typeof projectId === "string") {
          const cleanProjectId = projectId.trim();
          if (cleanProjectId.length === 0) {
            next.projectId = null;
          } else {
            const project =
              this.projects.find(
                (candidate) => candidate.id === cleanProjectId,
              ) || null;
            if (!project) {
              return this._projectNotFound(projectId);
            }
            next.projectId = project.id;
            if (color === undefined) next.color = project.color;
          }
        } else {
          return invalidInput("projectId 必须是字符串或 null");
        }
      }

      const projectChanged =
        (next.projectId ?? null) !== (current.projectId ?? null);

      if (projectChanged) {
        next.pocketId = null;
      }

      let pocketCreated = false;
      let projectForPocket = null;
      if (input.pocketId !== undefined || input.pocketTitle !== undefined) {
        projectForPocket = next.projectId
          ? this.projects.find(
              (candidate) => candidate.id === next.projectId,
            ) || null
          : null;
        const pocketResolution = this._resolvePocketInLock(projectForPocket, {
          pocketId: input.pocketId,
          pocketTitle: input.pocketTitle,
        });
        if (!pocketResolution.ok) return pocketResolution;
        next.pocketId = pocketResolution.pocketId || null;
        pocketCreated = pocketResolution.pocketCreated;
      }

      const pocketChanged =
        (next.pocketId ?? null) !== (current.pocketId ?? null);

      const nowIso = nextEditTime(current);
      const changedFields = [];
      if (input.deferToday !== undefined) {
        if (input.deferToday) next.deferredUntil = nextMidnight();
        else delete next.deferredUntil;
        changedFields.push("deferredUntil");
      }
      if (input.waitingForAgent !== undefined) {
        if (input.waitingForAgent) next.waitingForAgent = true;
        else delete next.waitingForAgent;
        changedFields.push("waitingForAgent");
      }
      if (title !== undefined) changedFields.push("title");
      if (detail !== undefined) changedFields.push("detail");
      if (color !== undefined || projectChanged) changedFields.push("color");
      if (input.resonance !== undefined) changedFields.push("resonance");
      if (projectChanged) changedFields.push("projectId");
      if (pocketChanged || projectChanged) changedFields.push("pocketId");
      stampFields(next, changedFields, nowIso);

      this.drawer[index] = next;

      try {
        if (pocketCreated) await this._persistProjects();
        await this._persistDrawer();
      } catch (error) {
        this.drawer[index] = current;
        if (pocketCreated && projectForPocket) {
          projectForPocket.pockets = projectForPocket.pockets.filter(
            (pocket) => pocket.id !== next.pocketId,
          );
        }
        throw error;
      }

      this.emit("drawer_updated", this._drawerState());
      if (projectChanged || pocketChanged || pocketCreated) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "DRAWER_UPDATED",
        item: this._enrichDrawerItem(next),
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
      if (item.projectId) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "DRAWER_REMOVED",
        item: this._enrichDrawerItem(item),
        drawerCount: drawer.count,
      };
    });
  }

  async completeDrawerItem(id) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const index = this._findDrawerIndex(id);
      if (index === -1) {
        return this._drawerItemNotFound(id);
      }

      const previousDrawer = this.drawer.map(cloneNote);
      const previousHistory = this.history.map(cloneNote);

      const waitingBeforeIds = new Set(
        this.drawer
          .filter((candidate) => this._isWaitingResonance(candidate))
          .map((candidate) => candidate.id),
      );

      const [item] = this.drawer.splice(index, 1);
      const completedAt = new Date().toISOString();
      const historyEntry = {
        ...cloneNote(item),
        slot: null,
        completedFrom: "drawer",
        completedAt,
      };
      this.history.push(historyEntry);
      if (this.history.length > HISTORY_LIMIT) {
        this.history = this.history.slice(-HISTORY_LIMIT);
      }

      const unlockedDrawerItems = this.drawer.filter(
        (candidate) =>
          waitingBeforeIds.has(candidate.id) &&
          this._computeResonanceMeta(candidate)?.status === "unlocked",
      );
      const unlockedItems = unlockedDrawerItems.map((candidate) =>
        this._enrichDrawerItem(candidate),
      );

      let exhaustedProject = null;
      const completedProject = item.projectId
        ? this.projects.find((candidate) => candidate.id === item.projectId) ||
          null
        : null;
      if (completedProject && completedProject.status === "active") {
        const projectDrawerCount = this.drawer.filter(
          (candidate) => candidate.projectId === completedProject.id,
        ).length;
        const projectActiveNoteCount = this.notes.filter(
          (candidate) => candidate.projectId === completedProject.id,
        ).length;
        if (projectDrawerCount === 0 && projectActiveNoteCount === 0) {
          exhaustedProject = {
            id: completedProject.id,
            title: completedProject.title,
            color: completedProject.color,
          };
        }
      }

      try {
        await this._persistDrawer();
        await this._persistHistory();
      } catch (error) {
        this.drawer = previousDrawer;
        this.history = previousHistory;
        throw error;
      }

      this._drawerUndoBuffer.set(item.id, {
        item: cloneNote(item),
        index,
        completedAt,
      });
      if (this._drawerUndoBuffer.size > 32) {
        const oldestKey = this._drawerUndoBuffer.keys().next().value;
        if (oldestKey) this._drawerUndoBuffer.delete(oldestKey);
      }

      const drawer = this._drawerState();
      const state = this._state();
      const enrichedCompleted = {
        ...this._enrichDrawerItem(item),
        completedFrom: "drawer",
        completedAt,
      };
      const { agentMessage, spokenText } = buildDrawerCompletedMessage({
        item: enrichedCompleted,
        drawerCount: drawer.count,
        exhaustedProject,
        unlockedItems,
      });

      this.emit("drawer_completed", {
        item: enrichedCompleted,
        originalIndex: index,
        unlockedItems,
        exhaustedProject,
        drawer,
        state,
      });
      this.emit("drawer_updated", drawer);
      if (item.projectId || unlockedItems.length > 0) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "DRAWER_COMPLETED",
        item: enrichedCompleted,
        originalIndex: index,
        unlockedItems,
        exhaustedProject,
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

  async uncompleteDrawerItem(id) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const cleanId = id === undefined || id === null ? "" : String(id).trim();
      if (!cleanId) {
        return invalidInput("id 必须是非空字符串");
      }

      const existingIdx = this._findDrawerIndex(cleanId);
      if (existingIdx !== -1) {
        const drawer = this._drawerState();
        const existingItem = this._enrichDrawerItem(this.drawer[existingIdx]);
        const { agentMessage, spokenText } = buildDrawerUncompletedMessage({
          item: existingItem,
          drawerCount: drawer.count,
        });
        return {
          ok: true,
          status: 200,
          code: "DRAWER_UNCOMPLETED",
          item: existingItem,
          restoredIndex: existingIdx,
          drawerCount: drawer.count,
          agentMessage,
          spokenText,
        };
      }

      let historyIndex = -1;
      for (let cursor = this.history.length - 1; cursor >= 0; cursor -= 1) {
        if (this.history[cursor] && this.history[cursor].id === cleanId) {
          historyIndex = cursor;
          break;
        }
      }

      const buffered = this._drawerUndoBuffer.get(cleanId) || null;
      if (historyIndex === -1 && !buffered) {
        return {
          ok: false,
          status: 404,
          code: "DRAWER_UNDO_NOT_FOUND",
          error: `找不到可撤销的木匣完成记录：${cleanId}`,
        };
      }

      const previousDrawer = this.drawer.map(cloneNote);
      const previousHistory = this.history.map(cloneNote);

      const removedHistory =
        historyIndex !== -1 ? this.history.splice(historyIndex, 1)[0] : null;
      const sourceEntry = buffered ? buffered.item : removedHistory;
      const nowIso = new Date().toISOString();
      const restoredItem = this._normalizeDrawerItem({
        id: cleanId,
        taskId: sourceEntry.taskId || cleanId,
        title: sourceEntry.title,
        detail: sourceEntry.detail || "",
        color: sourceEntry.color ?? null,
        projectId: sourceEntry.projectId ?? null,
        pocketId: sourceEntry.pocketId ?? null,
        resonance: sourceEntry.resonance ?? null,
        source: sourceEntry.source || "manual",
        parkedAt:
          sourceEntry.parkedAt ||
          sourceEntry.createdAt ||
          nowIso,
        updatedAt: nowIso,
        reason: sourceEntry.reason || "",
        fieldAt: sourceEntry.fieldAt,
        ...taskPreferences(sourceEntry, true),
      });

      if (
        restoredItem.projectId &&
        !this.projects.some((project) => project.id === restoredItem.projectId)
      ) {
        restoredItem.projectId = null;
        restoredItem.pocketId = null;
      }
      this._sanitizePocketRefs([restoredItem]);

      const desiredIndex =
        buffered && Number.isInteger(buffered.index)
          ? buffered.index
          : this.drawer.length;
      const insertAt = Math.max(0, Math.min(desiredIndex, this.drawer.length));
      this.drawer.splice(insertAt, 0, restoredItem);

      try {
        await this._persistDrawer();
        if (removedHistory) {
          await this._persistHistory();
        }
      } catch (error) {
        this.drawer = previousDrawer;
        this.history = previousHistory;
        throw error;
      }

      this._drawerUndoBuffer.delete(cleanId);

      const drawer = this._drawerState();
      const enrichedRestored = this._enrichDrawerItem(restoredItem);
      const { agentMessage, spokenText } = buildDrawerUncompletedMessage({
        item: enrichedRestored,
        drawerCount: drawer.count,
      });

      this.emit("drawer_uncompleted", {
        item: enrichedRestored,
        restoredIndex: insertAt,
        drawer,
      });
      this.emit("drawer_updated", drawer);
      if (restoredItem.projectId || restoredItem.resonance) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "DRAWER_UNCOMPLETED",
        item: enrichedRestored,
        restoredIndex: insertAt,
        drawerCount: drawer.count,
        agentMessage,
        spokenText,
      };
    });
  }

  async suggestNext({
    projectId = null,
    pocketId = null,
    unlockedIds = [],
    limit = 3,
  } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      const parsedLimit = Number.parseInt(limit, 10);
      const safeLimit =
        Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 12)
          : 3;
      const unlockedSet = new Set(
        Array.isArray(unlockedIds)
          ? unlockedIds
              .filter((entry) => typeof entry === "string")
              .map((entry) => entry.trim())
              .filter(Boolean)
          : [],
      );
      const completedNote =
        projectId || pocketId
          ? {
              projectId: normalizeProjectId(projectId),
              pocketId: normalizePocketId(pocketId),
            }
          : null;
      return {
        ok: true,
        suggestions: this._buildNextSuggestions({
          completedNote,
          unlockedIds: unlockedSet,
          limit: safeLimit,
        }),
        drawerCount: this.drawer.length,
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

      const {
        title,
        detail = "",
        source = "manual",
        color,
        slot,
        dailyId,
        projectId,
        pocketId,
        pocketTitle,
        resonance,
      } = input && typeof input === "object" && !Array.isArray(input)
        ? input
        : {};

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

      const requestedProjectId = normalizeProjectId(projectId);
      const project = requestedProjectId
        ? this.projects.find(
            (candidate) => candidate.id === requestedProjectId,
          ) || null
        : null;

      if (
        pocketId !== undefined &&
        pocketId !== null &&
        typeof pocketId !== "string"
      ) {
        return invalidInput("pocketId 必须是字符串或 null");
      }
      if (
        pocketTitle !== undefined &&
        pocketTitle !== null &&
        typeof pocketTitle !== "string"
      ) {
        return invalidInput("pocketTitle 必须是字符串或 null");
      }

      const pocketRequested =
        (typeof pocketId === "string" && pocketId.trim().length > 0) ||
        (typeof pocketTitle === "string" && pocketTitle.trim().length > 0);
      if (!project && pocketRequested) {
        return requestedProjectId
          ? this._projectNotFound(projectId)
          : invalidInput("指定牌袋时必须先归属一条主线项目");
      }

      const parsedResonance = parseResonanceInput(resonance);
      if (!parsedResonance.valid) {
        return invalidInput(parsedResonance.error);
      }

      let pocketResolution = { ok: true, pocketId: null, pocketCreated: false };
      if (project) {
        pocketResolution = this._resolvePocketInLock(project, {
          pocketId,
          pocketTitle,
        });
        if (!pocketResolution.ok) return pocketResolution;
      }

      const chosenColor = VALID_COLORS.includes(color)
        ? color
        : project && VALID_COLORS.includes(project.color)
          ? project.color
          : DEFAULT_SLOT_COLORS[chosenSlot];

      let id;
      do {
        id = `note_${randomBytes(4).toString("hex")}`;
      } while (this.notes.some((note) => note.id === id));

      const nowIso = new Date().toISOString();
      const note = {
        id,
        taskId: id,
        slot: chosenSlot,
        title: cleanTitle,
        detail: cleanDetail,
        color: chosenColor,
        source: cleanSource,
        dailyId:
          typeof dailyId === "string" && dailyId.trim().length > 0
            ? dailyId.trim()
            : null,
        projectId: project ? project.id : null,
        pocketId: pocketResolution.pocketId || null,
        resonance: parsedResonance.value ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.notes.push(note);
      this._sortNotes();

      try {
        if (pocketResolution.pocketCreated) {
          await this._persistProjects();
        }
        await this._persistNotes();
      } catch (error) {
        this.notes = this.notes.filter((candidate) => candidate.id !== note.id);
        if (pocketResolution.pocketCreated && project) {
          project.pockets = project.pockets.filter(
            (pocket) => pocket.id !== pocketResolution.pocketId,
          );
        }
        throw error;
      }

      const state = this._state();
      if (note.projectId || pocketResolution.pocketCreated) {
        this.emit("projects_updated", this._projectListState(false));
      }
      const enrichedNote = this._enrichNote(note);
      const { agentMessage, spokenText } = buildAddedMessage({
        note: enrichedNote,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_added", { note: enrichedNote, state: this._state() });

      return {
        ok: true,
        status: 201,
        code: "NOTE_ADDED",
        note: enrichedNote,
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
      return index === -1 ? null : this._enrichNote(this.notes[index]);
    });
  }

  async completeNote(idOrSlot, input = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const source =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      const parsedAutoPull = normalizeAutoPullMode(source.autoPull, "any");
      if (!parsedAutoPull.valid) {
        return invalidInput(parsedAutoPull.error);
      }
      const autoPullMode = parsedAutoPull.mode;
      const now = source.now;

      const index = this._findIndex(idOrSlot);
      if (index === -1) {
        return this._notFound(idOrSlot);
      }

      const previousNotes = this.notes.map(cloneNote);
      const previousHistory = this.history.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);
      const previousDaily = this.daily.map((item) => ({
        ...item,
        completedDates: [...item.completedDates],
        skippedDates: [...item.skippedDates],
      }));

      const waitingBeforeIds = new Set(
        this.drawer
          .filter((item) => this._isWaitingResonance(item))
          .map((item) => item.id),
      );

      const [note] = this.notes.splice(index, 1);
      const completedAt = new Date().toISOString();
      this.history.push({ ...cloneNote(note), completedAt });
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

      const unlockedDrawerItems = this.drawer.filter(
        (item) =>
          waitingBeforeIds.has(item.id) &&
          this._computeResonanceMeta(item)?.status === "unlocked",
      );
      const unlockedIds = new Set(unlockedDrawerItems.map((item) => item.id));

      let autoPulledNote = null;
      const nextIndex = this._pickAutoPullDrawerIndex({
        mode: autoPullMode,
        completedNote: note,
        unlockedIds,
      });
      if (nextIndex !== -1) {
        const [nextItem] = this.drawer.splice(nextIndex, 1);
        autoPulledNote = this._drawerItemToNote(nextItem, note.slot);
        this.notes.push(autoPulledNote);
        this._sortNotes();
      }

      const suggestions = autoPulledNote
        ? []
        : this._buildNextSuggestions({
            completedNote: note,
            unlockedIds,
            limit: 3,
          });

      const unlockedItems = unlockedDrawerItems.map((item) =>
        this._enrichDrawerItem(item),
      );

      let exhaustedProject = null;
      const completedProject = note.projectId
        ? this.projects.find(
            (candidate) => candidate.id === note.projectId,
          ) || null
        : null;
      if (completedProject && completedProject.status === "active") {
        const projectDrawerCount = this.drawer.filter(
          (item) => item.projectId === completedProject.id,
        ).length;
        const projectActiveNoteCount = this.notes.filter(
          (candidate) => candidate.projectId === completedProject.id,
        ).length;
        if (projectDrawerCount === 0 && projectActiveNoteCount === 0) {
          exhaustedProject = {
            id: completedProject.id,
            title: completedProject.title,
            color: completedProject.color,
          };
        }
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
      if (note.projectId || (autoPulledNote && autoPulledNote.projectId)) {
        this.emit("projects_updated", this._projectListState(false));
      }

      const state = this._state();
      const drawerCount = this.drawer.length;

      if (autoPulledNote) {
        const enrichedAutoPulledNote = this._enrichNote(autoPulledNote);
        const { agentMessage, spokenText } = buildCompletedWithAutoPullMessage({
          completedNote: this._enrichNote(note),
          autoPulledNote: enrichedAutoPulledNote,
          drawerCount,
          count: state.count,
          maxSlots: MAX_SLOTS,
          remainingSlots: state.remainingSlots,
          exhaustedProject,
          unlockedItems,
        });

        this.emit("note_completed", {
          note: { ...this._enrichNote(note), completedAt },
          autoPulledNote: enrichedAutoPulledNote,
          suggestions,
          unlockedItems,
          exhaustedProject,
          state: this._state(),
        });
        this.emit("note_added", {
          note: enrichedAutoPulledNote,
          state: this._state(),
          autoPulled: true,
        });
        this.emit("drawer_updated", this._drawerState());

        return {
          ok: true,
          status: 200,
          code: "NOTE_COMPLETED",
          note: this._enrichNote(note),
          autoPulledNote: enrichedAutoPulledNote,
          suggestions,
          unlockedItems,
          exhaustedProject,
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

      if (unlockedDrawerItems.length > 0) {
        this.emit("drawer_updated", this._drawerState());
      }

      const { agentMessage, spokenText } = buildCompletedMessage({
        note: this._enrichNote(note),
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
        exhaustedProject,
        unlockedItems,
      });

      this.emit("note_completed", {
        note: { ...this._enrichNote(note), completedAt },
        suggestions,
        unlockedItems,
        exhaustedProject,
        state: this._state(),
      });

      return {
        ok: true,
        status: 200,
        code: "NOTE_COMPLETED",
        note: this._enrichNote(note),
        autoPulledNote: null,
        suggestions,
        unlockedItems,
        exhaustedProject,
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

  async parkNote(idOrSlot, {
    reason = "", deferToday = false, waitingForAgent = false, expectedUpdatedAt,
  } = {}) {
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

      if (typeof deferToday !== "boolean" || typeof waitingForAgent !== "boolean") {
        return invalidInput("deferToday 与 waitingForAgent 必须是布尔值");
      }
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== this.notes[index].updatedAt) {
        return staleNote();
      }
      if ((deferToday || waitingForAgent) && this.notes[index].dailyId) {
        return invalidInput("请在日课中选择今日跳过，保留日课关联。");
      }

      const previousNotes = this.notes.map(cloneNote);
      const previousDrawer = this.drawer.map(cloneNote);

      const [note] = this.notes.splice(index, 1);
      const nowIso = nextEditTime(note);
      const drawerItem = {
        ...taskPreferences(note, false),
        ...(deferToday ? { deferredUntil: nextMidnight() } : {}),
        ...(waitingForAgent ? { waitingForAgent: true } : {}),
        id: this._newDrawerId(),
        taskId: note.taskId || note.id,
        title: note.title,
        detail: note.detail,
        color: VALID_COLORS.includes(note.color) ? note.color : null,
        projectId: note.projectId || null,
        pocketId: note.pocketId || null,
        resonance: note.resonance ? { ...note.resonance } : null,
        source: note.source,
        createdAt: note.createdAt || nowIso,
        parkedAt: nowIso,
        updatedAt: nowIso,
        fieldAt: stampFields(
          { fieldAt: note.fieldAt ? { ...note.fieldAt } : undefined },
          [
            "placement",
            ...(cleanReason ? ["reason"] : []),
            ...(deferToday ? ["deferredUntil"] : []),
            ...(waitingForAgent ? ["waitingForAgent"] : []),
          ],
          nowIso,
        ).fieldAt,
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
      const enrichedNote = this._enrichNote(note);
      const enrichedDrawerItem = this._enrichDrawerItem(drawerItem);
      const { agentMessage, spokenText } = buildParkedMessage({
        note: enrichedNote,
        drawerCount: drawer.count,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_parked", {
        note: enrichedNote,
        drawerItem: enrichedDrawerItem,
        state: this._state(),
        drawer: this._drawerState(),
      });
      this.emit("drawer_updated", this._drawerState());
      if (note.projectId) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "NOTE_PARKED",
        note: enrichedNote,
        drawerItem: enrichedDrawerItem,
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
        index = this.drawer.findIndex((item) => this._canOffer(item));
        if (index === -1) {
          return conflict("NO_READY_ITEM", "没有可以自动挂上的便签。");
        }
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
      if (this._reservedByOther(item)) {
        return conflict("NEXT_RESERVED", "已预选为下一张，请先取消预选。");
      }
      const usedSlots = new Set(notes.map((note) => note.slot));
      const requestedSlot = normalizeSlot(slot);
      const chosenSlot =
        requestedSlot && !usedSlots.has(requestedSlot)
          ? requestedSlot
          : [1, 2, 3].find((candidate) => !usedSlots.has(candidate));

      const note = this._drawerItemToNote(item, chosenSlot);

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
      const enrichedNote = this._enrichNote(note);
      const { agentMessage, spokenText } = buildAddedMessage({
        note: enrichedNote,
        count: state.count,
        maxSlots: MAX_SLOTS,
        remainingSlots: state.remainingSlots,
      });

      this.emit("note_added", {
        note: enrichedNote,
        state: this._state(),
        pulledFromDrawer: true,
      });
      this.emit("drawer_updated", this._drawerState());
      if (note.projectId) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "DRAWER_PULLED",
        note: enrichedNote,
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
      const enrichedNote = this._enrichNote(note);
      this.emit("note_removed", { note: enrichedNote, state: this._state() });
      if (note.projectId) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "NOTE_REMOVED",
        note: enrichedNote,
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
      if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== current.updatedAt) {
        return staleNote();
      }
      const next = cloneNote(current);
      if (input.nextTaskId === null) {
        delete next.nextTaskId;
      } else if (input.nextTaskId !== undefined) {
        if (typeof input.nextTaskId !== "string" || !input.nextTaskId.trim()) {
          return invalidInput("nextTaskId 必须是有效任务编号或 null");
        }
        const taskId = input.nextTaskId.trim();
        const candidate = this.drawer.find((item) => (item.taskId || item.id) === taskId);
        if (candidate && this._reservedByOther(candidate, current)) {
          return conflict("NEXT_RESERVED", "这一步已被其他便签预选。");
        }
        if (!candidate || !this._canOffer(candidate, current)) {
          return conflict("NEXT_UNAVAILABLE", "这一步已不在纸匣或暂时无法执行，请重新选择。");
        }
        next.nextTaskId = taskId;
      }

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

      if (input.resonance !== undefined) {
        const parsedResonance = parseResonanceInput(input.resonance);
        if (!parsedResonance.valid) {
          return invalidInput(parsedResonance.error);
        }
        next.resonance = parsedResonance.value ?? null;
      }

      let resolvedProject = null;
      let projectCreated = false;

      // Case A: join (or create & join) a project by title.
      if (
        typeof input.projectTitle === "string" &&
        input.projectTitle.trim().length > 0
      ) {
        const cleanProjTitle = input.projectTitle.trim();
        if (cleanProjTitle.length > PROJECT_TITLE_MAX) {
          return invalidInput(`projectTitle 最多 ${PROJECT_TITLE_MAX} 个字符`);
        }

        resolvedProject = this._findActiveProjectByTitle(cleanProjTitle);
        if (!resolvedProject) {
          if (this._enrichedActiveProjects().length >= MAX_PROJECT_BAYS) {
            return this._rejectProjectBaysFull(
              cleanProjTitle,
              current.source || "manual",
            );
          }
          resolvedProject = {
            id: this._newProjectId(),
            title: cleanProjTitle,
            color: VALID_COLORS.includes(color) ? color : current.color,
            status: "active",
            createdAt: new Date().toISOString(),
            archivedAt: null,
            pockets: [],
          };
          this.projects.push(resolvedProject);
          projectCreated = true;
        }

        next.projectId = resolvedProject.id;
        if (color === undefined) next.color = resolvedProject.color;
      } else if (input.projectId !== undefined) {
        // Case B: join by id, or detach back to 散笺 with null / "".
        if (input.projectId === null || input.projectId === "") {
          next.projectId = null;
        } else if (typeof input.projectId === "string") {
          const cleanProjectId = input.projectId.trim();
          if (cleanProjectId.length === 0) {
            next.projectId = null;
          } else {
            resolvedProject =
              this.projects.find(
                (candidate) => candidate.id === cleanProjectId,
              ) || null;
            if (!resolvedProject) {
              return this._projectNotFound(input.projectId);
            }
            next.projectId = resolvedProject.id;
            if (color === undefined) next.color = resolvedProject.color;
          }
        } else {
          return invalidInput("projectId 必须是字符串或 null");
        }
      }

      const projectChanged =
        projectCreated ||
        (next.projectId ?? null) !== (current.projectId ?? null);

      if (projectChanged) {
        next.pocketId = null;
      }

      let pocketCreated = false;
      let projectForPocket = null;
      if (input.pocketId !== undefined || input.pocketTitle !== undefined) {
        projectForPocket = next.projectId
          ? this.projects.find(
              (candidate) => candidate.id === next.projectId,
            ) || null
          : null;
        const pocketResolution = this._resolvePocketInLock(projectForPocket, {
          pocketId: input.pocketId,
          pocketTitle: input.pocketTitle,
        });
        if (!pocketResolution.ok) {
          if (projectCreated && resolvedProject) {
            this.projects = this.projects.filter(
              (candidate) => candidate.id !== resolvedProject.id,
            );
          }
          return pocketResolution;
        }
        next.pocketId = pocketResolution.pocketId || null;
        pocketCreated = pocketResolution.pocketCreated;
      }

      const pocketChanged =
        (next.pocketId ?? null) !== (current.pocketId ?? null);

      const nowIso = nextEditTime(current);
      const changedFields = [];
      if (input.nextTaskId !== undefined) changedFields.push("nextTaskId");
      if (title !== undefined) changedFields.push("title");
      if (detail !== undefined) changedFields.push("detail");
      if (color !== undefined || projectChanged) changedFields.push("color");
      if (input.resonance !== undefined) changedFields.push("resonance");
      if (projectChanged) changedFields.push("projectId");
      if (pocketChanged || projectChanged) changedFields.push("pocketId");
      stampFields(next, changedFields, nowIso);

      this.notes[index] = next;
      this._sortNotes();

      try {
        await this._persistNotes();
        if (projectCreated || pocketCreated) await this._persistProjects();
      } catch (error) {
        this.notes[index] = current;
        this._sortNotes();
        if (projectCreated && resolvedProject) {
          this.projects = this.projects.filter(
            (candidate) => candidate.id !== resolvedProject.id,
          );
        }
        if (pocketCreated && projectForPocket) {
          projectForPocket.pockets = projectForPocket.pockets.filter(
            (pocket) => pocket.id !== next.pocketId,
          );
        }
        throw error;
      }

      const enrichedNext = this._enrichNote(next);
      this.emit("note_updated", { note: enrichedNext, state: this._state() });

      if (projectChanged || pocketChanged || pocketCreated) {
        this.emit("projects_updated", this._projectListState(false));
      }

      return {
        ok: true,
        status: 200,
        code: "NOTE_UPDATED",
        note: enrichedNext,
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

  async exportSnapshot({
    note = "",
    historyLimit = 20,
    app = null,
    uiState = null,
  } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      if (note !== undefined && note !== null && typeof note !== "string") {
        return invalidInput("note 必须是字符串");
      }
      const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";

      const parsedLimit = Number.parseInt(historyLimit, 10);
      const safeHistoryLimit =
        Number.isFinite(parsedLimit) && parsedLimit >= 0
          ? Math.min(parsedLimit, HISTORY_LIMIT)
          : 20;

      const summary = this._buildSnapshotSummary();
      const snapshot = {
        schema: SNAPSHOT_SCHEMA,
        capturedAt: new Date().toISOString(),
        note: cleanNote,
        app: {
          service: "focus-line",
          version: "1.0.0",
          platform: process.platform,
          nodeVersion: process.version,
          ...(app && typeof app === "object" && !Array.isArray(app) ? app : {}),
        },
        uiState:
          uiState && typeof uiState === "object" && !Array.isArray(uiState)
            ? uiState
            : null,
        summary,
        data: {
          projects: this.projects.map((project) => ({
            ...project,
            pockets: Array.isArray(project.pockets)
              ? project.pockets.map((pocket) => ({ ...pocket }))
              : [],
          })),
          notes: this.notes.map(cloneNote),
          drawer: this.drawer.map(cloneNote),
          daily: this.daily.map((item) => ({
            ...item,
            completedDates: [...item.completedDates],
            skippedDates: [...item.skippedDates],
          })),
          history:
            safeHistoryLimit === 0
              ? []
              : this.history
                  .slice(-safeHistoryLimit)
                  .map((entry) => cloneNote(entry)),
        },
      };

      return {
        ok: true,
        status: 200,
        code: "SNAPSHOT_EXPORTED",
        snapshot,
        markdown: formatSnapshotMarkdown(snapshot),
      };
    });
  }

  async importSnapshot(rawInput) {
    const parsed = parseSnapshotInput(rawInput);
    if (!parsed.ok) return parsed;

    return this._withLock(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const { snapshot } = parsed;
      const { projects, notes, drawer, daily, history } = snapshot.data;

      await Promise.all([
        this._atomicWrite(
          this.projectsFile,
          `${JSON.stringify(projects, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.notesFile,
          `${JSON.stringify(notes, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.drawerFile,
          `${JSON.stringify(drawer, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.dailyFile,
          `${JSON.stringify(daily, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.historyFile,
          `${JSON.stringify(history, null, 2)}\n`,
        ),
      ]);

      this._loadPromise = null;
      await this._ensureLoaded();

      const summary = this._buildSnapshotSummary();
      this.emit("projects_updated", this._projectListState(false));
      this.emit("drawer_updated", this._drawerState());
      this.emit("daily_updated", this._dailySnapshot(getLogicalDateKey()));

      return {
        ok: true,
        status: 200,
        code: "SNAPSHOT_RESTORED",
        capturedAt: snapshot.capturedAt || null,
        note: snapshot.note || "",
        app: snapshot.app || null,
        uiState: snapshot.uiState || null,
        summary,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Cross-Device Sync Atomic Seam
  // ---------------------------------------------------------------------------

  async withSyncLock(task) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      return task();
    });
  }

  async exportRawData({ ensureFilesOnDisk = false } = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();
      if (ensureFilesOnDisk) {
        await fs.mkdir(this.dataDir, { recursive: true });
        const ensureFile = async (file, persistFn) => {
          try {
            await fs.stat(file);
          } catch (error) {
            if (error.code === "ENOENT") {
              await persistFn();
            }
          }
        };
        await Promise.all([
          ensureFile(this.notesFile, () => this._persistNotes()),
          ensureFile(this.drawerFile, () => this._persistDrawer()),
          ensureFile(this.historyFile, () => this._persistHistory()),
          ensureFile(this.projectsFile, () => this._persistProjects()),
          ensureFile(this.dailyFile, () => this._persistDaily()),
        ]);
      }

      return {
        notes: this.notes.map(cloneNote),
        drawer: this.drawer.map(cloneNote),
        history: this.history.map(cloneNote),
        projects: this.projects.map(cloneProject),
        daily: this.daily.map((item) => ({
          ...item,
          completedDates: [...item.completedDates],
          skippedDates: [...item.skippedDates],
          ...(item.fieldAt ? { fieldAt: { ...item.fieldAt } } : {}),
        })),
      };
    });
  }

  async applySyncedData(rawData = {}, meta = {}) {
    return this._withLock(async () => {
      await this._ensureLoaded();

      const beforeSig = JSON.stringify({
        notes: this.notes,
        drawer: this.drawer,
        history: this.history,
        projects: this.projects,
        daily: this.daily,
      });

      const projects = Array.isArray(rawData.projects) ? rawData.projects : [];
      const notes = Array.isArray(rawData.notes) ? rawData.notes : [];
      const drawer = Array.isArray(rawData.drawer) ? rawData.drawer : [];
      const daily = Array.isArray(rawData.daily) ? rawData.daily : [];
      const history = Array.isArray(rawData.history) ? rawData.history : [];

      await fs.mkdir(this.dataDir, { recursive: true });
      await Promise.all([
        this._atomicWrite(
          this.projectsFile,
          `${JSON.stringify(projects, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.notesFile,
          `${JSON.stringify(notes, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.drawerFile,
          `${JSON.stringify(drawer, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.dailyFile,
          `${JSON.stringify(daily, null, 2)}\n`,
        ),
        this._atomicWrite(
          this.historyFile,
          `${JSON.stringify(history, null, 2)}\n`,
        ),
      ]);

      this._loadPromise = null;
      await this._ensureLoaded();

      // Re-persist normalized arrays so disk & memory match byte-for-byte.
      await Promise.all([
        this._persistProjects(),
        this._persistNotes(),
        this._persistDrawer(),
        this._persistDaily(),
        this._persistHistory(),
      ]);

      const afterSig = JSON.stringify({
        notes: this.notes,
        drawer: this.drawer,
        history: this.history,
        projects: this.projects,
        daily: this.daily,
      });

      const changed = beforeSig !== afterSig;
      const state = this._state();
      const drawerState = this._drawerState();
      const projectsState = this._projectListState(false);
      const dailyState = this._dailySnapshot(getLogicalDateKey());

      if (changed) {
        this._applyingRemoteSync = true;
        try {
          this.emit("sync_applied", {
            state,
            drawer: drawerState,
            projects: projectsState,
            daily: dailyState,
            meta,
          });
          this.emit("projects_updated", projectsState);
          this.emit("drawer_updated", drawerState);
          this.emit("daily_updated", dailyState);
        } finally {
          this._applyingRemoteSync = false;
        }
      }

      return {
        ok: true,
        changed,
        state,
        drawer: drawerState,
        projects: projectsState,
        daily: dailyState,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  _withLock(task) {
    if (this._lockStorage.getStore() === true) {
      return Promise.resolve().then(task);
    }
    const run = this._queue.then(
      () => this._lockStorage.run(true, task),
      () => this._lockStorage.run(true, task),
    );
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

  _newProjectId() {
    let id;
    do {
      id = `proj_${randomBytes(4).toString("hex")}`;
    } while (this.projects.some((project) => project.id === id));
    return id;
  }

  _newPocketId() {
    let id;
    do {
      id = `pock_${randomBytes(4).toString("hex")}`;
    } while (
      this.projects.some((project) =>
        (project.pockets || []).some((pocket) => pocket.id === id),
      )
    );
    return id;
  }

  _findProjectIndex(id) {
    if (id === undefined || id === null) return -1;
    const text = String(id).trim();
    if (text.length === 0) return -1;
    return this.projects.findIndex((project) => project.id === text);
  }

  _findActiveProjectByTitle(title) {
    const clean = String(title ?? "")
      .trim()
      .toLowerCase();
    if (clean.length === 0) return null;
    return (
      this.projects.find(
        (project) =>
          project.status === "active" &&
          project.title.toLowerCase() === clean,
      ) || null
    );
  }

  _projectNotFound(id) {
    return {
      ok: false,
      status: 404,
      code: "PROJECT_NOT_FOUND",
      error: `找不到项目隔板：${String(id)}`,
    };
  }

  _pocketNotFound(id) {
    return {
      ok: false,
      status: 404,
      code: "POCKET_NOT_FOUND",
      error: `找不到牌袋：${String(id)}`,
    };
  }

  _resolvePocketInLock(project, { pocketId, pocketTitle } = {}) {
    if (
      pocketId !== undefined &&
      pocketId !== null &&
      typeof pocketId !== "string"
    ) {
      return invalidInput("pocketId 必须是字符串或 null");
    }
    if (
      pocketTitle !== undefined &&
      pocketTitle !== null &&
      typeof pocketTitle !== "string"
    ) {
      return invalidInput("pocketTitle 必须是字符串或 null");
    }

    if (!project) {
      const hasPocketId =
        typeof pocketId === "string" && pocketId.trim().length > 0;
      const hasPocketTitle =
        typeof pocketTitle === "string" && pocketTitle.trim().length > 0;
      if (hasPocketId || hasPocketTitle) {
        return invalidInput("指定牌袋时必须先归属一条主线项目");
      }
      return { ok: true, pocketId: null, pocketCreated: false };
    }

    if (!Array.isArray(project.pockets)) project.pockets = [];

    if (typeof pocketTitle === "string" && pocketTitle.trim().length > 0) {
      const clean = pocketTitle.trim();
      if (clean.length > POCKET_TITLE_MAX) {
        return invalidInput(`pocketTitle 最多 ${POCKET_TITLE_MAX} 个字符`);
      }
      const existing = project.pockets.find(
        (pocket) => pocket.title.toLowerCase() === clean.toLowerCase(),
      );
      if (existing) {
        return { ok: true, pocketId: existing.id, pocketCreated: false };
      }
      if (project.pockets.length >= MAX_PROJECT_POCKETS) {
        return {
          ok: false,
          status: 409,
          code: "PROJECT_POCKETS_FULL",
          error: `单个主线木格最多容纳 ${MAX_PROJECT_POCKETS} 个并行牌袋，请先合并或拆去不再使用的牌袋。`,
        };
      }
      const pocket = {
        id: this._newPocketId(),
        title: clean,
        createdAt: new Date().toISOString(),
      };
      project.pockets.push(pocket);
      return { ok: true, pocketId: pocket.id, pocketCreated: true };
    }

    if (pocketId !== undefined) {
      if (pocketId === null) {
        return { ok: true, pocketId: null, pocketCreated: false };
      }
      if (typeof pocketId !== "string") {
        return invalidInput("pocketId 必须是字符串或 null");
      }
      const cleanPocketId = pocketId.trim();
      if (cleanPocketId.length === 0) {
        return { ok: true, pocketId: null, pocketCreated: false };
      }
      const found = project.pockets.find(
        (pocket) => pocket.id === cleanPocketId,
      );
      if (!found) {
        return this._pocketNotFound(pocketId);
      }
      return { ok: true, pocketId: found.id, pocketCreated: false };
    }

    return { ok: true, pocketId: undefined, pocketCreated: false };
  }

  _resolveSliceStepPockets(project, steps, source = {}) {
    const defaultPocketId = source.pocketId;
    const defaultPocketTitle = source.pocketTitle;
    const resolvedSteps = [];

    for (const step of steps) {
      const hasStepPocketId = step.pocketId !== undefined;
      const hasStepPocketTitle = step.pocketTitle !== undefined;
      let pocketId = defaultPocketId;
      let pocketTitle = defaultPocketTitle;
      if (hasStepPocketId || hasStepPocketTitle) {
        pocketId = hasStepPocketId ? step.pocketId : undefined;
        pocketTitle = hasStepPocketTitle ? step.pocketTitle : undefined;
      }

      const resolution = this._resolvePocketInLock(project, {
        pocketId,
        pocketTitle,
      });
      if (!resolution.ok) return resolution;

      resolvedSteps.push({
        ...step,
        pocketId: resolution.pocketId || null,
        pocketCreated: resolution.pocketCreated,
      });
    }

    return { ok: true, steps: resolvedSteps };
  }

  _enrichPocket(project, pocket) {
    const pocketNotes = this.notes.filter(
      (note) => note.projectId === project.id && note.pocketId === pocket.id,
    );
    const drawerCount = this.drawer.filter(
      (item) => item.projectId === project.id && item.pocketId === pocket.id,
    ).length;
    const activeNoteCount = pocketNotes.length;
    const activeSlots = pocketNotes
      .map((note) => note.slot)
      .sort((a, b) => Number(a) - Number(b));

    return {
      ...pocket,
      drawerCount,
      activeNoteCount,
      activeSlots,
      needsNextStep:
        project.status === "active" &&
        drawerCount === 0 &&
        activeNoteCount === 0,
    };
  }

  _enrichProject(project) {
    if (!project) return null;
    const projectNotes = this.notes.filter(
      (note) => note.projectId === project.id,
    );
    const drawerCount = this.drawer.filter(
      (item) => item.projectId === project.id,
    ).length;
    const activeNoteCount = projectNotes.length;
    const activeSlots = projectNotes
      .map((note) => note.slot)
      .sort((a, b) => Number(a) - Number(b));
    const pockets = (project.pockets || []).map((pocket) =>
      this._enrichPocket(project, pocket),
    );
    const unassignedDrawerCount = this.drawer.filter(
      (item) =>
        item.projectId === project.id &&
        (!item.pocketId ||
          !(project.pockets || []).some(
            (pocket) => pocket.id === item.pocketId,
          )),
    ).length;

    return {
      ...project,
      pockets,
      pocketCount: pockets.length,
      unassignedDrawerCount,
      drawerCount,
      activeNoteCount,
      activeSlots,
      needsNextStep:
        project.status === "active" &&
        drawerCount === 0 &&
        activeNoteCount === 0,
    };
  }

  _projectListState(includeArchived = false) {
    const all = this.projects;
    const visible = includeArchived
      ? all.map((project) => this._enrichProject(project))
      : all
          .filter((project) => project.status === "active")
          .map((project) => this._enrichProject(project));
    const activeCount = all.filter(
      (project) => project.status === "active",
    ).length;

    return {
      ok: true,
      projects: visible,
      activeCount,
      maxProjectBays: MAX_PROJECT_BAYS,
      remainingBays: Math.max(0, MAX_PROJECT_BAYS - activeCount),
      isBaysFull: activeCount >= MAX_PROJECT_BAYS,
      canAddProject: activeCount < MAX_PROJECT_BAYS,
      needsNextStepCount: visible.filter((project) => project.needsNextStep)
        .length,
    };
  }

  _enrichedActiveProjects() {
    return this.projects
      .filter((project) => project.status === "active")
      .map((project) => this._enrichProject(project));
  }

  _rejectProjectBaysFull(attemptedProjectTitle, source = "manual") {
    const attempted =
      typeof attemptedProjectTitle === "string"
        ? attemptedProjectTitle.trim()
        : "";
    const cleanSource =
      typeof source === "string" && source.trim().length > 0
        ? source.trim()
        : "manual";
    const activeProjects = this._enrichedActiveProjects();
    const reminder = buildProjectBaysFullReminder({
      attemptedProjectTitle: attempted,
      activeProjects,
      maxProjectBays: MAX_PROJECT_BAYS,
    });

    const payload = {
      ok: false,
      status: 409,
      code: "PROJECT_BAYS_FULL",
      reason: "MAX_ACTIVE_PROJECTS_REACHED",
      canAddProject: false,
      activeCount: activeProjects.length,
      maxProjectBays: MAX_PROJECT_BAYS,
      remainingBays: 0,
      isBaysFull: true,
      attemptedProjectTitle: attempted,
      activeProjects,
      shouldRemindUser: true,
      reminder,
    };

    this.emit("project_limit_rejected", {
      ...payload,
      source: cleanSource,
      timestamp: new Date().toISOString(),
    });

    return payload;
  }

  _isWaitingResonance(entry) {
    return Boolean(
      entry &&
        entry.resonance?.role === "awaits" &&
        this._computeResonanceMeta(entry)?.status === "waiting",
    );
  }

  _reservedByOther(item, owner = null) {
    return this.notes.some(
      (note) => note !== owner && note.nextTaskId === (item.taskId || item.id),
    );
  }

  _canOffer(item, owner = null) {
    return !item.waitingForAgent &&
      !(Date.parse(item.deferredUntil) > Date.now()) &&
      !this._reservedByOther(item, owner) &&
      !this._isWaitingResonance(item);
  }

  _drawerItemToNote(nextItem, slot) {
    const nextItemProject = nextItem.projectId
      ? this.projects.find((candidate) => candidate.id === nextItem.projectId) ||
        null
      : null;
    const nowIso = nextEditTime(nextItem);
    return {
      ...taskPreferences(nextItem, false),
      id: this._newNoteId(),
      taskId: nextItem.taskId || nextItem.id,
      slot,
      title: nextItem.title,
      detail: nextItem.detail,
      color: VALID_COLORS.includes(nextItem.color)
        ? nextItem.color
        : nextItemProject && VALID_COLORS.includes(nextItemProject.color)
          ? nextItemProject.color
          : DEFAULT_SLOT_COLORS[slot],
      source: nextItem.source,
      dailyId: null,
      projectId: nextItem.projectId || null,
      pocketId: nextItem.pocketId || null,
      resonance: nextItem.resonance ? { ...nextItem.resonance } : null,
      createdAt: nowIso,
      updatedAt: nowIso,
      fieldAt: stampFields(
        { fieldAt: nextItem.fieldAt },
        ["placement", "slot", "deferredUntil", "waitingForAgent"],
        nowIso,
      ).fieldAt,
    };
  }

  _pickAutoPullDrawerIndex({
    mode = "any",
    completedNote = null,
    unlockedIds = new Set(),
  } = {}) {
    // A deliberate choice overrides automatic mode, including "off". If it
    // became unavailable, leave the clip free rather than pulling a surprise.
    if (completedNote?.nextTaskId) {
      return this.drawer.findIndex(
        (item) => (item.taskId || item.id) === completedNote.nextTaskId && this._canOffer(item),
      );
    }
    if (mode === "off" || this.drawer.length === 0) return -1;

    const projectId = completedNote?.projectId || null;
    const pocketId = completedNote?.pocketId || null;
    const isReady = (candidate) => this._canOffer(candidate);

    let nextIndex = -1;

    if (projectId) {
      if (pocketId) {
        nextIndex = this.drawer.findIndex(
          (candidate) =>
            candidate.projectId === projectId &&
            candidate.pocketId === pocketId &&
            isReady(candidate),
        );
      }
      if (nextIndex === -1 && unlockedIds.size > 0) {
        nextIndex = this.drawer.findIndex(
          (candidate) =>
            candidate.projectId === projectId &&
            unlockedIds.has(candidate.id) &&
            isReady(candidate),
        );
      }
      if (nextIndex === -1) {
        nextIndex = this.drawer.findIndex(
          (candidate) =>
            candidate.projectId === projectId && isReady(candidate),
        );
      }
    }

    if (mode === "same-project") {
      return nextIndex;
    }

    if (nextIndex === -1 && unlockedIds.size > 0) {
      nextIndex = this.drawer.findIndex(
        (candidate) => unlockedIds.has(candidate.id) && isReady(candidate),
      );
    }
    if (nextIndex === -1) {
      nextIndex = this.drawer.findIndex((candidate) => isReady(candidate));
    }

    return nextIndex;
  }

  _buildNextSuggestions({
    completedNote = null,
    unlockedIds = new Set(),
    limit = 3,
  } = {}) {
    const safeLimit = Math.max(0, Number(limit) || 0);
    if (safeLimit === 0 || this.drawer.length === 0) return [];

    const readyItems = this.drawer.filter((item) => this._canOffer(item));
    if (readyItems.length === 0) return [];

    const picked = [];
    const seenIds = new Set();
    const tryPick = (candidate, suggestReason) => {
      if (!candidate || seenIds.has(candidate.id) || picked.length >= safeLimit) {
        return false;
      }
      seenIds.add(candidate.id);
      picked.push({
        ...this._enrichDrawerItem(candidate),
        suggestReason,
      });
      return true;
    };

    const completedProjectId = completedNote?.projectId || null;
    const completedPocketId = completedNote?.pocketId || null;

    // 1. Just-unlocked resonance step(s) from this completion.
    if (unlockedIds && unlockedIds.size > 0) {
      const firstUnlocked =
        (completedProjectId &&
          readyItems.find(
            (item) =>
              unlockedIds.has(item.id) &&
              item.projectId === completedProjectId,
          )) ||
        readyItems.find((item) => unlockedIds.has(item.id));
      if (firstUnlocked) tryPick(firstUnlocked, "unlocked");
    }

    // 2. Same project (preferring same pocket first) to continue current flow.
    if (completedProjectId && picked.length < safeLimit) {
      const samePocketItem = completedPocketId
        ? readyItems.find(
            (item) =>
              !seenIds.has(item.id) &&
              item.projectId === completedProjectId &&
              item.pocketId === completedPocketId,
          )
        : null;
      const sameProjectItem =
        samePocketItem ||
        readyItems.find(
          (item) =>
            !seenIds.has(item.id) && item.projectId === completedProjectId,
        );
      if (sameProjectItem) tryPick(sameProjectItem, "same-project");
    }

    // 3. First step of other active projects (preferring projects not currently on the line).
    if (picked.length < safeLimit) {
      const onRopeProjectIds = new Set(
        this.notes.map((note) => note.projectId).filter(Boolean),
      );
      const otherProjects = this.projects
        .filter(
          (project) =>
            project.status === "active" && project.id !== completedProjectId,
        )
        .sort((a, b) => {
          const aOnRope = onRopeProjectIds.has(a.id) ? 1 : 0;
          const bOnRope = onRopeProjectIds.has(b.id) ? 1 : 0;
          return aOnRope - bOnRope;
        });

      for (const project of otherProjects) {
        if (picked.length >= safeLimit) break;
        const firstForProject = readyItems.find(
          (item) => !seenIds.has(item.id) && item.projectId === project.id,
        );
        if (firstForProject) tryPick(firstForProject, "other-project");
      }
    }

    // 4. Most recent loose slip (reverse order: newest first, never oldest stale debt).
    const looseReversed = [];
    for (let cursor = readyItems.length - 1; cursor >= 0; cursor -= 1) {
      if (!readyItems[cursor].projectId) {
        looseReversed.push(readyItems[cursor]);
      }
    }
    if (picked.length < safeLimit && looseReversed.length > 0) {
      const newestLoose = looseReversed.find((item) => !seenIds.has(item.id));
      if (newestLoose) tryPick(newestLoose, "recent-loose");
    }

    // Backfill remaining slots up to limit if fewer tiers matched:
    // additional unlocked -> same-project steps -> newer loose slips -> remaining project items.
    if (picked.length < safeLimit && unlockedIds && unlockedIds.size > 0) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        if (unlockedIds.has(item.id)) tryPick(item, "unlocked");
      }
    }
    if (picked.length < safeLimit && completedProjectId) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        if (item.projectId === completedProjectId) {
          tryPick(item, "same-project");
        }
      }
    }
    if (picked.length < safeLimit) {
      for (const item of looseReversed) {
        if (picked.length >= safeLimit) break;
        tryPick(item, "recent-loose");
      }
    }
    if (picked.length < safeLimit) {
      for (const item of readyItems) {
        if (picked.length >= safeLimit) break;
        tryPick(item, item.projectId ? "other-project" : "recent-loose");
      }
    }

    return picked;
  }

  _computeResonanceMeta(entry) {
    if (!entry || !entry.resonance || !entry.resonance.token) return null;

    const { token, role } = entry.resonance;
    const norm = String(token).toLowerCase();
    const projId = entry.projectId || null;
    const useProjectScope = projId !== null && SINGLE_CHAR_PRESETS.has(norm);
    const resonanceKey = useProjectScope
      ? `${projId}:${norm}`
      : `global:${norm}`;

    const keyFor = (candidate) => {
      const candidateProj = candidate.projectId || null;
      const candidateNorm = String(candidate.resonance.token).toLowerCase();
      return candidateProj !== null && SINGLE_CHAR_PRESETS.has(candidateNorm)
        ? `${candidateProj}:${candidateNorm}`
        : `global:${candidateNorm}`;
    };
    const matches = (candidate) =>
      candidate &&
      candidate.id !== entry.id &&
      candidate.resonance &&
      candidate.resonance.token &&
      keyFor(candidate) === resonanceKey;

    const partnersInNotesAndDrawer = [...this.notes, ...this.drawer].filter(
      matches,
    );
    const partnersInHistory = this.history.filter(matches);

    let status;
    if (role === "awaits") {
      if (
        partnersInNotesAndDrawer.some(
          (candidate) => candidate.resonance?.role === "feeds",
        )
      ) {
        status = "waiting";
      } else if (
        partnersInHistory.some(
          (candidate) => candidate.resonance?.role === "feeds",
        )
      ) {
        status = "unlocked";
      } else {
        status = "waiting";
      }
    } else {
      status = partnersInNotesAndDrawer.some(
        (candidate) => candidate.resonance?.role === "awaits",
      )
        ? "feeding"
        : "ready";
    }

    return {
      token,
      role,
      resonanceKey,
      status,
      partnerCount:
        partnersInNotesAndDrawer.length + partnersInHistory.length,
    };
  }

  _enrichEntry(entry) {
    const enriched = cloneNote(entry);
    const project = entry.projectId
      ? this.projects.find(
          (candidate) => candidate.id === entry.projectId,
        ) || null
      : null;
    if (project) {
      enriched.projectTitle = project.title;
      enriched.projectColor = project.color;
    }

    let pocket = null;
    if (project && enriched.pocketId) {
      pocket =
        (project.pockets || []).find(
          (candidate) => candidate.id === enriched.pocketId,
        ) || null;
    }
    if (!pocket) {
      enriched.pocketId = null;
      delete enriched.pocketTitle;
    } else {
      enriched.pocketTitle = pocket.title;
    }

    if (enriched.resonance) {
      const meta = this._computeResonanceMeta(enriched);
      if (meta) {
        enriched.resonanceStatus = meta.status;
        enriched.resonanceKey = meta.resonanceKey;
      }
    }

    return enriched;
  }

  _enrichNote(note) {
    return this._enrichEntry(note);
  }

  _enrichDrawerItem(item) {
    return this._enrichEntry(item);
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
      hungNote: hung ? this._enrichNote(hung) : null,
      hungSlot: hung ? hung.slot : null,
      streak,
      recent7,
    };
  }

  _drawerState() {
    return {
      items: this.drawer.map((item) => this._enrichDrawerItem(item)),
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
      .map((note) => this._enrichNote(note))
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

    const [rawNotes, rawHistory, rawDrawer, rawDaily, rawProjects] =
      await Promise.all([
        this._readArray(this.notesFile, "notes"),
        this._readArray(this.historyFile, "history"),
        this._readArray(this.drawerFile, "drawer"),
        this._readArray(this.dailyFile, "daily"),
        this._readArray(this.projectsFile, "projects"),
      ]);

    const seenProjectIds = new Set();
    const projects = [];
    for (const raw of rawProjects) {
      const project = this._normalizeProject(raw);
      if (!project) continue;
      if (seenProjectIds.has(project.id)) {
        project.id = `proj_${randomBytes(4).toString("hex")}`;
      }
      seenProjectIds.add(project.id);
      projects.push(project);
    }
    this.projects = projects;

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
    this._sanitizePocketRefs(this.notes);
    this._sanitizePocketRefs(this.drawer);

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

    const id =
      typeof raw.id === "string" && raw.id.length > 0
        ? raw.id
        : `note_${randomBytes(4).toString("hex")}`;
    const createdAt =
      typeof raw.createdAt === "string"
        ? raw.createdAt
        : new Date().toISOString();
    const note = {
      ...taskPreferences(raw, false),
      id,
      taskId:
        typeof raw.taskId === "string" && raw.taskId.trim().length > 0
          ? raw.taskId.trim()
          : id,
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
      projectId: normalizeProjectId(raw.projectId),
      pocketId: normalizePocketId(raw.pocketId),
      resonance: normalizeLoadedResonance(raw.resonance),
      createdAt,
      updatedAt:
        typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
    };
    const fieldAt = normalizeLoadedFieldAt(raw.fieldAt);
    if (fieldAt) note.fieldAt = fieldAt;
    return note;
  }

  _sanitizePocketRefs(entries) {
    for (const entry of entries) {
      if (!entry.pocketId) continue;
      const project = entry.projectId
        ? this.projects.find(
            (candidate) => candidate.id === entry.projectId,
          ) || null
        : null;
      if (
        !project ||
        !(project.pockets || []).some(
          (pocket) => pocket.id === entry.pocketId,
        )
      ) {
        entry.pocketId = null;
      }
    }
  }

  _normalizeProject(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    const status = raw.status === "archived" ? "archived" : "active";
    const createdAt =
      typeof raw.createdAt === "string"
        ? raw.createdAt
        : new Date().toISOString();
    const archivedAt =
      status === "archived"
        ? typeof raw.archivedAt === "string"
          ? raw.archivedAt
          : new Date().toISOString()
        : null;
    const project = {
      id:
        typeof raw.id === "string" && raw.id.length > 0
          ? raw.id
          : `proj_${randomBytes(4).toString("hex")}`,
      title: raw.title.trim().slice(0, PROJECT_TITLE_MAX),
      color: VALID_COLORS.includes(raw.color) ? raw.color : "sage",
      status,
      createdAt,
      updatedAt:
        typeof raw.updatedAt === "string"
          ? raw.updatedAt
          : archivedAt || createdAt,
      archivedAt,
      pockets: normalizePockets(raw.pockets),
    };
    const fieldAt = normalizeLoadedFieldAt(raw.fieldAt);
    if (fieldAt) project.fieldAt = fieldAt;
    return project;
  }

  _normalizeDailyItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    const createdAt =
      typeof raw.createdAt === "string"
        ? raw.createdAt
        : new Date().toISOString();
    const item = {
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
      createdAt,
      updatedAt:
        typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
      completedDates: normalizeDateList(raw.completedDates),
      skippedDates: normalizeDateList(raw.skippedDates),
    };
    const fieldAt = normalizeLoadedFieldAt(raw.fieldAt);
    if (fieldAt) item.fieldAt = fieldAt;
    return item;
  }

  _normalizeDrawerItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      return null;
    }

    const id =
      typeof raw.id === "string" && raw.id.length > 0
        ? raw.id
        : `drawer_${randomBytes(4).toString("hex")}`;
    const parkedAt =
      typeof raw.parkedAt === "string"
        ? raw.parkedAt
        : new Date().toISOString();
    const item = {
      ...taskPreferences(raw, true),
      id,
      taskId:
        typeof raw.taskId === "string" && raw.taskId.trim().length > 0
          ? raw.taskId.trim()
          : id,
      title: raw.title.trim(),
      detail:
        typeof raw.detail === "string" ? raw.detail.trim().slice(0, DETAIL_MAX) : "",
      color: VALID_COLORS.includes(raw.color) ? raw.color : null,
      projectId: normalizeProjectId(raw.projectId),
      pocketId: normalizePocketId(raw.pocketId),
      resonance: normalizeLoadedResonance(raw.resonance),
      source:
        typeof raw.source === "string" && raw.source.length > 0
          ? raw.source
          : "manual",
      parkedAt,
      updatedAt:
        typeof raw.updatedAt === "string" ? raw.updatedAt : parkedAt,
      reason:
        typeof raw.reason === "string"
          ? raw.reason.trim().slice(0, REASON_MAX)
          : "",
    };
    if (typeof raw.createdAt === "string") {
      item.createdAt = raw.createdAt;
    }
    const fieldAt = normalizeLoadedFieldAt(raw.fieldAt);
    if (fieldAt) item.fieldAt = fieldAt;
    return item;
  }

  async _persistNotes() {
    const rawNotes = this.notes
      .map(cloneNote)
      .sort((a, b) => Number(a.slot) - Number(b.slot));
    await this._atomicWrite(
      this.notesFile,
      `${JSON.stringify(rawNotes, null, 2)}\n`,
    );
  }

  async _persistDrawer() {
    await this._atomicWrite(
      this.drawerFile,
      `${JSON.stringify(this.drawer.map(cloneNote), null, 2)}\n`,
    );
  }

  async _persistProjects() {
    await this._atomicWrite(
      this.projectsFile,
      `${JSON.stringify(this.projects, null, 2)}\n`,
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

  _buildSnapshotSummary() {
    const activeProjects = this._enrichedActiveProjects();
    const archivedProjectCount = this.projects.filter(
      (project) => project.status === "archived",
    ).length;
    const looseDrawerCount = this.drawer.filter(
      (item) => !item.projectId,
    ).length;

    return {
      notesCount: this.notes.length,
      maxSlots: MAX_SLOTS,
      drawerCount: this.drawer.length,
      looseDrawerCount,
      activeProjectCount: activeProjects.length,
      archivedProjectCount,
      maxProjectBays: MAX_PROJECT_BAYS,
      dailyCount: this.daily.length,
      historyCount: this.history.length,
      activeNotes: this._snapshotNotes().map((note) => ({
        id: note.id,
        slot: note.slot,
        title: note.title,
        projectId: note.projectId || null,
        projectTitle: note.projectTitle || null,
        pocketId: note.pocketId || null,
        pocketTitle: note.pocketTitle || null,
      })),
      projects: activeProjects.map((project) => ({
        id: project.id,
        title: project.title,
        color: project.color,
        pocketCount: project.pocketCount,
        pockets: (project.pockets || []).map((pocket) => ({
          id: pocket.id,
          title: pocket.title,
          drawerCount: pocket.drawerCount,
          activeNoteCount: pocket.activeNoteCount,
        })),
        drawerCount: project.drawerCount,
        unassignedDrawerCount: project.unassignedDrawerCount,
        activeNoteCount: project.activeNoteCount,
        activeSlots: project.activeSlots,
        needsNextStep: project.needsNextStep,
      })),
    };
  }
}

function extractSnapshotJsonCandidate(text) {
  const markerMatch =
    /<!--\s*FOCUS_LINE_SNAPSHOT_START\s*-->([\s\S]*?)<!--\s*FOCUS_LINE_SNAPSHOT_END\s*-->/i.exec(
      text,
    );
  const region = markerMatch ? markerMatch[1] : text;

  const fenceRegex = /```(?:json|jsonc)?[^\r\n]*\r?\n([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(region)) !== null) {
    const body = match[1].trim();
    if (body.includes(SNAPSHOT_SCHEMA)) {
      return body;
    }
  }

  const trimmed = region.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }
  return null;
}

/**
 * Parse a Focus-Line diagnostic snapshot from a raw object, API wrapper, JSON
 * string, or a full Markdown bug ticket (e.g. Linear issue description).
 */
export function parseSnapshotInput(rawInput) {
  let candidate = rawInput;

  if (typeof candidate === "string") {
    const extracted = extractSnapshotJsonCandidate(candidate);
    if (!extracted) {
      return invalidInput(
        `未找到合法的 ${SNAPSHOT_SCHEMA} 快照 JSON（可直接传入快照 JSON 或包含快照代码块的 Bug 单 Markdown）`,
      );
    }
    try {
      candidate = JSON.parse(extracted);
    } catch (error) {
      return invalidInput(`快照 JSON 解析失败：${error.message}`);
    }
  }

  if (
    candidate &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    candidate.snapshot &&
    typeof candidate.snapshot === "object"
  ) {
    candidate = candidate.snapshot;
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return invalidInput("快照内容必须是一个对象");
  }
  if (candidate.schema !== SNAPSHOT_SCHEMA) {
    return invalidInput(
      `不支持的快照 schema：${String(candidate.schema || "空")}（期望 ${SNAPSHOT_SCHEMA}）`,
    );
  }
  const data = candidate.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return invalidInput("快照缺少 data 字段");
  }

  const normalizeArrayField = (name) => {
    if (data[name] === undefined) return [];
    if (!Array.isArray(data[name])) return null;
    return data[name];
  };

  const projects = normalizeArrayField("projects");
  const notes = normalizeArrayField("notes");
  const drawer = normalizeArrayField("drawer");
  const daily = normalizeArrayField("daily");
  const history = normalizeArrayField("history");

  if (!projects || !notes || !drawer || !daily || !history) {
    return invalidInput(
      "快照 data 中的 projects / notes / drawer / daily / history 必须是数组",
    );
  }

  return {
    ok: true,
    snapshot: {
      schema: SNAPSHOT_SCHEMA,
      capturedAt:
        typeof candidate.capturedAt === "string" ? candidate.capturedAt : null,
      note: typeof candidate.note === "string" ? candidate.note : "",
      app:
        candidate.app && typeof candidate.app === "object"
          ? candidate.app
          : null,
      uiState:
        candidate.uiState && typeof candidate.uiState === "object"
          ? candidate.uiState
          : null,
      summary:
        candidate.summary && typeof candidate.summary === "object"
          ? candidate.summary
          : null,
      data: { projects, notes, drawer, daily, history },
    },
  };
}

/**
 * Format a diagnostic snapshot as a self-contained Markdown block suitable for
 * pasting or saving into a Linear / GitHub bug ticket.
 */
export function formatSnapshotMarkdown(
  snapshot,
  { collapsible = true } = {},
) {
  const safe = snapshot && typeof snapshot === "object" ? snapshot : {};
  const app = safe.app || {};
  const git = app.git || null;
  const summary = safe.summary || {};
  const projects = Array.isArray(summary.projects) ? summary.projects : [];
  const gitLabel = git && git.shortCommit
    ? `${git.shortCommit}${git.branch ? ` (${git.branch})` : ""}${git.dirty ? " [dirty]" : ""}`
    : "unknown";
  const projectSummary =
    projects.length > 0
      ? projects
          .map(
            (proj) =>
              `${proj.title}（牌袋 ${proj.pocketCount ?? 0} · 匣内 ${proj.drawerCount ?? 0} · 绳上 ${proj.activeNoteCount ?? 0}）`,
          )
          .join(" / ")
      : "无活跃主线";

  const headerLines = [
    `- **快照时间**：\`${safe.capturedAt || new Date().toISOString()}\``,
    `- **程序版本**：\`focus-line@${app.version || "1.0.0"}\` · Git \`${gitLabel}\` · \`${app.platform || process.platform}\` \`${app.nodeVersion || process.version}\``,
    `- **数据概览**：绳上 \`${summary.notesCount ?? 0}/${summary.maxSlots ?? 3}\` · 主线 \`${summary.activeProjectCount ?? 0}/${summary.maxProjectBays ?? 4}\` · 纸匣候补 \`${summary.drawerCount ?? 0}\`（散笺 \`${summary.looseDrawerCount ?? 0}\`） · 日课 \`${summary.dailyCount ?? 0}\``,
    `- **主线格状态**：${projectSummary}`,
  ];
  if (safe.note) {
    headerLines.unshift(`- **现场备注**：${safe.note}`);
  }

  const jsonBlock = [
    "<!-- FOCUS_LINE_SNAPSHOT_START -->",
    "```json",
    JSON.stringify(safe, null, 2),
    "```",
    "<!-- FOCUS_LINE_SNAPSHOT_END -->",
  ].join("\n");

  const body = collapsible
    ? ["+++ 诊断快照载荷 (focus-line.snapshot/v1)", jsonBlock, "+++"].join("\n")
    : jsonBlock;

  return [...headerLines, "", body].join("\n");
}
