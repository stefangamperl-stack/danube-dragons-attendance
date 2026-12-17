import { randomUUID } from "node:crypto";

export const DOCUMENT_BUCKET = "salix-documents";
export const DOCUMENT_UNITS = ["K", "QB", "OL", "RB", "WR", "TE", "DL", "LB", "DB"];
export const MAX_DOCUMENT_FILE_SIZE = 25 * 1024 * 1024;

const FOLDERS_PATH = "_meta/folders.json";
const FILES_PATH = "_meta/files.json";
const PLAYER_UNITS_PATH = "_meta/player-units.json";

export function getDocumentStorageLimitBytes() {
  const configured = Number(process.env.SALIX_DOCUMENT_STORAGE_LIMIT_BYTES || 0);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : 1024 * 1024 * 1024;
}

export function normalizeDocumentUnits(value) {
  const values = Array.isArray(value) ? value : [];
  return [...new Set(values.map(unit => String(unit || "").trim().toUpperCase()))]
    .filter(unit => DOCUMENT_UNITS.includes(unit));
}

export function documentUnitsAllow(allowedUnits, playerUnits) {
  const allowed = normalizeDocumentUnits(allowedUnits);
  const player = normalizeDocumentUnits(playerUnits);
  return player.some(unit => allowed.includes(unit));
}

export function documentUnitsAreSubset(childUnits, parentUnits) {
  const child = normalizeDocumentUnits(childUnits);
  const parent = new Set(normalizeDocumentUnits(parentUnits));
  return child.length > 0 && child.every(unit => parent.has(unit));
}

