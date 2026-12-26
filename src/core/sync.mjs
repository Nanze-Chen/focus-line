/**
 * Focus-Line Cross-Device Private Git Sync & Deterministic Structured JSON Merge Engine.
 *
 * Design principles:
 * 1. Complete repository isolation: personal task data lives in an independent
 *    private Git repository inside `dataDir` (gitignored by the public code repo).
 *    Hard guardrails block pushing to the `focus-line` code repository or any
 *    public GitHub repository.
 * 2. Zero Git conflict markers: we never run text-based `git merge` or `git rebase`
 *    on JSON files. Instead we read `base` (via `git merge-base`), `local` (live
 *    store), and `remote` (`origin/<branch>`) JSON objects directly, compute a
 *    deterministic 3-way (with 2-way fallback) structured merge in memory, write
 *    clean JSON files atomically, and record a proper Git commit / merge commit
 *    via `git write-tree` + `git commit-tree` + `git update-ref`.
 * 3. Offline-first & gentle focus guardrail: both devices work 100% offline.
 *    When back online, completion state wins, history deduplicates by task/item id,
 *    field-level edits merge by 3-way diff + timestamps, and if combined active
 *    clothesline notes exceed 3, the newest 3 stay on the rope while overflow
 *    notes are gently returned to the wooden case (drawer) without ever losing tasks.
 */

import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import dns from "node:dns";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DAILY_DATE_LIMIT,
  DEFAULT_SLOT_COLORS,
  MAX_PROJECT_BAYS,
  MAX_PROJECT_POCKETS,
  MAX_SLOTS,
  POCKET_TITLE_MAX,
  VALID_COLORS,
  parseResonanceInput,
  taskPreferences,
} from "./store.mjs";

export const SYNC_DATA_FILES = [
  "notes.json",
  "drawer.json",
  "history.json",
  "projects.json",
  "daily.json",
];

export const SYNC_CONFIG_FILENAME = ".sync-config.json";
export const SYNC_STATE_FILENAME = ".sync-state.json";
export const DEFAULT_SYNC_REPO_NAME = "focus-line-sync-data";
export const DEFAULT_SYNC_BRANCH = "main";
export const DEFAULT_SYNC_DEBOUNCE_MS = 2500;
export const DEFAULT_SYNC_INTERVAL_MS = 60_000;
export const DEFAULT_OFFLINE_PROBE_MS = 15_000;
export const OVERFLOW_DRAWER_REASON = "跨设备同步满 3 张，已温柔收进木匣";

const HISTORY_LIMIT = 100;
const TITLE_MAX = 80;
const DETAIL_MAX = 200;
const REASON_MAX = 120;
const PROJECT_TITLE_MAX = 60;
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const STORE_MUTATION_EVENTS = [
  "note_added",
  "note_completed",
  "note_removed",
  "note_updated",
  "note_parked",
  "drawer_updated",
  "drawer_completed",
  "drawer_uncompleted",
  "daily_updated",
  "projects_updated",
];

// ---------------------------------------------------------------------------
// Pure Helpers & Structured 3-Way / 2-Way JSON Merge Engine
// ---------------------------------------------------------------------------

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function maxIso(a, b, fallback = EPOCH_ISO) {
  const msA = toMs(a);
  const msB = toMs(b);
  if (msA === 0 && msB === 0) {
    if (typeof a === "string" && a) return a;
    if (typeof b === "string" && b) return b;
    return fallback;
  }
  if (msA >= msB) return typeof a === "string" && a ? a : new Date(msA).toISOString();
  return typeof b === "string" && b ? b : new Date(msB).toISOString();
}

function minIso(a, b, fallback = EPOCH_ISO) {
  const msA = toMs(a);
  const msB = toMs(b);
  if (msA > 0 && msB > 0) {
    return msA <= msB ? a : b;
  }
  if (msA > 0) return a;
  if (msB > 0) return b;
  return typeof a === "string" && a ? a : typeof b === "string" && b ? b : fallback;
}