export function cleanDocumentName(value, fallback = "") {
  return String(value || fallback)
    .replace(/[<>\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function createDocumentId(prefix) {
  return `${prefix}_${randomUUID()}`;
}

const REVISION_DIR = "_meta/revisions";
const REVISION_NAME = /^v[0-9]{12}\.json$/;

export class DocumentConflictError extends Error {
  constructor() {
    super("Die Ablage wurde inzwischen geändert. Bitte aktualisiere die Ansicht und prüfe deine Änderung.");
  }
}

export class DocumentStoreError extends Error {}

function isDuplicate(error) {
  return String(error.statusCode || error.status) === "409" ||
    ["KeyAlreadyExists", "BucketAlreadyExists", "ResourceAlreadyExists"].includes(error.code) ||
    /already exists/i.test(error.message || "");
}

function missing(error, type) {
  if (error.code) return error.code === (type === "bucket" ? "NoSuchBucket" : "NoSuchKey");
  return String(error.statusCode || error.status) === "404" ||
    new RegExp(`^${type} (not found|does not exist)`, "i").test(error.message || "");
}

export async function ensureDocumentBucket(client) {
  const options = {
    public: false,
    fileSizeLimit: MAX_DOCUMENT_FILE_SIZE,
    allowedMimeTypes: ["application/pdf", "application/json"]
  };
  let { data, error } = await client.storage.getBucket(DOCUMENT_BUCKET);
  if (error && missing(error, "bucket")) {
    const created = await client.storage.createBucket(DOCUMENT_BUCKET, options);
    if (!created.error) return;
    if (!isDuplicate(created.error)) throw created.error;
    ({ data, error } = await client.storage.getBucket(DOCUMENT_BUCKET));
  }
  if (error || !data) throw error || new DocumentStoreError("Der Dokumentenspeicher ist nicht erreichbar.");
  if (data.public === true) {
    const updated = await client.storage.updateBucket(DOCUMENT_BUCKET, options);
    if (updated.error) throw updated.error;
  }
}

async function readJsonObject(bucket, path, initialValue) {
  const { data, error } = await bucket.download(path, { cacheNonce: randomUUID() }, { cache: "no-store" });
  if (error) {
    if (initialValue !== undefined && missing(error, "object")) return initialValue;
    throw error;
  }
  try {
    return JSON.parse(await data.text());
  } catch {
    throw new DocumentStoreError("Das Dokumentenverzeichnis konnte nicht gelesen werden. Die Daten bleiben unverändert.");
  }
}

function validateMetadata(metadata) {
  const { folders, files, playerUnits } = metadata || {};
  const safeId = id => typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id);
  const validEntry = item => safeId(item?.id) && typeof item.name === "string" &&
    Array.isArray(item.units) && item.units.every(unit => DOCUMENT_UNITS.includes(unit));
  if (!Array.isArray(folders) || !Array.isArray(files) || !playerUnits ||
      typeof playerUnits !== "object" || Array.isArray(playerUnits) ||
      !folders.every(f => validEntry(f) && (!f.parentId || safeId(f.parentId))) ||
      !files.every(f => validEntry(f) && safeId(f.folderId) &&
        /^files\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.pdf$/.test(f.storagePath) &&
        Number.isSafeInteger(f.size) && f.size > 0) ||
      new Set(folders.map(f => f.id)).size !== folders.length ||
      new Set(files.map(f => f.id)).size !== files.length ||
      new Set(files.map(f => f.storagePath)).size !== files.length) {
    throw new DocumentStoreError("Das Dokumentenverzeichnis ist unvollständig. Bitte informiere einen Admin.");
  }
  return { folders, files, playerUnits };
}

// Read the original three indexes only until the first successful versioned write.
// A listed revision must never be treated as an empty library if the download fails.
export async function loadDocumentMetadata(client) {
  const bucket = client.storage.from(DOCUMENT_BUCKET);
  const { data, error } = await bucket.list(REVISION_DIR, {
    sortBy: { column: "name", order: "desc" }, limit: 12
  });
  if (error || !Array.isArray(data)) throw error || new DocumentStoreError("Die Ablage konnte nicht geladen werden.");
  if (data.length) {
    const latest = data[0].name;
    if (!REVISION_NAME.test(latest)) throw new DocumentStoreError("Unbekannte Version der Dokumentenablage.");
    const items = validateMetadata(await readJsonObject(bucket, REVISION_DIR + "/" + latest));
    return {
      ...items,
      revision: Number(latest.slice(1, 13)),
      older: data.slice(1).map(item => item.name).filter(name => REVISION_NAME.test(name))
    };
  }
  const [folders, files, playerUnits] = await Promise.all([
    readJsonObject(bucket, FOLDERS_PATH, []),
    readJsonObject(bucket, FILES_PATH, []),
    readJsonObject(bucket, PLAYER_UNITS_PATH, {})
  ]);
  return { ...validateMetadata({ folders, files, playerUnits }), revision: 0, older: [] };
}

export async function saveDocumentMetadata(client, metadata) {
  const bucket = client.storage.from(DOCUMENT_BUCKET);
  const next = metadata.revision + 1;
  const path = REVISION_DIR + "/v" + String(next).padStart(12, "0") + ".json";
  const body = Buffer.from(JSON.stringify(validateMetadata(metadata)), "utf8");
  // Only one writer can claim the next revision, including across server instances.
  const { error } = await bucket.upload(path, body, {
    contentType: "application/json", cacheControl: "0", upsert: false
  });
  if (error) {
    if (isDuplicate(error)) throw new DocumentConflictError();
    throw error;
  }
  metadata.revision = next;
  // Retain the previous snapshot. Only prune older revisions seen before this write.
  if (metadata.older.length) {
    try {
      const result = await bucket.remove(metadata.older.map(name => REVISION_DIR + "/" + name));
      if (result.error) throw result.error;
    } catch {
      console.warn("Ältere Dokumentenverzeichnisse werden beim nächsten Speichern erneut bereinigt.");
    }
    metadata.older = [];
  }
}

export function sortDocumentFolders(folders) {
  return [...folders].sort((a, b) => {
    const parentCompare = String(a.parentId || "").localeCompare(String(b.parentId || ""));
    if (parentCompare !== 0) return parentCompare;
    const orderCompare = Number(a.sortOrder || 0) - Number(b.sortOrder || 0);
    if (orderCompare !== 0) return orderCompare;
    return String(a.name || "").localeCompare(String(b.name || ""), "de");
  });
}

export function getDocumentUsedBytes(files) {
  return files.reduce((total, file) => total + Math.max(0, Number(file.size || 0)), 0);
}

export function getFolderDescendantIds(folders, folderId) {
  const result = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    folders.forEach(folder => {
      if (result.has(folder.id)) return;
      if (folder.parentId === folderId || result.has(folder.parentId)) {
        result.add(folder.id);
        changed = true;
      }
    });
  }
  return result;
}