function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function deepEqual(a, b) {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function cloneValue(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}

function normalizeFieldAt(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string" && toMs(val) > 0) {
      out[key] = val;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function mergeFieldAtMaps(a, b) {
  const mapA = normalizeFieldAt(a);
  const mapB = normalizeFieldAt(b);
  if (!mapA && !mapB) return undefined;
  const keys = new Set([
    ...Object.keys(mapA || {}),
    ...Object.keys(mapB || {}),
  ]);
  const merged = {};
  for (const key of keys) {
    const iso = maxIso(mapA?.[key], mapB?.[key], "");
    if (iso) merged[key] = iso;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function getItemTimestamp(item) {
  if (!item || typeof item !== "object") return 0;
  return (
    toMs(item.updatedAt) ||
    toMs(item.completedAt) ||
    toMs(item.parkedAt) ||
    toMs(item.archivedAt) ||
    toMs(item.createdAt) ||
    0
  );
}

function getFieldTimestamp(item, field) {
  if (!item || typeof item !== "object") return 0;
  if (item.fieldAt && typeof item.fieldAt === "object") {
    const fieldTs = toMs(item.fieldAt[field]);
    if (fieldTs > 0) return fieldTs;
  }
  return getItemTimestamp(item);
}

function isMeaningfullyPresent(val) {
  if (val === null || val === undefined || val === "") return false;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

/**
 * Deterministic, commutative 3-way (with 2-way fallback) field resolver.
 */
function resolveField(field, baseItem, localItem, remoteItem) {
  const lVal = localItem ? localItem[field] : undefined;
  const rVal = remoteItem ? remoteItem[field] : undefined;

  if (deepEqual(lVal, rVal)) {
    return cloneValue(lVal);
  }

  if (baseItem) {
    const bVal = baseItem[field];
    const lChanged = !deepEqual(lVal, bVal);
    const rChanged = !deepEqual(rVal, bVal);
    if (lChanged && !rChanged) return cloneValue(lVal);
    if (!lChanged && rChanged) return cloneValue(rVal);
  }

  const lTs = getFieldTimestamp(localItem, field);
  const rTs = getFieldTimestamp(remoteItem, field);
  if (lTs !== rTs) {
    return cloneValue(lTs > rTs ? lVal : rVal);
  }

  if (!baseItem) {
    const lPresent = isMeaningfullyPresent(lVal);
    const rPresent = isMeaningfullyPresent(rVal);
    if (lPresent && !rPresent) return cloneValue(lVal);
    if (!lPresent && rPresent) return cloneValue(rVal);
  }

  const lJson = canonicalJson(lVal);
  const rJson = canonicalJson(rVal);
  return cloneValue(lJson >= rJson ? lVal : rVal);
}

// Older clients may omit optional preferences on an unrelated edit. Only
// treat an omission as a clear when its field clock actually advanced.
function resolveTaskPreference(field, base, local, remote) {
  const current = (side) => {
    if (side[field] !== undefined) return side;
    if (toMs(side.fieldAt?.[field]) > toMs(base?.fieldAt?.[field])) return side;
    return base;
  };
  return resolveField(field, base, current(local), current(remote));
}

export function taskKeyOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.taskId === "string" && entry.taskId.trim().length > 0) {
    return entry.taskId.trim();
  }
  if (typeof entry.id === "string" && entry.id.trim().length > 0) {
    return entry.id.trim();
  }
  return null;
}

function cleanIdSuffix(id, fallbackSeed = "item") {
  const raw = typeof id === "string" ? id.trim() : "";
  const stripped = raw.replace(/^(?:note|drawer)_/i, "");
  return stripped.length > 0 ? stripped : fallbackSeed;
}

function normalizeResonanceSafe(raw) {
  const parsed = parseResonanceInput(raw);
  if (!parsed.valid || !parsed.value) return null;
  return { token: parsed.value.token, role: parsed.value.role };
}

function normalizeSnapshotSide(side) {
  if (!side || typeof side !== "object") {
    return {
      notes: [],
      drawer: [],
      history: [],
      projects: [],
      daily: [],
    };
  }
  return {
    notes: Array.isArray(side.notes) ? side.notes : [],
    drawer: Array.isArray(side.drawer) ? side.drawer : [],
    history: Array.isArray(side.history) ? side.history : [],
    projects: Array.isArray(side.projects) ? side.projects : [],
    daily: Array.isArray(side.daily) ? side.daily : [],
  };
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

function remapId(value, aliasMap) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return aliasMap.get(trimmed) || trimmed;
}

function mergePocketsForProject(
  basePocketsRaw,
  localPocketsRaw,
  remotePocketsRaw,
  hasBaseProject,
  pocketAliasMap,
) {
  const toPocketMap = (arr) => {
    const map = new Map();
    if (!Array.isArray(arr)) return map;
    for (const raw of arr) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const title =
        typeof raw.title === "string"
          ? raw.title.trim().slice(0, POCKET_TITLE_MAX)
          : "";
      if (!id || !title) continue;
      map.set(id, {
        id,
        title,
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : EPOCH_ISO,
        updatedAt:
          typeof raw.updatedAt === "string"
            ? raw.updatedAt
            : typeof raw.createdAt === "string"
              ? raw.createdAt
              : EPOCH_ISO,
        fieldAt: normalizeFieldAt(raw.fieldAt),
      });
    }
    return map;
  };

  const baseMap = toPocketMap(basePocketsRaw);
  const localMap = toPocketMap(localPocketsRaw);
  const remoteMap = toPocketMap(remotePocketsRaw);

  // Deduplicate newly added offline pockets with identical normalized title.
  const newLocalByTitle = new Map();
  for (const pocket of localMap.values()) {
    if (!baseMap.has(pocket.id)) {
      newLocalByTitle.set(pocket.title.toLowerCase(), pocket);
    }
  }
  for (const rPocket of [...remoteMap.values()]) {
    if (baseMap.has(rPocket.id) || localMap.has(rPocket.id)) continue;
    const matchLocal = newLocalByTitle.get(rPocket.title.toLowerCase());
    if (matchLocal) {
      const [canonical, duplicate] =
        toMs(matchLocal.createdAt) !== toMs(rPocket.createdAt)
          ? toMs(matchLocal.createdAt) < toMs(rPocket.createdAt)
            ? [matchLocal, rPocket]
            : [rPocket, matchLocal]
          : matchLocal.id <= rPocket.id
            ? [matchLocal, rPocket]
            : [rPocket, matchLocal];

      pocketAliasMap.set(duplicate.id, canonical.id);
      if (duplicate.id === rPocket.id) {
        remoteMap.delete(rPocket.id);
        remoteMap.set(canonical.id, { ...rPocket, id: canonical.id });
      } else {
        localMap.delete(matchLocal.id);
        localMap.set(canonical.id, { ...matchLocal, id: canonical.id });
      }
    }
  }

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const merged = [];

  for (const id of allIds) {
    const b = hasBaseProject ? baseMap.get(id) || null : null;
    const l = localMap.get(id) || null;
    const r = remoteMap.get(id) || null;

    if (l && !r) {
      if (hasBaseProject && b && deepEqual(l.title, b.title)) {
        // Explicitly deleted on remote without local rename.
        continue;
      }
      merged.push(l);
      continue;
    }
    if (r && !l) {
      if (hasBaseProject && b && deepEqual(r.title, b.title)) {
        // Explicitly deleted on local without remote rename.
        continue;
      }
      merged.push(r);
      continue;
    }
    if (l && r) {
      const title = String(resolveField("title", b, l, r) || l.title)
        .trim()
        .slice(0, POCKET_TITLE_MAX);
      const createdAt = minIso(l.createdAt, r.createdAt, EPOCH_ISO);
      const updatedAt = maxIso(l.updatedAt, r.updatedAt, createdAt);
      const fieldAt = mergeFieldAtMaps(l.fieldAt, r.fieldAt);
      const pocketObj = { id, title, createdAt, updatedAt };
      if (fieldAt) pocketObj.fieldAt = fieldAt;
      merged.push(pocketObj);
    }
  }

  merged.sort((a, b) => {
    const diff = toMs(a.createdAt) - toMs(b.createdAt);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  return merged.slice(0, MAX_PROJECT_POCKETS);
}

function mergeProjects(
  hasBase,
  baseProjectsRaw,
  localProjectsRaw,
  remoteProjectsRaw,
  localSide,
  remoteSide,
) {
  const projectAliasMap = new Map();
  const pocketAliasMap = new Map();

  const toProjectMap = (arr) => {
    const map = new Map();
    if (!Array.isArray(arr)) return map;
    for (const raw of arr) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const title =
        typeof raw.title === "string"
          ? raw.title.trim().slice(0, PROJECT_TITLE_MAX)
          : "";
      if (!id || !title) continue;
      const status = raw.status === "archived" ? "archived" : "active";
      const createdAt =
        typeof raw.createdAt === "string" ? raw.createdAt : EPOCH_ISO;
      const archivedAt =
        status === "archived" && typeof raw.archivedAt === "string"
          ? raw.archivedAt
          : status === "archived"
            ? createdAt
            : null;
      const updatedAt =
        typeof raw.updatedAt === "string"
          ? raw.updatedAt
          : archivedAt || createdAt;
      map.set(id, {
        id,
        title,
        color: VALID_COLORS.includes(raw.color) ? raw.color : "sage",
        status,
        createdAt,
        archivedAt,
        updatedAt,
        pockets: Array.isArray(raw.pockets) ? raw.pockets : [],
        fieldAt: normalizeFieldAt(raw.fieldAt),
      });
    }
    return map;
  };

  const baseMap = toProjectMap(baseProjectsRaw);
  const localMap = toProjectMap(localProjectsRaw);
  const remoteMap = toProjectMap(remoteProjectsRaw);

  // Unify newly created active projects with identical case-insensitive title on both sides.
  const newLocalActiveByTitle = new Map();
  for (const proj of localMap.values()) {
    if (!baseMap.has(proj.id) && proj.status === "active") {
      newLocalActiveByTitle.set(proj.title.toLowerCase(), proj);
    }
  }
  for (const rProj of [...remoteMap.values()]) {
    if (baseMap.has(rProj.id) || localMap.has(rProj.id)) continue;
    if (rProj.status !== "active") continue;
    const matchLocal = newLocalActiveByTitle.get(rProj.title.toLowerCase());
    if (matchLocal) {
      const [canonical, duplicate] =
        toMs(matchLocal.createdAt) !== toMs(rProj.createdAt)
          ? toMs(matchLocal.createdAt) < toMs(rProj.createdAt)
            ? [matchLocal, rProj]
            : [rProj, matchLocal]
          : matchLocal.id <= rProj.id
            ? [matchLocal, rProj]
            : [rProj, matchLocal];

      projectAliasMap.set(duplicate.id, canonical.id);
      if (duplicate.id === rProj.id) {
        remoteMap.delete(rProj.id);
        remoteMap.set(canonical.id, { ...rProj, id: canonical.id });
      } else {
        localMap.delete(matchLocal.id);
        localMap.set(canonical.id, { ...matchLocal, id: canonical.id });
      }
    }
  }

  const referencedByLocal = new Set(
    [...localSide.notes, ...localSide.drawer]
      .map((item) => remapId(item?.projectId, projectAliasMap))
      .filter(Boolean),
  );
  const referencedByRemote = new Set(
    [...remoteSide.notes, ...remoteSide.drawer]
      .map((item) => remapId(item?.projectId, projectAliasMap))
      .filter(Boolean),
  );

  const projectChangedFromBase = (baseProj, candidateProj) => {
    if (!baseProj || !candidateProj) return true;
    return (
      baseProj.title !== candidateProj.title ||
      baseProj.color !== candidateProj.color ||
      baseProj.status !== candidateProj.status ||
      !deepEqual(
        (baseProj.pockets || []).map((p) => ({ id: p.id, title: p.title })),
        (candidateProj.pockets || []).map((p) => ({ id: p.id, title: p.title })),
      )
    );
  };

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const merged = [];

  for (const id of allIds) {
    const b = hasBase ? baseMap.get(id) || null : null;
    const l = localMap.get(id) || null;
    const r = remoteMap.get(id) || null;

    if (l && !r) {
      if (hasBase && b && !projectChangedFromBase(b, l) && !referencedByLocal.has(id)) {
        continue;
      }
      const pockets = mergePocketsForProject(
        b?.pockets,
        l.pockets,
        l.pockets,
        Boolean(b),
        pocketAliasMap,
      );
      const out = { ...l, pockets };
      if (!out.fieldAt) delete out.fieldAt;
      merged.push(out);
      continue;
    }

    if (r && !l) {
      if (hasBase && b && !projectChangedFromBase(b, r) && !referencedByRemote.has(id)) {
        continue;
      }
      const pockets = mergePocketsForProject(
        b?.pockets,
        r.pockets,
        r.pockets,
        Boolean(b),
        pocketAliasMap,
      );
      const out = { ...r, pockets };
      if (!out.fieldAt) delete out.fieldAt;
      merged.push(out);
      continue;
    }

    if (l && r) {
      const title = String(resolveField("title", b, l, r) || l.title)
        .trim()
        .slice(0, PROJECT_TITLE_MAX);
      const rawColor = resolveField("color", b, l, r);
      const color = VALID_COLORS.includes(rawColor) ? rawColor : l.color;
      const status =
        resolveField("status", b, l, r) === "archived" ? "archived" : "active";
      const createdAt = minIso(l.createdAt, r.createdAt, EPOCH_ISO);
      const updatedAt = maxIso(l.updatedAt, r.updatedAt, createdAt);
      const rawArchivedAt = resolveField("archivedAt", b, l, r);
      const archivedAt =
        status === "archived"
          ? typeof rawArchivedAt === "string" && rawArchivedAt
            ? rawArchivedAt
            : updatedAt
          : null;
      const pockets = mergePocketsForProject(
        b?.pockets,
        l.pockets,
        r.pockets,
        Boolean(b),
        pocketAliasMap,
      );
      const fieldAt = mergeFieldAtMaps(l.fieldAt, r.fieldAt);
      const out = {
        id,
        title,
        color,
        status,
        createdAt,
        archivedAt,
        updatedAt,
        pockets,
      };
      if (fieldAt) out.fieldAt = fieldAt;
      merged.push(out);
    }
  }

  merged.sort((a, b) => {
    const diff = toMs(a.createdAt) - toMs(b.createdAt);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  // Enforce MAX_PROJECT_BAYS (4) active projects without ever deleting overflow projects.
  const activeProjects = merged.filter((proj) => proj.status === "active");
  if (activeProjects.length > MAX_PROJECT_BAYS) {
    const rankedActive = [...activeProjects].sort((a, b) => {
      const aHasRef =
        referencedByLocal.has(a.id) || referencedByRemote.has(a.id) ? 1 : 0;
      const bHasRef =
        referencedByLocal.has(b.id) || referencedByRemote.has(b.id) ? 1 : 0;
      if (aHasRef !== bHasRef) return bHasRef - aHasRef;
      const tsDiff = toMs(b.updatedAt) - toMs(a.updatedAt);
      if (tsDiff !== 0) return tsDiff;
      return a.id.localeCompare(b.id);
    });
    const keepActiveIds = new Set(
      rankedActive.slice(0, MAX_PROJECT_BAYS).map((proj) => proj.id),
    );
    for (const proj of merged) {
      if (proj.status === "active" && !keepActiveIds.has(proj.id)) {
        proj.status = "archived";
        proj.archivedAt = proj.updatedAt || proj.createdAt || EPOCH_ISO;
      }
    }
  }

  return { projects: merged, projectAliasMap, pocketAliasMap };
}

function indexActiveSideTasks(side, projectAliasMap, pocketAliasMap) {
  const byTaskKey = new Map();
  const idToTaskKey = new Map();
  let drawerOrder = 0;

  const ingest = (raw, placement) => {
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) return;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
    if (!id) return;
    const taskKey = taskKeyOf(raw) || id;

    const createdAt =
      typeof raw.createdAt === "string" && raw.createdAt
        ? raw.createdAt
        : typeof raw.parkedAt === "string" && raw.parkedAt
          ? raw.parkedAt
          : EPOCH_ISO;
    const parkedAt =
      typeof raw.parkedAt === "string" && raw.parkedAt ? raw.parkedAt : null;
    const updatedAt =
      typeof raw.updatedAt === "string" && raw.updatedAt
        ? raw.updatedAt
        : placement === "drawer"
          ? parkedAt || createdAt
          : createdAt;

    const normalized = {
      id,
      taskId: taskKey,
      ...taskPreferences(raw, placement === "drawer"),
      placement,
      slot:
        placement === "rope" &&
        Number.isInteger(Number(raw.slot)) &&
        Number(raw.slot) >= 1 &&
        Number(raw.slot) <= MAX_SLOTS
          ? Number(raw.slot)
          : null,
      title: raw.title.trim().slice(0, TITLE_MAX),
      detail:
        typeof raw.detail === "string" ? raw.detail.trim().slice(0, DETAIL_MAX) : "",
      color: VALID_COLORS.includes(raw.color) ? raw.color : null,
      source:
        typeof raw.source === "string" && raw.source.trim().length > 0
          ? raw.source.trim()
          : "manual",
      dailyId:
        typeof raw.dailyId === "string" && raw.dailyId.trim().length > 0
          ? raw.dailyId.trim()
          : null,
      projectId: remapId(raw.projectId, projectAliasMap),
      pocketId: remapId(raw.pocketId, pocketAliasMap),
      resonance: normalizeResonanceSafe(raw.resonance),
      reason:
        typeof raw.reason === "string"
          ? raw.reason.trim().slice(0, REASON_MAX)
          : "",
      createdAt,
      parkedAt,
      updatedAt,
      drawerOrder: placement === "drawer" ? drawerOrder++ : null,
      fieldAt: normalizeFieldAt(raw.fieldAt),
    };

    idToTaskKey.set(id, taskKey);
    const existing = byTaskKey.get(taskKey);
    if (!existing || getItemTimestamp(normalized) >= getItemTimestamp(existing)) {
      byTaskKey.set(taskKey, normalized);
    }
  };

  for (const note of side.notes) ingest(note, "rope");
  for (const item of side.drawer) ingest(item, "drawer");

  return { byTaskKey, idToTaskKey };
}

function indexHistorySide(historyArr, idToTaskKey, projectAliasMap, pocketAliasMap) {
  const byKey = new Map();
  if (!Array.isArray(historyArr)) return byKey;

  for (const raw of historyArr) {
    if (!raw || typeof raw !== "object") continue;
    const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
    const key =
      (typeof raw.taskId === "string" && raw.taskId.trim()) ||
      idToTaskKey.get(rawId) ||
      rawId;
    if (!key) continue;

    const entry = {
      ...cloneValue(raw),
      id: rawId || key,
      taskId: key,
      title:
        typeof raw.title === "string" ? raw.title.trim().slice(0, TITLE_MAX) : "",
      detail:
        typeof raw.detail === "string" ? raw.detail.trim().slice(0, DETAIL_MAX) : "",
      projectId: remapId(raw.projectId, projectAliasMap),
      pocketId: remapId(raw.pocketId, pocketAliasMap),
      resonance: normalizeResonanceSafe(raw.resonance),
      completedAt:
        typeof raw.completedAt === "string" && raw.completedAt
          ? raw.completedAt
          : EPOCH_ISO,
    };

    const existing = byKey.get(key);
    if (!existing || toMs(entry.completedAt) >= toMs(existing.completedAt)) {
      byKey.set(key, entry);
    }
  }
  return byKey;
}

function hasActiveTaskChangedFromBase(baseTask, candidateTask) {
  if (!baseTask || !candidateTask) return true;
  return (
    baseTask.placement !== candidateTask.placement ||
    baseTask.nextTaskId !== candidateTask.nextTaskId ||
    baseTask.deferredUntil !== candidateTask.deferredUntil ||
    baseTask.waitingForAgent !== candidateTask.waitingForAgent ||
    baseTask.title !== candidateTask.title ||
    baseTask.detail !== candidateTask.detail ||
    baseTask.color !== candidateTask.color ||
    baseTask.projectId !== candidateTask.projectId ||
    baseTask.pocketId !== candidateTask.pocketId ||
    baseTask.reason !== candidateTask.reason ||
    !deepEqual(baseTask.resonance, candidateTask.resonance)
  );
}

function mergeDaily(hasBase, baseDailyRaw, localDailyRaw, remoteDailyRaw) {
  const toDailyMap = (arr) => {
    const map = new Map();
    if (!Array.isArray(arr)) return map;
    for (const raw of arr) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const title =
        typeof raw.title === "string" ? raw.title.trim().slice(0, TITLE_MAX) : "";
      if (!id || !title) continue;
      const createdAt =
        typeof raw.createdAt === "string" ? raw.createdAt : EPOCH_ISO;
      const updatedAt =
        typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
      map.set(id, {
        id,
        title,
        detail:
          typeof raw.detail === "string"
            ? raw.detail.trim().slice(0, DETAIL_MAX)
            : "",
        source:
          typeof raw.source === "string" && raw.source.trim()
            ? raw.source.trim()
            : "manual",
        createdAt,
        updatedAt,
        completedDates: normalizeDateList(raw.completedDates),
        skippedDates: normalizeDateList(raw.skippedDates),
        fieldAt: normalizeFieldAt(raw.fieldAt),
      });
    }
    return map;
  };

  const baseMap = toDailyMap(baseDailyRaw);
  const localMap = toDailyMap(localDailyRaw);
  const remoteMap = toDailyMap(remoteDailyRaw);

  const dateStatusOf = (item, dateKey) => {
    if (!item) return "pending";
    if (item.completedDates.includes(dateKey)) return "done";
    if (item.skippedDates.includes(dateKey)) return "skipped";
    return "pending";
  };

  const rankStatus = { pending: 0, skipped: 1, done: 2 };

  const dailyChangedFromBase = (b, candidate) => {
    if (!b || !candidate) return true;
    return (
      b.title !== candidate.title ||
      b.detail !== candidate.detail ||
      !deepEqual(b.completedDates, candidate.completedDates) ||
      !deepEqual(b.skippedDates, candidate.skippedDates)
    );
  };

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const merged = [];

  for (const id of allIds) {
    const b = hasBase ? baseMap.get(id) || null : null;
    const l = localMap.get(id) || null;
    const r = remoteMap.get(id) || null;

    if (l && !r) {
      if (hasBase && b && !dailyChangedFromBase(b, l)) continue;
      const out = { ...l };
      if (!out.fieldAt) delete out.fieldAt;
      merged.push(out);
      continue;
    }
    if (r && !l) {
      if (hasBase && b && !dailyChangedFromBase(b, r)) continue;
      const out = { ...r };
      if (!out.fieldAt) delete out.fieldAt;
      merged.push(out);
      continue;
    }
    if (l && r) {
      const title = String(resolveField("title", b, l, r) || l.title)
        .trim()
        .slice(0, TITLE_MAX);
      const detail = String(resolveField("detail", b, l, r) ?? "")
        .trim()
        .slice(0, DETAIL_MAX);
      const source = String(resolveField("source", b, l, r) || l.source || "manual").trim();
      const createdAt = minIso(l.createdAt, r.createdAt, EPOCH_ISO);
      const updatedAt = maxIso(l.updatedAt, r.updatedAt, createdAt);

      const allDates = new Set([
        ...(b?.completedDates || []),
        ...(b?.skippedDates || []),
        ...l.completedDates,
        ...l.skippedDates,
        ...r.completedDates,
        ...r.skippedDates,
      ]);

      const completedDates = [];
      const skippedDates = [];
      for (const dateKey of allDates) {
        const bStatus = dateStatusOf(b, dateKey);
        const lStatus = dateStatusOf(l, dateKey);
        const rStatus = dateStatusOf(r, dateKey);
        let finalStatus;
        if (lStatus === rStatus) {
          finalStatus = lStatus;
        } else if (b && lStatus !== bStatus && rStatus === bStatus) {
          finalStatus = lStatus;
        } else if (b && rStatus !== bStatus && lStatus === bStatus) {
          finalStatus = rStatus;
        } else {
          // Completion wins over skipped/pending when edited concurrently offline.
          finalStatus =
            rankStatus[lStatus] >= rankStatus[rStatus] ? lStatus : rStatus;
        }
        if (finalStatus === "done") completedDates.push(dateKey);
        else if (finalStatus === "skipped") skippedDates.push(dateKey);
      }

      const fieldAt = mergeFieldAtMaps(l.fieldAt, r.fieldAt);
      const out = {
        id,
        title,
        detail,
        source,
        createdAt,
        updatedAt,
        completedDates: normalizeDateList(completedDates),
        skippedDates: normalizeDateList(skippedDates),
      };
      if (fieldAt) out.fieldAt = fieldAt;
      merged.push(out);
    }
  }

  merged.sort((a, b) => {
    const diff = toMs(a.createdAt) - toMs(b.createdAt);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  return merged;
}

/**
 * Pure, deterministic, commutative structured 3-way / 2-way JSON merger for
 * Focus-Line data (`notes`, `drawer`, `history`, `projects`, `daily`).
 *
 * @param {{
 *   base?: object | null,
 *   local: object,
 *   remote: object,
 * }} input
 */
export function mergeFocusData({ base = null, local, remote }) {
  const hasBase = Boolean(base && typeof base === "object");
  const baseSide = normalizeSnapshotSide(base);
  const localSide = normalizeSnapshotSide(local);
  const remoteSide = normalizeSnapshotSide(remote);

  // 1. Projects & Pockets
  const { projects: mergedProjects, projectAliasMap, pocketAliasMap } =
    mergeProjects(
      hasBase,
      baseSide.projects,
      localSide.projects,
      remoteSide.projects,
      localSide,
      remoteSide,
    );
  const validProjectMap = new Map(mergedProjects.map((p) => [p.id, p]));

  // 2. Index active tasks (notes + drawer) across base / local / remote
  const baseActive = indexActiveSideTasks(
    baseSide,
    projectAliasMap,
    pocketAliasMap,
  );
  const localActive = indexActiveSideTasks(
    localSide,
    projectAliasMap,
    pocketAliasMap,
  );
  const remoteActive = indexActiveSideTasks(
    remoteSide,
    projectAliasMap,
    pocketAliasMap,
  );

  const combinedIdToTaskKey = new Map([
    ...baseActive.idToTaskKey,
    ...localActive.idToTaskKey,
    ...remoteActive.idToTaskKey,
  ]);

  // 3. Merge history & resolve completion state (Completion Wins + ID/TaskId Dedup)
  const baseHistory = indexHistorySide(
    baseSide.history,
    combinedIdToTaskKey,
    projectAliasMap,
    pocketAliasMap,
  );
  const localHistory = indexHistorySide(
    localSide.history,
    combinedIdToTaskKey,
    projectAliasMap,
    pocketAliasMap,
  );
  const remoteHistory = indexHistorySide(
    remoteSide.history,
    combinedIdToTaskKey,
    projectAliasMap,
    pocketAliasMap,
  );

  const effectiveCompletedKeys = new Set();
  const mergedHistoryMap = new Map();
  let completedResolvedCount = 0;

  const allHistoryKeys = new Set([
    ...localHistory.keys(),
    ...remoteHistory.keys(),
  ]);

  for (const key of allHistoryKeys) {
    const bHist = hasBase ? baseHistory.get(key) || null : null;
    const lHist = localHistory.get(key) || null;
    const rHist = remoteHistory.get(key) || null;
    const bTask = hasBase ? baseActive.byTaskKey.get(key) || null : null;
    const lTask = localActive.byTaskKey.get(key) || null;
    const rTask = remoteActive.byTaskKey.get(key) || null;

    // 3-way explicit undo check: already completed in base, uncompleted back to
    // active drawer on one device while untouched on the other device.
    if (hasBase && bHist) {
      const localUndid = !lHist && Boolean(lTask);
      const remoteUndid = !rHist && Boolean(rTask);
      const localRecompleted =
        Boolean(lHist) && lHist.completedAt !== bHist.completedAt;
      const remoteRecompleted =
        Boolean(rHist) && rHist.completedAt !== bHist.completedAt;

      if ((localUndid && !remoteRecompleted) || (remoteUndid && !localRecompleted)) {
        continue;
      }
    }

    // Completion State Wins!
    effectiveCompletedKeys.add(key);
    if (lHist?.id) effectiveCompletedKeys.add(lHist.id);
    if (rHist?.id) effectiveCompletedKeys.add(rHist.id);
    if (lTask?.id) effectiveCompletedKeys.add(lTask.id);
    if (rTask?.id) effectiveCompletedKeys.add(rTask.id);

    if ((lHist && rTask && !rHist) || (rHist && lTask && !lHist)) {
      completedResolvedCount += 1;
    }

    let winningHist;
    if (lHist && rHist) {
      const lMs = toMs(lHist.completedAt);
      const rMs = toMs(rHist.completedAt);
      winningHist =
        lMs !== rMs
          ? lMs > rMs
            ? cloneValue(lHist)
            : cloneValue(rHist)
          : canonicalJson(lHist) >= canonicalJson(rHist)
            ? cloneValue(lHist)
            : cloneValue(rHist);
    } else {
      winningHist = cloneValue(lHist || rHist);
    }

    // Preserve any concurrent field edits made on the active note before/around completion.
    const baseRef = bTask || bHist || null;
    const localRef = lTask || lHist || null;
    const remoteRef = rTask || rHist || null;
    if (localRef && remoteRef) {
      const mergedTitle = resolveField("title", baseRef, localRef, remoteRef);
      if (typeof mergedTitle === "string" && mergedTitle.trim()) {
        winningHist.title = mergedTitle.trim().slice(0, TITLE_MAX);
      }
      const mergedDetail = resolveField("detail", baseRef, localRef, remoteRef);
      if (typeof mergedDetail === "string") {
        winningHist.detail = mergedDetail.trim().slice(0, DETAIL_MAX);
      }
      const mergedResonance = resolveField(
        "resonance",
        baseRef,
        localRef,
        remoteRef,
      );
      winningHist.resonance = normalizeResonanceSafe(mergedResonance);
    }

    mergedHistoryMap.set(key, winningHist);
  }

  // Deduplicate history strictly by both taskKey and entry.id, sort chronologically, cap at 100.
  const seenHistoryIds = new Set();
  const mergedHistoryAll = [...mergedHistoryMap.values()].sort((a, b) => {
    const diff = toMs(a.completedAt) - toMs(b.completedAt);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });
  const mergedHistory = [];
  for (const entry of mergedHistoryAll) {
    if (seenHistoryIds.has(entry.id)) continue;
    seenHistoryIds.add(entry.id);
    mergedHistory.push(entry);
  }
  const cappedHistory = mergedHistory.slice(-HISTORY_LIMIT);

  // 4. Merge Daily Rituals
  const mergedDaily = mergeDaily(
    hasBase,
    baseSide.daily,
    localSide.daily,
    remoteSide.daily,
  );
  const validDailyIds = new Set(mergedDaily.map((d) => d.id));

  // 5. Merge Active Tasks (Notes + Drawer)
  const allActiveKeys = new Set([
    ...localActive.byTaskKey.keys(),
    ...remoteActive.byTaskKey.keys(),
  ]);

  const survivingActive = [];

  for (const key of allActiveKeys) {
    const b = hasBase ? baseActive.byTaskKey.get(key) || null : null;
    const l = localActive.byTaskKey.get(key) || null;
    const r = remoteActive.byTaskKey.get(key) || null;

    if (
      effectiveCompletedKeys.has(key) ||
      (l && effectiveCompletedKeys.has(l.id)) ||
      (r && effectiveCompletedKeys.has(r.id))
    ) {
      continue;
    }

    if (l && !r) {
      if (hasBase && b && !hasActiveTaskChangedFromBase(b, l)) {
        // Explicitly removed on remote and untouched on local.
        continue;
      }
      survivingActive.push(cloneValue(l));
      continue;
    }

    if (r && !l) {
      if (hasBase && b && !hasActiveTaskChangedFromBase(b, r)) {
        // Explicitly removed on local and untouched on remote.
        continue;
      }
      survivingActive.push(cloneValue(r));
      continue;
    }

    if (l && r) {
      const placement =
        resolveField("placement", b, l, r) === "drawer" ? "drawer" : "rope";
      const title = String(resolveField("title", b, l, r) || l.title)
        .trim()
        .slice(0, TITLE_MAX);
      const detail = String(resolveField("detail", b, l, r) ?? "")
        .trim()
        .slice(0, DETAIL_MAX);
      const rawColor = resolveField("color", b, l, r);
      const color = VALID_COLORS.includes(rawColor) ? rawColor : null;
      const source = String(
        resolveField("source", b, l, r) || l.source || "manual",
      ).trim();
      const dailyId = resolveField("dailyId", b, l, r) || null;
      const projectId = resolveField("projectId", b, l, r) || null;
      const pocketId = resolveField("pocketId", b, l, r) || null;
      const resonance = normalizeResonanceSafe(
        resolveField("resonance", b, l, r),
      );
      const reason = String(resolveField("reason", b, l, r) ?? "")
        .trim()
        .slice(0, REASON_MAX);
      const slotCandidate = resolveField("slot", b, l, r);
      const slot =
        Number.isInteger(slotCandidate) &&
        slotCandidate >= 1 &&
        slotCandidate <= MAX_SLOTS
          ? slotCandidate
          : l.slot || r.slot || null;

      const createdAt = minIso(l.createdAt, r.createdAt, EPOCH_ISO);
      const updatedAt = maxIso(l.updatedAt, r.updatedAt, createdAt);
      const parkedAt =
        placement === "drawer"
          ? maxIso(l.parkedAt, r.parkedAt, updatedAt)
          : null;

      // Pick appropriate ID prefix for current placement while preserving taskId lineage.
      let chosenId;
      if (placement === "rope") {
        if (l.id.startsWith("note_") && r.id.startsWith("note_")) {
          chosenId = l.id <= r.id ? l.id : r.id;
        } else if (l.id.startsWith("note_")) {
          chosenId = l.id;
        } else if (r.id.startsWith("note_")) {
          chosenId = r.id;
        } else {
          chosenId = `note_${cleanIdSuffix(key)}`;
        }
      } else if (l.id.startsWith("drawer_") && r.id.startsWith("drawer_")) {
        chosenId = l.id <= r.id ? l.id : r.id;
      } else if (l.id.startsWith("drawer_")) {
        chosenId = l.id;
      } else if (r.id.startsWith("drawer_")) {
        chosenId = r.id;
      } else {
        chosenId = `drawer_${cleanIdSuffix(key)}`;
      }

      survivingActive.push({
        id: chosenId,
        taskId: key,
        nextTaskId: resolveTaskPreference("nextTaskId", b, l, r),
        deferredUntil: resolveTaskPreference("deferredUntil", b, l, r),
        waitingForAgent: resolveTaskPreference("waitingForAgent", b, l, r),
        placement,
        slot,
        title,
        detail,
        color,
        source,
        dailyId,
        projectId,
        pocketId,
        resonance,
        reason,
        createdAt,
        parkedAt,
        updatedAt,
        fieldAt: mergeFieldAtMaps(l.fieldAt, r.fieldAt),
      });
    }
  }

  // Sanitize references against merged projects/pockets/daily.
  const sanitizeRefs = (item) => {
    const project = item.projectId ? validProjectMap.get(item.projectId) || null : null;
    if (!project) {
      item.projectId = null;
      item.pocketId = null;
    } else if (
      item.pocketId &&
      !(project.pockets || []).some((p) => p.id === item.pocketId)
    ) {
      item.pocketId = null;
    }
    if (item.dailyId && !validDailyIds.has(item.dailyId)) {
      item.dailyId = null;
    }
    return project;
  };

  const ropeCandidates = survivingActive.filter((t) => t.placement === "rope");
  const drawerCandidates = survivingActive.filter((t) => t.placement === "drawer");

  // 6. Enforce hard MAX_SLOTS (3) on clothesline: keep newest 3, gently park overflow into drawer!
  ropeCandidates.sort((a, b) => {
    const tsDiff =
      toMs(b.updatedAt || b.createdAt) - toMs(a.updatedAt || a.createdAt);
    if (tsDiff !== 0) return tsDiff;
    const createDiff = toMs(b.createdAt) - toMs(a.createdAt);
    if (createDiff !== 0) return createDiff;
    return String(a.taskId || a.id).localeCompare(String(b.taskId || b.id));
  });

  const keptRopeRaw = ropeCandidates.slice(0, MAX_SLOTS);
  const overflowRopeRaw = ropeCandidates.slice(MAX_SLOTS);

  // Assign unique slots 1..3 deterministically (newest notes get first claim on their preferred slot).
  const usedSlots = new Set();
  const pendingSlotNotes = [];
  for (const item of keptRopeRaw) {
    if (
      Number.isInteger(item.slot) &&
      item.slot >= 1 &&
      item.slot <= MAX_SLOTS &&
      !usedSlots.has(item.slot)
    ) {
      usedSlots.add(item.slot);
    } else {
      pendingSlotNotes.push(item);
    }
  }
  for (const item of pendingSlotNotes) {
    const freeSlot = [1, 2, 3].find((s) => !usedSlots.has(s));
    item.slot = freeSlot;
    usedSlots.add(freeSlot);
  }

  const seenNoteIds = new Set();
  const mergedNotes = keptRopeRaw
    .map((item) => {
      const project = sanitizeRefs(item);
      let noteId = item.id.startsWith("note_")
        ? item.id
        : `note_${cleanIdSuffix(item.id)}`;
      if (seenNoteIds.has(noteId)) {
        noteId = `note_${cleanIdSuffix(item.taskId)}_${item.slot}`;
      }
      seenNoteIds.add(noteId);

      const chosenColor = VALID_COLORS.includes(item.color)
        ? item.color
        : project && VALID_COLORS.includes(project.color)
          ? project.color
          : DEFAULT_SLOT_COLORS[item.slot];

      const noteObj = {
        ...taskPreferences(item, false),
        id: noteId,
        taskId: item.taskId || noteId,
        slot: item.slot,
        title: item.title,
        detail: item.detail || "",
        color: chosenColor,
        source: item.source || "manual",
        dailyId: item.dailyId || null,
        projectId: item.projectId || null,
        pocketId: item.pocketId || null,
        resonance: item.resonance || null,
        createdAt: item.createdAt || EPOCH_ISO,
        updatedAt: item.updatedAt || item.createdAt || EPOCH_ISO,
      };
      if (item.fieldAt) noteObj.fieldAt = item.fieldAt;
      return noteObj;
    })
    .sort((a, b) => a.slot - b.slot);

  const seenDrawerIds = new Set();
  const makeDrawerEntry = (item, isOverflow = false) => {
    const project = sanitizeRefs(item);
    let drawerId = item.id.startsWith("drawer_")
      ? item.id
      : `drawer_${cleanIdSuffix(item.id)}`;
    let counter = 2;
    while (seenDrawerIds.has(drawerId)) {
      drawerId = `drawer_${cleanIdSuffix(item.taskId || item.id)}_${counter++}`;
    }
    seenDrawerIds.add(drawerId);

    const parkedAt = isOverflow
      ? item.updatedAt || item.createdAt || EPOCH_ISO
      : item.parkedAt || item.updatedAt || item.createdAt || EPOCH_ISO;
    const updatedAt = maxIso(item.updatedAt, parkedAt, EPOCH_ISO);
    const chosenColor = VALID_COLORS.includes(item.color)
      ? item.color
      : project && VALID_COLORS.includes(project.color)
        ? project.color
        : null;

    const drawerObj = {
      ...taskPreferences(item, true),
      id: drawerId,
      taskId: item.taskId || item.id,
      title: item.title,
      detail: item.detail || "",
      color: chosenColor,
      projectId: item.projectId || null,
      pocketId: item.pocketId || null,
      resonance: item.resonance || null,
      source: item.source || "manual",
      parkedAt,
      updatedAt,
      reason: isOverflow
        ? item.reason || OVERFLOW_DRAWER_REASON
        : item.reason || "",
    };
    if (item.fieldAt) drawerObj.fieldAt = item.fieldAt;
    return drawerObj;
  };

  // Sort existing drawer candidates deterministically by (base drawer order if in base, else parkedAt asc, id asc).
  drawerCandidates.sort((a, b) => {
    const baseA = hasBase ? baseActive.byTaskKey.get(a.taskId) : null;
    const baseB = hasBase ? baseActive.byTaskKey.get(b.taskId) : null;
    if (
      baseA?.drawerOrder !== null &&
      baseA?.drawerOrder !== undefined &&
      baseB?.drawerOrder !== null &&
      baseB?.drawerOrder !== undefined &&
      baseA.drawerOrder !== baseB.drawerOrder
    ) {
      return baseA.drawerOrder - baseB.drawerOrder;
    }
    const tsDiff =
      toMs(a.parkedAt || a.createdAt) - toMs(b.parkedAt || b.createdAt);
    if (tsDiff !== 0) return tsDiff;
    return String(a.taskId || a.id).localeCompare(String(b.taskId || b.id));
  });

  const overflowDrawerItems = overflowRopeRaw.map((item) =>
    makeDrawerEntry(item, true),
  );
  const regularDrawerItems = drawerCandidates.map((item) =>
    makeDrawerEntry(item, false),
  );

  // Place overflow rope items at the front of the wooden case so they are never buried.
  const mergedDrawer = [...overflowDrawerItems, ...regularDrawerItems];

  return {
    data: {
      notes: mergedNotes,
      drawer: mergedDrawer,
      history: cappedHistory,
      projects: mergedProjects,
      daily: mergedDaily,
    },
    summary: {
      overflowToDrawerCount: overflowDrawerItems.length,
      overflowTitles: overflowDrawerItems.map((item) => item.title),
      completedResolvedCount,
      notesCount: mergedNotes.length,
      drawerCount: mergedDrawer.length,
      historyCount: cappedHistory.length,
      projectsCount: mergedProjects.length,
      dailyCount: mergedDaily.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Remote Security Guardrails & Git Plumbing Helpers
// ---------------------------------------------------------------------------

export function normalizeGitRemoteForCompare(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  const sshMatch = /^git@([^:]+):(.+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch) {
    return `${sshMatch[1].toLowerCase()}/${sshMatch[2].replace(/^\/+/, "").toLowerCase()}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname && parsed.pathname) {
      const cleanPath = parsed.pathname
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .replace(/\.git$/i, "");
      return `${parsed.hostname.toLowerCase()}/${cleanPath.toLowerCase()}`;
    }
  } catch {
    // Local file path or scp-like syntax.
  }

  return path
    .resolve(trimmed)
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

export function extractGitHubRepoSlug(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  const sshMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (sshMatch) return sshMatch[1];

  const httpsMatch =
    /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (httpsMatch) return httpsMatch[1];

  return null;
}

export function isForbiddenCodeRepoRemote(remoteUrl, codeRepoOriginUrl = "") {
  const normRemote = normalizeGitRemoteForCompare(remoteUrl);
  if (!normRemote) return true;

  if (codeRepoOriginUrl) {
    const normCode = normalizeGitRemoteForCompare(codeRepoOriginUrl);
    if (normCode && normRemote === normCode) return true;
  }

  // Hard block any remote whose repo slug is literally `*/focus-line`.
  if (/^github\.com\/[^/]+\/focus-line$/i.test(normRemote)) {
    return true;
  }

  return false;
}

function isNetworkOrOfflineGitError(message) {
  const text = String(message || "");
  return /could not resolve host|unable to access|failed to connect|connection timed out|timed out|network is unreachable|connection was reset|connection refused|operation timed out|recv failure|ssl_error_syscall|eof|no such host|temporary failure in name resolution|could not read from remote repository/i.test(
    text,
  );
}

function execCommand(bin, args, { cwd, timeoutMs = 20_000, envExtra = {} } = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      LC_ALL: "C.UTF-8",
      ...envExtra,
    };
    execFile(
      bin,
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
          killed: Boolean(error?.killed),
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error,
        });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// FocusSyncManager
// ---------------------------------------------------------------------------

export class FocusSyncManager extends EventEmitter {
  /**
   * @param {{
   *   store: import("./store.mjs").FocusStore,
   *   projectRoot?: string,
   *   debounceMs?: number,
   *   intervalMs?: number,
   *   offlineProbeMs?: number,
   *   gitTimeoutMs?: number,
   *   probeConnectivity?: () => Promise<boolean>,
   * }} options
   */
  constructor({
    store,
    projectRoot = PROJECT_ROOT,
    debounceMs,
    intervalMs,
    offlineProbeMs = DEFAULT_OFFLINE_PROBE_MS,
    gitTimeoutMs = 20_000,
    probeConnectivity = null,
  }) {
    super();
    if (!store) {
      throw new Error("FocusSyncManager requires a FocusStore instance");
    }

    this.store = store;
    this.projectRoot = path.resolve(projectRoot);
    this.dataDir = path.resolve(store.dataDir);
    this.configFile = path.join(this.dataDir, SYNC_CONFIG_FILENAME);
    this.stateFile = path.join(this.dataDir, SYNC_STATE_FILENAME);

    this.defaultDebounceMs =
      Number.isInteger(debounceMs) && debounceMs >= 50
        ? debounceMs
        : Number.parseInt(process.env.FOCUS_LINE_SYNC_DEBOUNCE_MS || "", 10) ||
          DEFAULT_SYNC_DEBOUNCE_MS;
    this.defaultIntervalMs =
      Number.isInteger(intervalMs) && intervalMs >= 500
        ? intervalMs
        : Number.parseInt(process.env.FOCUS_LINE_SYNC_INTERVAL_MS || "", 10) ||
          DEFAULT_SYNC_INTERVAL_MS;
    this.offlineProbeMs = offlineProbeMs;
    this.gitTimeoutMs = gitTimeoutMs;
    this._customProbeConnectivity = probeConnectivity;

    this.config = {
      enabled: false,
      remoteUrl: "",
      branch: DEFAULT_SYNC_BRANCH,
      deviceName: process.env.FOCUS_LINE_SYNC_DEVICE || os.hostname() || process.platform,
      debounceMs: this.defaultDebounceMs,
      intervalMs: this.defaultIntervalMs,
    };

    this.runtime = {
      state: "disabled", // disabled | idle | syncing | synced | offline | error
      offline: false,
      pendingLocalChanges: false,
      lastSyncedAt: null,
      lastAttemptAt: null,
      lastReason: null,
      lastError: null,
      lastMergeSummary: null,
      headCommit: null,
      remoteCommit: null,
    };

    this._started = false;
    this._configLoaded = false;
    this._debounceTimer = null;
    this._pollTimer = null;
    this._offlineProbeTimer = null;
    this._startupTimer = null;
    this._storeHandlers = [];
    this._activeSyncPromise = null;
    this._queuedSyncReason = null;
    this._cachedCodeOriginUrl = undefined;
    this._repoInitializedKey = null;
  }

  // ---------------------------------------------------------------------------
  // Config & Status
  // ---------------------------------------------------------------------------

  async ensureConfigLoaded() {
    if (this._configLoaded) return this.config;
    await this.reloadConfig();
    return this.config;
  }

  async reloadConfig() {
    let diskConfig = {};
    try {
      const raw = await fs.readFile(this.configFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        diskConfig = parsed;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        // Ignore malformed config file and fall back safely.
      }
    }

    try {
      const rawState = await fs.readFile(this.stateFile, "utf8");
      const parsedState = JSON.parse(rawState);
      if (parsedState && typeof parsedState === "object") {
        if (typeof parsedState.lastSyncedAt === "string") {
          this.runtime.lastSyncedAt = parsedState.lastSyncedAt;
        }
        if (typeof parsedState.headCommit === "string") {
          this.runtime.headCommit = parsedState.headCommit;
        }
        if (typeof parsedState.remoteCommit === "string") {
          this.runtime.remoteCommit = parsedState.remoteCommit;
        }
        if (typeof parsedState.pendingLocalChanges === "boolean") {
          this.runtime.pendingLocalChanges = parsedState.pendingLocalChanges;
        }
      }
    } catch {
      // Optional runtime state cache.
    }

    const envRemote = (process.env.FOCUS_LINE_SYNC_REMOTE || "").trim();
    const envEnabledRaw = (process.env.FOCUS_LINE_SYNC_ENABLED || "")
      .trim()
      .toLowerCase();

    const remoteUrl =
      envRemote ||
      (typeof diskConfig.remoteUrl === "string" ? diskConfig.remoteUrl.trim() : "");

    let enabled = Boolean(diskConfig.enabled && remoteUrl);
    if (envEnabledRaw === "1" || envEnabledRaw === "true") {
      enabled = Boolean(remoteUrl);
    } else if (envEnabledRaw === "0" || envEnabledRaw === "false") {
      enabled = false;
    } else if (envRemote && diskConfig.enabled === undefined) {
      enabled = true;
    }

    const debounceMs =
      Number.isInteger(diskConfig.debounceMs) && diskConfig.debounceMs >= 50
        ? diskConfig.debounceMs
        : this.defaultDebounceMs;
    const intervalMs =
      Number.isInteger(diskConfig.intervalMs) && diskConfig.intervalMs >= 500
        ? diskConfig.intervalMs
        : this.defaultIntervalMs;

    this.config = {
      enabled,
      remoteUrl,
      branch:
        typeof diskConfig.branch === "string" && diskConfig.branch.trim()
          ? diskConfig.branch.trim()
          : DEFAULT_SYNC_BRANCH,
      deviceName:
        (process.env.FOCUS_LINE_SYNC_DEVICE || "").trim() ||
        (typeof diskConfig.deviceName === "string" && diskConfig.deviceName.trim()
          ? diskConfig.deviceName.trim()
          : os.hostname() || process.platform),
      debounceMs,
      intervalMs,
    };

    this._configLoaded = true;
    if (!this.config.enabled) {
      this.runtime.state = "disabled";
    } else if (this.runtime.state === "disabled") {
      this.runtime.state = this.runtime.lastSyncedAt ? "synced" : "idle";
    }

    return this.config;
  }

  async _saveConfig() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(
      this.configFile,
      `${JSON.stringify(this.config, null, 2)}\n`,
      "utf8",
    );
  }

  async _saveRuntimeState() {
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      await fs.writeFile(
        this.stateFile,
        `${JSON.stringify(
          {
            lastSyncedAt: this.runtime.lastSyncedAt,
            lastAttemptAt: this.runtime.lastAttemptAt,
            headCommit: this.runtime.headCommit,
            remoteCommit: this.runtime.remoteCommit,
            pendingLocalChanges: this.runtime.pendingLocalChanges,
            offline: this.runtime.offline,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    } catch {
      // Non-fatal diagnostic cache.
    }
  }

  async getStatus() {
    await this.ensureConfigLoaded();
    const hasGitDir = await this._hasIsolatedGitRepo();
    if (hasGitDir && !this.runtime.headCommit) {
      this.runtime.headCommit = await this._revParse("HEAD");
      this.runtime.remoteCommit = await this._revParse(
        `refs/remotes/origin/${this.config.branch}`,
      );
    }
    return {
      ok: true,
      enabled: this.config.enabled,
      state: this.config.enabled ? this.runtime.state : "disabled",
      offline: this.runtime.offline,
      pendingLocalChanges: this.runtime.pendingLocalChanges,
      remoteUrl: this.config.remoteUrl || null,
      branch: this.config.branch,
      deviceName: this.config.deviceName,
      debounceMs: this.config.debounceMs,
      intervalMs: this.config.intervalMs,
      dataDir: this.dataDir,
      isolatedGitInitialized: hasGitDir,
      headCommit: this.runtime.headCommit,
      remoteCommit: this.runtime.remoteCommit,
      lastSyncedAt: this.runtime.lastSyncedAt,
      lastAttemptAt: this.runtime.lastAttemptAt,
      lastReason: this.runtime.lastReason,
      lastError: this.runtime.lastError,
      lastMergeSummary: this.runtime.lastMergeSummary,
    };
  }

  _emitStatus() {
    this.emit("status", {
      enabled: this.config.enabled,
      state: this.config.enabled ? this.runtime.state : "disabled",
      offline: this.runtime.offline,
      pendingLocalChanges: this.runtime.pendingLocalChanges,
      remoteUrl: this.config.remoteUrl || null,
      branch: this.config.branch,
      deviceName: this.config.deviceName,
      headCommit: this.runtime.headCommit,
      remoteCommit: this.runtime.remoteCommit,
      lastSyncedAt: this.runtime.lastSyncedAt,
      lastAttemptAt: this.runtime.lastAttemptAt,
      lastReason: this.runtime.lastReason,
      lastError: this.runtime.lastError,
      lastMergeSummary: this.runtime.lastMergeSummary,
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle: Auto-Sync Watchers (Debounced Mutation + Poll + Network Recovery)
  // ---------------------------------------------------------------------------

  async start() {
    await this.ensureConfigLoaded();
    if (this._started) {
      this._refreshTimers();
      return;
    }
    this._started = true;

    for (const eventName of STORE_MUTATION_EVENTS) {
      const handler = () => {
        if (this.store._applyingRemoteSync) return;
        this.runtime.pendingLocalChanges = true;
        if (this.config.enabled) {
          this.scheduleDebouncedSync(`store:${eventName}`);
        }
      };
      this.store.on(eventName, handler);
      this._storeHandlers.push([eventName, handler]);
    }

    this._refreshTimers();

    if (this.config.enabled && this.config.remoteUrl) {
      this._startupTimer = setTimeout(() => {
        this._startupTimer = null;
        if (this._started && this.config.enabled) {
          void this.syncNow({ reason: "startup" });
        }
      }, 650);
      if (typeof this._startupTimer.unref === "function") {
        this._startupTimer.unref();
      }
    }
  }

  async stop() {
    this._started = false;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._offlineProbeTimer) {
      clearInterval(this._offlineProbeTimer);
      this._offlineProbeTimer = null;
    }
    if (this._startupTimer) {
      clearTimeout(this._startupTimer);
      this._startupTimer = null;
    }
    for (const [eventName, handler] of this._storeHandlers) {
      this.store.off(eventName, handler);
    }
    this._storeHandlers = [];

    if (this._activeSyncPromise) {
      try {
        await this._activeSyncPromise;
      } catch {
        // Ignore shutdown errors.
      }
    }
  }

  _refreshTimers() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (!this._started || !this.config.enabled || !this.config.remoteUrl) {
      this._stopOfflineRecoveryProbe();
      return;
    }

    this._pollTimer = setInterval(() => {
      if (this._started && this.config.enabled) {
        void this.syncNow({ reason: "poll" });
      }
    }, this.config.intervalMs);
    if (typeof this._pollTimer.unref === "function") {
      this._pollTimer.unref();
    }
  }

  _startOfflineRecoveryProbe() {
    if (this._offlineProbeTimer || !this._started || !this.config.enabled) {
      return;
    }
    this._offlineProbeTimer = setInterval(async () => {
      if (!this._started || !this.config.enabled || !this.runtime.offline) {
        this._stopOfflineRecoveryProbe();
        return;
      }
      const reachable = await this._probeRemoteConnectivity();
      if (reachable && this._started && this.config.enabled) {
        this._stopOfflineRecoveryProbe();
        void this.syncNow({ reason: "network_recovered" });
      }
    }, this.offlineProbeMs);
    if (typeof this._offlineProbeTimer.unref === "function") {
      this._offlineProbeTimer.unref();
    }
  }

  _stopOfflineRecoveryProbe() {
    if (this._offlineProbeTimer) {
      clearInterval(this._offlineProbeTimer);
      this._offlineProbeTimer = null;
    }
  }

  async _probeRemoteConnectivity() {
    if (typeof this._customProbeConnectivity === "function") {
      try {
        return Boolean(await this._customProbeConnectivity());
      } catch {
        return false;
      }
    }

    const remoteUrl = this.config.remoteUrl || "";
    if (!remoteUrl) return false;

    const githubSlug = extractGitHubRepoSlug(remoteUrl);
    if (githubSlug) {
      return new Promise((resolve) => {
        dns.lookup("github.com", (err) => resolve(!err));
      });
    }

    try {
      const parsed = new URL(remoteUrl);
      if (parsed.hostname) {
        return new Promise((resolve) => {
          dns.lookup(parsed.hostname, (err) => resolve(!err));
        });
      }
    } catch {
      // Local filesystem bare repo path.
    }

    try {
      await fs.stat(remoteUrl);
      return true;
    } catch {
      return false;
    }
  }

  scheduleDebouncedSync(reason = "local_change") {
    if (!this.config.enabled || !this.config.remoteUrl) return;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      if (this.config.enabled) {
        void this.syncNow({ reason });
      }
    }, this.config.debounceMs);
    if (typeof this._debounceTimer.unref === "function") {
      this._debounceTimer.unref();
    }
  }

  // ---------------------------------------------------------------------------
  // Initialization & Security Guardrails
  // ---------------------------------------------------------------------------

  async setEnabled(enabled) {
    await this.ensureConfigLoaded();
    if (enabled && !this.config.remoteUrl) {
      return {
        ok: false,
        status: 400,
        code: "SYNC_NOT_CONFIGURED",
        error: "尚未配置私有同步数据仓库，请先运行 focus-line sync init",
      };
    }
    this.config.enabled = Boolean(enabled);
    await this._saveConfig();
    this.runtime.state = this.config.enabled ? "idle" : "disabled";
    this._refreshTimers();
    this._emitStatus();

    if (this.config.enabled) {
      return this.syncNow({ reason: "resume" });
    }
    return this.getStatus();
  }

  async initSync({
    remoteUrl = "",
    repo = "",
    createPrivate = true,
    branch = DEFAULT_SYNC_BRANCH,
    deviceName,
    debounceMs,
    intervalMs,
    verifyGitHubPrivate = true,
  } = {}) {
    await this.ensureConfigLoaded();

    // Guardrail 1: dataDir MUST NOT be the code repo root.
    if (
      path.resolve(this.dataDir).toLowerCase() ===
      path.resolve(this.projectRoot).toLowerCase()
    ) {
      return {
        ok: false,
        status: 400,
        code: "SYNC_DATA_DIR_COLLISION",
        error:
          "数据目录不能与 focus-line 代码仓库根目录相同，必须保持数据仓与代码仓彻底隔离。",
      };
    }

    const codeOriginUrl = await this._getCodeRepoOriginUrl();

    let resolvedRemote = typeof remoteUrl === "string" ? remoteUrl.trim() : "";
    let requestedRepo = typeof repo === "string" ? repo.trim() : "";

    // If neither remoteUrl nor repo was passed, resolve `<gh-login>/focus-line-sync-data`.
    if (!resolvedRemote && !requestedRepo) {
      if (this.config.remoteUrl) {
        resolvedRemote = this.config.remoteUrl;
      } else {
        const ghUser = await this._resolveGhLogin();
        if (!ghUser) {
          return {
            ok: false,
            status: 400,
            code: "SYNC_REMOTE_REQUIRED",
            error:
              "未能通过 gh 获取当前 GitHub 账号，请传入 --remote <私有仓库URL> 或先执行 gh auth login。",
          };
        }
        requestedRepo = `${ghUser}/${DEFAULT_SYNC_REPO_NAME}`;
      }
    }

    if (requestedRepo && !resolvedRemote) {
      if (!requestedRepo.includes("/")) {
        const ghUser = await this._resolveGhLogin();
        if (!ghUser) {
          return {
            ok: false,
            status: 400,
            code: "SYNC_REMOTE_REQUIRED",
            error: `请提供完整的 <owner>/<repo> 或 --remote <私有仓库URL>（当前无法自动解析 ${requestedRepo} 的 owner）。`,
          };
        }
        requestedRepo = `${ghUser}/${requestedRepo}`;
      }
      resolvedRemote = `https://github.com/${requestedRepo.replace(/\.git$/i, "")}.git`;
    }

    // Guardrail 2: strictly forbid pointing sync data at the public focus-line code repository!
    if (isForbiddenCodeRepoRemote(resolvedRemote, codeOriginUrl)) {
      return {
        ok: false,
        status: 403,
        code: "SYNC_PUBLIC_REPO_FORBIDDEN",
        error:
          "安全拦截：严禁将个人任务同步数据指向 focus-line 公开代码仓！请使用独立私有仓库（如 focus-line-sync-data）。",
      };
    }

    // Guardrail 3: if GitHub URL, check or auto-create private repository via `gh` and block public repos!
    const githubSlug = extractGitHubRepoSlug(resolvedRemote);
    let repoCreated = false;
    if (githubSlug && verifyGitHubPrivate) {
      const ghCheck = await this._ensurePrivateGitHubRepo(githubSlug, {
        createPrivate,
      });
      if (!ghCheck.ok) {
        return ghCheck;
      }
      repoCreated = Boolean(ghCheck.created);
    }

    this.config = {
      enabled: true,
      remoteUrl: resolvedRemote,
      branch:
        typeof branch === "string" && branch.trim()
          ? branch.trim()
          : DEFAULT_SYNC_BRANCH,
      deviceName:
        typeof deviceName === "string" && deviceName.trim()
          ? deviceName.trim()
          : this.config.deviceName,
      debounceMs:
        Number.isInteger(debounceMs) && debounceMs >= 50
          ? debounceMs
          : this.config.debounceMs,
      intervalMs:
        Number.isInteger(intervalMs) && intervalMs >= 500
          ? intervalMs
          : this.config.intervalMs,
    };

    await this._ensureIsolatedGitRepoInitialized();
    await this._saveConfig();
    this._refreshTimers();

    const syncResult = await this.syncNow({ reason: "init" });
    return {
      ...syncResult,
      repoCreated,
      remoteUrl: this.config.remoteUrl,
      branch: this.config.branch,
      deviceName: this.config.deviceName,
    };
  }

  async _getCodeRepoOriginUrl() {
    if (this._cachedCodeOriginUrl !== undefined) {
      return this._cachedCodeOriginUrl;
    }
    const res = await execCommand(
      "git",
      ["config", "--get", "remote.origin.url"],
      { cwd: this.projectRoot, timeoutMs: 3000 },
    );
    this._cachedCodeOriginUrl = res.ok ? res.stdout.trim() : "";
    return this._cachedCodeOriginUrl;
  }

  async _resolveGhLogin() {
    const res = await execCommand("gh", ["api", "user", "--jq", ".login"], {
      cwd: this.projectRoot,
      timeoutMs: 8000,
    });
    if (!res.ok) return null;
    const login = res.stdout.trim();
    return login.length > 0 ? login : null;
  }

  async _ensurePrivateGitHubRepo(slug, { createPrivate = true } = {}) {
    const viewRes = await execCommand(
      "gh",
      ["repo", "view", slug, "--json", "isPrivate,nameWithOwner,url"],
      { cwd: this.projectRoot, timeoutMs: 10_000 },
    );

    if (viewRes.ok) {
      try {
        const info = JSON.parse(viewRes.stdout.trim());
        if (info && info.isPrivate === false) {
          return {
            ok: false,
            status: 403,
            code: "SYNC_PUBLIC_REPO_FORBIDDEN",
            error: `安全拦截：GitHub 仓库 ${slug} 是公开仓库（Public）！个人任务同步数据必须存放在私有仓库（Private）。`,
          };
        }
        await this._setupGhGitCredentialQuietly();
        return { ok: true, created: false, repo: info };
      } catch {
        // Fall through if JSON output was unexpected.
      }
    }

    const stderrText = `${viewRes.stderr}\n${viewRes.stdout}`;
    const ghUnavailable =
      viewRes.error?.code === "ENOENT" ||
      /not logged into any github hosts|authentication|gh auth login/i.test(
        stderrText,
      );

    if (ghUnavailable || isNetworkOrOfflineGitError(stderrText)) {
      // Allow configuring an already-created private repo URL when gh isn't installed or machine is offline.
      return { ok: true, created: false, skippedGhCheck: true };
    }

    if (!createPrivate) {
      return {
        ok: false,
        status: 404,
        code: "SYNC_REPO_NOT_FOUND",
        error: `找不到私有同步仓库 ${slug}，且未开启自动创建。`,
      };
    }

    const createRes = await execCommand(
      "gh",
      [
        "repo",
        "create",
        slug,
        "--private",
        "--description",
        "Focus-Line private cross-device sync data (isolated from public code repository)",
      ],
      { cwd: this.projectRoot, timeoutMs: 15_000 },
    );

    if (!createRes.ok) {
      return {
        ok: false,
        status: 500,
        code: "SYNC_REPO_CREATE_FAILED",
        error: `自动创建私有同步仓库 ${slug} 失败：${(createRes.stderr || createRes.stdout).trim()}`,
      };
    }

    // Re-verify privacy immediately after creation!
    const verifyRes = await execCommand(
      "gh",
      ["repo", "view", slug, "--json", "isPrivate,nameWithOwner,url"],
      { cwd: this.projectRoot, timeoutMs: 10_000 },
    );
    if (verifyRes.ok) {
      try {
        const info = JSON.parse(verifyRes.stdout.trim());
        if (info && info.isPrivate !== true) {
          return {
            ok: false,
            status: 403,
            code: "SYNC_PUBLIC_REPO_FORBIDDEN",
            error: `安全拦截：新建仓库 ${slug} 未处于 Private 状态，已中止同步！`,
          };
        }
      } catch {
        // Ignore parse glitch.
      }
    }

    await this._setupGhGitCredentialQuietly();
    return { ok: true, created: true };
  }

  async _setupGhGitCredentialQuietly() {
    // Helps fresh macOS / Linux / Windows machines with `gh` logged in push over HTTPS seamlessly.
    await execCommand("gh", ["auth", "setup-git", "--hostname", "github.com"], {
      cwd: this.projectRoot,
      timeoutMs: 6000,
    });
  }

  // ---------------------------------------------------------------------------
  // Isolated Data Git Plumbing (Conflict-Marker-Free)
  // ---------------------------------------------------------------------------

  async _hasIsolatedGitRepo() {
    try {
      const stat = await fs.stat(path.join(this.dataDir, ".git"));
      return stat.isDirectory() || stat.isFile();
    } catch {
      return false;
    }
  }

  async _git(args, { timeoutMs } = {}) {
    return execCommand("git", args, {
      cwd: this.dataDir,
      timeoutMs: timeoutMs ?? this.gitTimeoutMs,
    });
  }

  async _ensureIsolatedGitRepoInitialized() {
    const cacheKey = `${this.config.remoteUrl}::${this.config.branch}`;
    const hasGit = await this._hasIsolatedGitRepo();
    if (hasGit && this._repoInitializedKey === cacheKey) {
      return;
    }

    await fs.mkdir(this.dataDir, { recursive: true });

    if (!hasGit) {
      const initRes = await this._git(["init"]);
      if (!initRes.ok) {
        throw new Error(
          `初始化隔离数据 Git 仓库失败：${(initRes.stderr || initRes.stdout).trim()}`,
        );
      }
      await this._git([
        "symbolic-ref",
        "HEAD",
        `refs/heads/${this.config.branch}`,
      ]);
    }

    // Verify git rev-parse --show-toplevel is strictly `this.dataDir` and NEVER `this.projectRoot`!
    const topRes = await this._git(["rev-parse", "--show-toplevel"]);
    if (!topRes.ok) {
      throw new Error("无法校验数据同步仓 Git 根目录");
    }
    const topDir = path.resolve(topRes.stdout.trim());
    if (topDir.toLowerCase() === path.resolve(this.projectRoot).toLowerCase()) {
      throw new Error(
        "安全拦截：数据同步目录落入了 focus-line 代码仓 Git 作用域，已强制中止！",
      );
    }

    // Set safe cross-platform local git configs (Windows <-> macOS line endings, UTF-8, fallback author).
    await this._git(["config", "core.autocrlf", "false"]);
    await this._git(["config", "core.quotepath", "false"]);

    const userName = await this._git(["config", "--get", "user.name"]);
    if (!userName.ok || !userName.stdout.trim()) {
      await this._git(["config", "user.name", "Focus-Line Sync"]);
    }
    const userEmail = await this._git(["config", "--get", "user.email"]);
    if (!userEmail.ok || !userEmail.stdout.trim()) {
      await this._git([
        "config",
        "user.email",
        "focus-line-sync@users.noreply.github.com",
      ]);
    }

    const gitignorePath = path.join(this.dataDir, ".gitignore");
    const desiredGitignore = [
      "*.tmp",
      "*.lock",
      SYNC_CONFIG_FILENAME,
      SYNC_STATE_FILENAME,
      ".DS_Store",
      "",
    ].join("\n");
    await fs.writeFile(gitignorePath, desiredGitignore, "utf8");

    const readmePath = path.join(this.dataDir, "README.md");
    try {
      await fs.stat(readmePath);
    } catch {
      await fs.writeFile(
        readmePath,
        [
          "# Focus-Line Private Sync Data",
          "",
          "Private cross-device task storage for Focus-Line (Windows PC <-> MacBook).",
          "**Keep this repository strictly PRIVATE.** Code lives separately in `focus-line`.",
          "",
        ].join("\n"),
        "utf8",
      );
    }

    if (this.config.remoteUrl) {
      const originRes = await this._git([
        "config",
        "--get",
        "remote.origin.url",
      ]);
      if (!originRes.ok || !originRes.stdout.trim()) {
        await this._git(["remote", "add", "origin", this.config.remoteUrl]);
      } else if (originRes.stdout.trim() !== this.config.remoteUrl) {
        await this._git([
          "remote",
          "set-url",
          "origin",
          this.config.remoteUrl,
        ]);
      }
    }

    this._repoInitializedKey = cacheKey;
  }

  async _revParse(ref) {
    const res = await this._git(["rev-parse", "--verify", "--quiet", ref], {
      timeoutMs: 4000,
    });
    if (!res.ok) return null;
    const sha = res.stdout.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  }

  async _isAncestor(ancestorSha, descendantSha) {
    if (!ancestorSha || !descendantSha) return false;
    if (ancestorSha === descendantSha) return true;
    const res = await this._git([
      "merge-base",
      "--is-ancestor",
      ancestorSha,
      descendantSha,
    ]);
    return res.ok;
  }

  async _mergeBase(shaA, shaB) {
    if (!shaA || !shaB) return null;
    const res = await this._git(["merge-base", shaA, shaB]);
    if (!res.ok) return null;
    const sha = res.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  }

  async _readCommitSnapshot(commitSha) {
    if (!commitSha) return null;
    const readJsonAtCommit = async (filename) => {
      const res = await this._git(["show", `${commitSha}:${filename}`], {
        timeoutMs: 5000,
      });
      if (!res.ok) return [];
      const text = res.stdout.trim();
      if (!text) return [];
      try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const [notes, drawer, history, projects, daily] = await Promise.all([
      readJsonAtCommit("notes.json"),
      readJsonAtCommit("drawer.json"),
      readJsonAtCommit("history.json"),
      readJsonAtCommit("projects.json"),
      readJsonAtCommit("daily.json"),
    ]);

    return { notes, drawer, history, projects, daily };
  }

  async _stageAndWriteTree() {
    const filesToStage = [".gitignore", "README.md", ...SYNC_DATA_FILES];
    const existing = [];
    for (const file of filesToStage) {
      try {
        await fs.stat(path.join(this.dataDir, file));
        existing.push(file);
      } catch {
        // File might not exist yet.
      }
    }
    if (existing.length > 0) {
      const addRes = await this._git(["add", "--", ...existing]);
      if (!addRes.ok) {
        throw new Error(
          `暂存同步数据文件失败：${(addRes.stderr || addRes.stdout).trim()}`,
        );
      }
    }
    const treeRes = await this._git(["write-tree"]);
    if (!treeRes.ok) {
      throw new Error(
        `生成 Git 数据树失败：${(treeRes.stderr || treeRes.stdout).trim()}`,
      );
    }
    return treeRes.stdout.trim();
  }

  async _commitTree(treeSha, parents, message) {
    const args = ["commit-tree", treeSha];
    for (const parent of parents) {
      if (parent) args.push("-p", parent);
    }
    args.push("-m", message);
    const commitRes = await this._git(args);
    if (!commitRes.ok) {
      throw new Error(
        `创建同步提交失败：${(commitRes.stderr || commitRes.stdout).trim()}`,
      );
    }
    const commitSha = commitRes.stdout.trim();
    const updateRes = await this._git([
      "update-ref",
      `refs/heads/${this.config.branch}`,
      commitSha,
    ]);
    if (!updateRes.ok) {
      throw new Error(
        `更新本地分支引用失败：${(updateRes.stderr || updateRes.stdout).trim()}`,
      );
    }
    await this._git(["symbolic-ref", "HEAD", `refs/heads/${this.config.branch}`]);
    return commitSha;
  }

  async _commitWorkingDataIfChanged(commitMessage) {
    const headSha = await this._revParse("HEAD");
    const headTreeRes = headSha
      ? await this._git(["rev-parse", `${headSha}^{tree}`])
      : { ok: false, stdout: "" };
    const headTree = headTreeRes.ok ? headTreeRes.stdout.trim() : null;

    const currentTree = await this._stageAndWriteTree();
    if (headSha && headTree === currentTree) {
      return { headSha, committed: false };
    }
    const nextSha = await this._commitTree(
      currentTree,
      headSha ? [headSha] : [],
      commitMessage,
    );
    return { headSha: nextSha, committed: true };
  }

  // ---------------------------------------------------------------------------
  // Core Sync Execution (`syncNow`)
  // ---------------------------------------------------------------------------

  async syncNow({ reason = "manual" } = {}) {
    await this.ensureConfigLoaded();

    if (!this.config.enabled || !this.config.remoteUrl) {
      return {
        ok: false,
        status: 400,
        code: "SYNC_NOT_CONFIGURED",
        error: "尚未启用跨设备私有同步，请先运行 focus-line sync init",
      };
    }

    if (this._activeSyncPromise) {
      this._queuedSyncReason = reason;
      return this._activeSyncPromise;
    }

    const runLoop = async () => {
      let currentReason = reason;
      let lastResult = null;
      while (currentReason) {
        const activeReason = currentReason;
        this._queuedSyncReason = null;
        lastResult = await this._executeSingleSync(activeReason);
        currentReason = this._queuedSyncReason;
      }
      return lastResult;
    };

    this._activeSyncPromise = runLoop().finally(() => {
      this._activeSyncPromise = null;
    });

    return this._activeSyncPromise;
  }

  async _executeSingleSync(reason) {
    const attemptIso = new Date().toISOString();
    this.runtime.lastAttemptAt = attemptIso;
    this.runtime.lastReason = reason;
    this.runtime.state = "syncing";
    this._emitStatus();

    try {
      // Safety check against code repo URL on every sync cycle.
      const codeOriginUrl = await this._getCodeRepoOriginUrl();
      if (isForbiddenCodeRepoRemote(this.config.remoteUrl, codeOriginUrl)) {
        this.runtime.state = "error";
        this.runtime.lastError =
          "安全拦截：严禁将同步远端指向 focus-line 公开代码仓！";
        this._emitStatus();
        return {
          ok: false,
          status: 403,
          code: "SYNC_PUBLIC_REPO_FORBIDDEN",
          error: this.runtime.lastError,
        };
      }

      await this._ensureIsolatedGitRepoInitialized();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const outcome = await this._syncAttempt(reason);
        if (outcome.retryPushRace && attempt === 0) {
          continue;
        }
        await this._saveRuntimeState();
        this._emitStatus();
        return outcome.response;
      }

      await this._saveRuntimeState();
      this._emitStatus();
      return {
        ok: false,
        status: 409,
        code: "SYNC_PUSH_RACE",
        error: "远端连续并发更新，稍后将自动重试同步。",
      };
    } catch (error) {
      this.runtime.state = "error";
      this.runtime.lastError = error.message;
      await this._saveRuntimeState();
      this._emitStatus();
      return {
        ok: false,
        status: 500,
        code: "SYNC_FAILED",
        error: error.message,
      };
    }
  }

  async _syncAttempt(reason) {
    const branch = this.config.branch;
    const device = this.config.deviceName;

    // Step 1: Snapshot live local store to disk & local HEAD (unless brand-new empty store).
    const preFetchLocal = await this.store.withSyncLock(async () => {
      const liveData = await this.store.exportRawData({ ensureFilesOnDisk: true });
      const existingHead = await this._revParse("HEAD");
      const isCompletelyEmpty =
        liveData.notes.length === 0 &&
        liveData.drawer.length === 0 &&
        liveData.history.length === 0 &&
        liveData.projects.length === 0 &&
        liveData.daily.length === 0;

      // If brand-new empty local store with no HEAD yet, defer committing so we can
      // cleanly adopt `origin/main` fast-forward if remote already has data!
      if (!existingHead && isCompletelyEmpty) {
        return { headSha: null, committed: false, isCompletelyEmpty: true };
      }

      const committed = await this._commitWorkingDataIfChanged(
        `sync(local): snapshot on ${device} [${reason}]`,
      );
      return { ...committed, isCompletelyEmpty };
    });

    this.runtime.headCommit = preFetchLocal.headSha;

    // Step 2: Fetch remote branch (outside store lock so slow network never blocks UI!).
    const fetchRes = await this._git(["fetch", "origin", branch]);
    let remoteSha = null;

    if (!fetchRes.ok) {
      const errText = `${fetchRes.stderr}\n${fetchRes.stdout}`.trim();
      const remoteBranchMissing =
        /couldn't find remote ref|remote ref does not exist/i.test(errText);

      if (!remoteBranchMissing) {
        // Offline or network unreachable -> graceful offline degradation!
        return this._enterOfflineDegraded(errText || "无法连接同步远端（当前处于离线模式）");
      }
    } else {
      remoteSha = await this._revParse(`refs/remotes/origin/${branch}`);
    }

    // Also check if remote repo was empty (`git fetch origin` on empty repo).
    if (!remoteSha) {
      // Remote has no `branch` yet: ensure we have a local commit (even if empty) and push!
      const localCommitSha = await this.store.withSyncLock(async () => {
        await this.store.exportRawData({ ensureFilesOnDisk: true });
        const committed = await this._commitWorkingDataIfChanged(
          `sync(init): initial data snapshot from ${device}`,
        );
        return committed.headSha;
      });

      const pushRes = await this._git([
        "push",
        "-u",
        "origin",
        `refs/heads/${branch}:refs/heads/${branch}`,
      ]);
      if (!pushRes.ok) {
        const pushErr = `${pushRes.stderr}\n${pushRes.stdout}`.trim();
        if (isNetworkOrOfflineGitError(pushErr) || pushRes.killed) {
          return this._enterOfflineDegraded(pushErr);
        }
        if (/non-fast-forward|fetch first|rejected/i.test(pushErr)) {
          return { retryPushRace: true };
        }
        throw new Error(`推送到私有同步仓失败：${pushErr}`);
      }

      await this._git([
        "update-ref",
        `refs/remotes/origin/${branch}`,
        localCommitSha,
      ]);
      return this._finishOnlineSync({
        code: "SYNC_PUSHED_INITIAL",
        headSha: localCommitSha,
        remoteSha: localCommitSha,
        pushed: true,
        pulled: false,
        merged: false,
        summary: null,
      });
    }

    // Read remote & merge-base snapshots before acquiring store lock.
    const remoteData = await this._readCommitSnapshot(remoteSha);

    // Step 3: Under store lock, re-check live local state (in case user clicked during fetch!),
    // perform fast-forward or 3-way structured merge, write clean JSON, and create commit if needed.
    const mergeStep = await this.store.withSyncLock(async () => {
      const liveLocalData = await this.store.exportRawData({
        ensureFilesOnDisk: true,
      });
      let localSha = await this._revParse("HEAD");

      if (localSha) {
        const latestLocal = await this._commitWorkingDataIfChanged(
          `sync(local): snapshot on ${device} [${reason}]`,
        );
        localSha = latestLocal.headSha;
      } else {
        const isStillEmpty =
          liveLocalData.notes.length === 0 &&
          liveLocalData.drawer.length === 0 &&
          liveLocalData.history.length === 0 &&
          liveLocalData.projects.length === 0 &&
          liveLocalData.daily.length === 0;
        if (!isStillEmpty) {
          const createdLocal = await this._commitWorkingDataIfChanged(
            `sync(local): offline snapshot on ${device}`,
          );
          localSha = createdLocal.headSha;
        }
      }

      // Case A: Already identical commit!
      if (localSha && localSha === remoteSha) {
        return {
          action: "up_to_date",
          headSha: localSha,
          needsPush: false,
          pulled: false,
          merged: false,
          summary: null,
        };
      }

      // Case B: Remote is ancestor of Local -> Local is strictly ahead, just push!
      if (localSha && (await this._isAncestor(remoteSha, localSha))) {
        return {
          action: "push_only",
          headSha: localSha,
          needsPush: true,
          pulled: false,
          merged: false,
          summary: null,
        };
      }

      // Case C: Brand-new empty local OR Local is ancestor of Remote -> Fast-Forward to Remote!
      if (!localSha || (await this._isAncestor(localSha, remoteSha))) {
        // Normalize remote data through mergeFocusData(remote, remote, remote) to guarantee 3-slot invariant.
        const sanitized = mergeFocusData({
          base: remoteData,
          local: remoteData,
          remote: remoteData,
        });
        await this.store.applySyncedData(sanitized.data, {
          reason,
          mode: "fast_forward",
          overflowToDrawerCount: sanitized.summary.overflowToDrawerCount,
        });

        await this._git(["update-ref", `refs/heads/${branch}`, remoteSha]);
        await this._git(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
        const ffTree = await this._stageAndWriteTree();
        const remoteTreeRes = await this._git([
          "rev-parse",
          `${remoteSha}^{tree}`,
        ]);
        const remoteTree = remoteTreeRes.ok ? remoteTreeRes.stdout.trim() : "";

        if (ffTree !== remoteTree) {
          const normalizedSha = await this._commitTree(
            ffTree,
            [remoteSha],
            `sync(normalize): enforce Focus-Line schema on ${device}`,
          );
          return {
            action: "fast_forward_normalized",
            headSha: normalizedSha,
            needsPush: true,
            pulled: true,
            merged: false,
            summary: sanitized.summary,
          };
        }

        return {
          action: "fast_forward",
          headSha: remoteSha,
          needsPush: false,
          pulled: true,
          merged: false,
          summary: sanitized.summary,
        };
      }

      // Case D: Divergent histories (offline edits on BOTH devices, or unrelated initial commits)!
      const baseSha = await this._mergeBase(localSha, remoteSha);
      const baseData = baseSha ? await this._readCommitSnapshot(baseSha) : null;

      const mergedOutcome = mergeFocusData({
        base: baseData,
        local: liveLocalData,
        remote: remoteData,
      });

      await this.store.applySyncedData(mergedOutcome.data, {
        reason,
        mode: "structured_merge",
        overflowToDrawerCount: mergedOutcome.summary.overflowToDrawerCount,
        overflowTitles: mergedOutcome.summary.overflowTitles,
      });

      const mergedTree = await this._stageAndWriteTree();
      const mergeCommitSha = await this._commitTree(
        mergedTree,
        [localSha, remoteSha],
        `sync(merge): structured JSON merge on ${device} (rope ${mergedOutcome.summary.notesCount}/3, drawer ${mergedOutcome.summary.drawerCount})`,
      );

      return {
        action: "merged",
        headSha: mergeCommitSha,
        needsPush: true,
        pulled: true,
        merged: true,
        summary: mergedOutcome.summary,
      };
    });

    // Step 4: Push if local/merged commit is ahead of `origin/<branch>`.
    if (mergeStep.needsPush) {
      const pushRes = await this._git([
        "push",
        "-u",
        "origin",
        `refs/heads/${branch}:refs/heads/${branch}`,
      ]);
      if (!pushRes.ok) {
        const pushErr = `${pushRes.stderr}\n${pushRes.stdout}`.trim();
        if (isNetworkOrOfflineGitError(pushErr) || pushRes.killed) {
          this.runtime.headCommit = mergeStep.headSha;
          return this._enterOfflineDegraded(pushErr);
        }
        if (/non-fast-forward|fetch first|rejected/i.test(pushErr)) {
          return { retryPushRace: true };
        }
        throw new Error(`推送合并结果失败：${pushErr}`);
      }
      await this._git([
        "update-ref",
        `refs/remotes/origin/${branch}`,
        mergeStep.headSha,
      ]);
    }

    const codeMap = {
      up_to_date: "SYNC_UP_TO_DATE",
      push_only: "SYNC_PUSHED",
      fast_forward: "SYNC_PULLED",
      fast_forward_normalized: "SYNC_PULLED",
      merged: "SYNC_MERGED_AND_PUSHED",
    };

    return this._finishOnlineSync({
      code: codeMap[mergeStep.action] || "SYNC_COMPLETED",
      headSha: mergeStep.headSha,
      remoteSha: mergeStep.needsPush ? mergeStep.headSha : remoteSha,
      pushed: mergeStep.needsPush,
      pulled: mergeStep.pulled,
      merged: mergeStep.merged,
      summary: mergeStep.summary,
    });
  }

  _enterOfflineDegraded(rawError) {
    this.runtime.state = "offline";
    this.runtime.offline = true;
    this.runtime.pendingLocalChanges = true;
    this.runtime.lastError = "当前离线或无法连接 GitHub，本地改动已安全保存，联网后将自动合并同步。";
    this._startOfflineRecoveryProbe();

    return {
      retryPushRace: false,
      response: {
        ok: true,
        status: 200,
        code: "SYNC_OFFLINE_DEGRADED",
        offline: true,
        state: "offline",
        pendingLocalChanges: true,
        headCommit: this.runtime.headCommit,
        remoteCommit: this.runtime.remoteCommit,
        message: this.runtime.lastError,
        detail: String(rawError || "").slice(0, 240),
      },
    };
  }

  _finishOnlineSync({ code, headSha, remoteSha, pushed, pulled, merged, summary }) {
    const nowIso = new Date().toISOString();
    this.runtime.state = "synced";
    this.runtime.offline = false;
    this.runtime.pendingLocalChanges = false;
    this.runtime.lastSyncedAt = nowIso;
    this.runtime.lastError = null;
    this.runtime.headCommit = headSha;
    this.runtime.remoteCommit = remoteSha;
    if (summary) {
      this.runtime.lastMergeSummary = summary;
    }
    this._stopOfflineRecoveryProbe();

    return {
      retryPushRace: false,
      response: {
        ok: true,
        status: 200,
        code,
        offline: false,
        state: "synced",
        pushed,
        pulled,
        merged,
        headCommit: headSha,
        remoteCommit: remoteSha,
        lastSyncedAt: nowIso,
        summary,
      },
    };
  }
}
