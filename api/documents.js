import { createClient } from "@supabase/supabase-js";
import { requireRole } from "../lib/requireRole.js";
import {
  DOCUMENT_BUCKET,
  DOCUMENT_UNITS,
  MAX_DOCUMENT_FILE_SIZE,
  cleanDocumentName,
  createDocumentId,
  documentUnitsAreSubset,
  ensureDocumentBucket,
  getDocumentStorageLimitBytes,
  getDocumentUsedBytes,
  getFolderDescendantIds,
  loadDocumentMetadata,
  normalizeDocumentUnits,
  DocumentConflictError,
  DocumentStoreError,
  saveDocumentMetadata,
  sortDocumentFolders
} from "../lib/documentStore.js";

const supabaseAdmin = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

const ALL_ROLES = ["player", "adminCoach", "headAdmin"];
const COACH_ROLES = ["adminCoach", "headAdmin"];

class DocumentValidationError extends Error {}

function isCoach(authorized) {
  return COACH_ROLES.includes(authorized?.profile?.role);
}

async function loadPlayerForProfile(adminClient, profileId) {
  const { data, error } = await adminClient
    .from("players")
    .select("id, unit, active")
    .eq("profile_id", profileId)
    .single();

  if (error || !data || data.active === false) return null;
  return data;
}

function filterDocumentsForPlayer(metadata, player) {
  const playerUnits = normalizeDocumentUnits([player.unit, metadata.playerUnits[player.id]]);
  const byId = new Map(metadata.folders.map(folder => [folder.id, folder]));
  // Check every ancestor, even for inconsistent older entries. Require the same
  // unit all the way from the root to the PDF for both listing and download.
  function visible(folderId, unit) {
    const seen = new Set();
    while (folderId) {
      const current = byId.get(folderId);
      if (!current || seen.has(folderId) || !current.units.includes(unit)) return false;
      seen.add(folderId);
      folderId = current.parentId;
    }
    return true;
  }
  const folders = metadata.folders.filter(folder => playerUnits.some(unit => visible(folder.id, unit)));
  const files = metadata.files.filter(file => !file.pendingDelete &&
    playerUnits.some(unit => file.units.includes(unit) && visible(file.folderId, unit)));
  return { folders: sortDocumentFolders(folders), files, playerUnits };
}

function sharingUnits(value, allowed = DOCUMENT_UNITS) {
  if (!Array.isArray(value) || value.some(unit => !normalizeDocumentUnits([unit]).length)) {
    throw new DocumentValidationError("Bitte prüfe die ausgewählten Positionen.");
  }
  const units = normalizeDocumentUnits(value);
  if (units.length && !documentUnitsAreSubset(units, allowed)) {
    throw new DocumentValidationError("Du kannst nur Positionen des übergeordneten Ordners freigeben.");
  }
  return units; // An explicit empty selection means coaches and admins only.
}

function nextFolderOrder(folders, parentId, excludeId) {
  return folders.reduce((next, folder) => {
    if (folder.id === excludeId || (folder.parentId || "") !== parentId) return next;
    return Math.max(next, Number(folder.sortOrder || 0) + 1);
  }, 0);
}

function checkFolderName(folders, name, parentId, excludeId) {
  const key = value => value.normalize("NFC").toLocaleLowerCase("de-AT");
  if (folders.some(item => item.id !== excludeId && (item.parentId || "") === parentId &&
      key(item.name) === key(name))) {
    throw new DocumentValidationError("Auf dieser Ebene gibt es bereits einen Ordner mit diesem Namen.");
  }
}

function pdfName(value) {
  const base = cleanDocumentName(value).replace(/(?:\.pdf)+$/i, "").trim();
  if (!base) throw new DocumentValidationError("Bitte einen Dateinamen eingeben.");
  return base.slice(0, 116) + ".pdf";
}

function coachLibrary(metadata) {
  const usedBytes = getDocumentUsedBytes(metadata.files);
  const limitBytes = getDocumentStorageLimitBytes();
  return {
    folders: sortDocumentFolders(metadata.folders),
    files: metadata.files,
    units: DOCUMENT_UNITS,
    revision: metadata.revision,
    storage: {
      usedBytes, limitBytes, availableBytes: Math.max(0, limitBytes - usedBytes),
      maxFileSizeBytes: MAX_DOCUMENT_FILE_SIZE
    }
  };
}

async function commitChange(res, client, metadata, extra = {}) {
  await saveDocumentMetadata(client, metadata);
  return res.status(200).json({ success: true, ...extra, library: coachLibrary(metadata) });
}

function validateFolderParent(metadata, folderId, parentId, units) {
  if (!parentId) return;
  const parent = metadata.folders.find(folder => folder.id === parentId);
  if (!parent) throw new DocumentValidationError("Der übergeordnete Ordner wurde nicht gefunden.");
  if (units.length && !documentUnitsAreSubset(units, parent.units)) {
    throw new DocumentValidationError("Unterordner dürfen nur Positionen enthalten, die auch für den übergeordneten Ordner freigegeben sind.");
  }
  if (folderId) {
    const descendants = getFolderDescendantIds(metadata.folders, folderId);
    if (parentId === folderId || descendants.has(parentId)) {
      throw new DocumentValidationError("Ein Ordner kann nicht in sich selbst oder einen eigenen Unterordner verschoben werden.");
    }
  }
}

async function verifyUploadedPdf(adminClient, path) {
  const { data: signed, error: signedError } = await adminClient.storage
    .from(DOCUMENT_BUCKET)
    .createSignedUrl(path, 60);
  if (signedError || !signed?.signedUrl) throw signedError || new Error("Datei konnte nicht geprüft werden.");

  const response = await fetch(signed.signedUrl, { headers: { Range: "bytes=0-7" } });
  if (!response.ok) throw new Error("Datei konnte nicht geprüft werden.");
  const bytes = Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString("latin1");
  if (bytes !== "%PDF-") throw new DocumentValidationError("Die hochgeladene Datei hat keine PDF-Kennung.");
}

async function handleGet(req, res, authorized, metadata, adminClient) {
  const action = String(req.query?.action || "");

  if (action === "player-units") {
    if (isCoach(authorized)) {
      return res.status(200).json({ playerUnits: metadata.playerUnits });
    }

    const player = await loadPlayerForProfile(adminClient, authorized.profile.id);
    if (!player) return res.status(404).json({ error: "Spielerprofil wurde nicht gefunden." });
    return res.status(200).json({ playerUnits: { [player.id]: metadata.playerUnits[player.id] || "" } });
  }

  if (action === "download") {
    const fileId = String(req.query?.fileId || "");
    const file = metadata.files.find(item => item.id === fileId);
    const folder = file ? metadata.folders.find(item => item.id === file.folderId) : null;
    if (!file || file.pendingDelete || !folder) return res.status(404).json({ error: "Datei wurde nicht gefunden." });

    if (!isCoach(authorized)) {
      const player = await loadPlayerForProfile(adminClient, authorized.profile.id);
      if (!player) return res.status(404).json({ error: "Spielerprofil wurde nicht gefunden." });
      if (!filterDocumentsForPlayer(metadata, player).files.some(item => item.id === fileId)) {
        return res.status(403).json({ error: "Diese Datei ist für deine Position nicht freigegeben." });
      }
    }

    const { data, error } = await adminClient.storage
      .from(DOCUMENT_BUCKET)
      .createSignedUrl(file.storagePath, 90);
    if (error || !data?.signedUrl) {
      return res.status(500).json({ error: "Datei konnte nicht geöffnet werden." });
    }
    return res.status(200).json({ signedUrl: data.signedUrl, expiresIn: 90 });
  }

  if (isCoach(authorized)) return res.status(200).json(coachLibrary(metadata));

  const player = await loadPlayerForProfile(adminClient, authorized.profile.id);
  if (!player) return res.status(404).json({ error: "Spielerprofil wurde nicht gefunden." });
  const visible = filterDocumentsForPlayer(metadata, player);
  return res.status(200).json({
    folders: visible.folders.map(({ id, name, parentId }) => ({ id, name, parentId })),
    files: visible.files.map(({ id, name, folderId, size, createdAt }) => ({ id, name, folderId, size, createdAt })),
    units: visible.playerUnits
  });
}

async function handlePost(req, res, authorized, metadata, adminClient, verifyPdf) {
  const body = req.body || {};
  const action = String(body.action || "");

  if (action === "set-secondary-unit") {
    const playerId = String(body.playerId || "");
    const unit = normalizeDocumentUnits([body.unit])[0] || "";
    if (!playerId || (body.unit !== "" && !unit)) throw new DocumentValidationError("Bitte prüfe Spieler und Unit.");
    if (body.previousUnit !== undefined && body.previousUnit !== (metadata.playerUnits[playerId] || "")) {
      throw new DocumentConflictError();
    }
    const { data: player, error } = await adminClient
      .from("players")
      .select("id")
      .eq("id", playerId)
      .single();
    if (error || !player) return res.status(404).json({ error: "Spieler wurde nicht gefunden." });

    if (unit) metadata.playerUnits[playerId] = unit;
    else delete metadata.playerUnits[playerId];
    await saveDocumentMetadata(adminClient, metadata);
    return res.status(200).json({ success: true, playerId, unit });
  }

  // New folders are additive. Revalidate their parent and name against the current
  // list. Edits and deletions must never replace a newer version of an item.
  if (body.revision !== undefined && body.revision !== metadata.revision &&
      action !== "finalize-upload" && action !== "create-folder") {
    throw new DocumentConflictError();
  }

  if (action === "create-folder") {
    const name = cleanDocumentName(body.name);
    const units = sharingUnits(body.units);
    const parentId = String(body.parentId || "");
    if (!name) return res.status(400).json({ error: "Bitte einen Ordnernamen eingeben." });
    validateFolderParent(metadata, null, parentId, units);

    checkFolderName(metadata.folders, name, parentId);
    const folder = {
      id: createDocumentId("folder"),
      name,
      parentId: parentId || null,
      units,
      sortOrder: nextFolderOrder(metadata.folders, parentId),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    metadata.folders.push(folder);
    return commitChange(res, adminClient, metadata, { folder });
  }

  if (action === "update-folder") {
    const folder = metadata.folders.find(item => item.id === String(body.folderId || ""));
    if (!folder) return res.status(404).json({ error: "Ordner wurde nicht gefunden." });
    const name = cleanDocumentName(body.name);
    const units = sharingUnits(body.units);
    const parentId = String(body.parentId || "");
    if (!name) return res.status(400).json({ error: "Bitte einen Ordnernamen eingeben." });
    validateFolderParent(metadata, folder.id, parentId, units);
    const incompatibleChild = metadata.folders.find(item =>
      item.parentId === folder.id && item.units.length && !documentUnitsAreSubset(item.units, units)
    );
    const incompatibleFile = metadata.files.find(item =>
      item.folderId === folder.id && item.units.length && !documentUnitsAreSubset(item.units, units)
    );
    if (incompatibleChild || incompatibleFile) {
      return res.status(400).json({
        error: "Bitte passe zuerst die Freigaben der enthaltenen Unterordner und Dateien an."
      });
    }

    if (folder.name !== name || (folder.parentId || "") !== parentId) {
      checkFolderName(metadata.folders, name, parentId, folder.id);
    }
    folder.name = name;
    folder.units = units;
    if ((folder.parentId || "") !== parentId) {
      folder.parentId = parentId || null;
      folder.sortOrder = nextFolderOrder(metadata.folders, parentId, folder.id);
    }
    folder.updatedAt = new Date().toISOString();
    return commitChange(res, adminClient, metadata, { folder });
  }

  if (action === "move-folder") {
    const folder = metadata.folders.find(item => item.id === String(body.folderId || ""));
    const direction = body.direction === "up" ? -1 : body.direction === "down" ? 1 : 0;
    if (!folder || !direction) return res.status(400).json({ error: "Ordner oder Sortierrichtung ist ungültig." });
    const siblings = sortDocumentFolders(metadata.folders.filter(item => String(item.parentId || "") === String(folder.parentId || "")));
    const index = siblings.findIndex(item => item.id === folder.id);
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= siblings.length) {
      return res.status(200).json({ success: true, library: coachLibrary(metadata) });
    }
    [siblings[index], siblings[targetIndex]] = [siblings[targetIndex], siblings[index]];
    siblings.forEach((item, order) => { item.sortOrder = order; });
    return commitChange(res, adminClient, metadata);
  }

  if (action === "delete-folder") {
    const folderId = String(body.folderId || "");
    const folder = metadata.folders.find(item => item.id === folderId);
    if (!folder) return res.status(404).json({ error: "Ordner wurde nicht gefunden." });
    if (metadata.folders.some(item => item.parentId === folderId)) {
      return res.status(400).json({ error: "Bitte zuerst alle Unterordner löschen oder verschieben." });
    }
    if (metadata.files.some(item => item.folderId === folderId)) {
      return res.status(400).json({ error: "Bitte zuerst alle Dateien in diesem Ordner löschen oder verschieben." });
    }
    metadata.folders = metadata.folders.filter(item => item.id !== folderId);
    return commitChange(res, adminClient, metadata);
  }

  if (action === "prepare-upload") {
    const folder = metadata.folders.find(item => item.id === String(body.folderId || ""));
    const originalName = String(body.fileName || body.name || "").trim();
    const units = sharingUnits(body.units);
    const size = Number(body.size || 0);
    if (!folder) return res.status(404).json({ error: "Ordner wurde nicht gefunden." });
    if (!originalName.toLowerCase().endsWith(".pdf")) return res.status(400).json({ error: "Es sind nur PDF-Dateien erlaubt." });
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_DOCUMENT_FILE_SIZE) return res.status(400).json({ error: "Die PDF-Datei ist zu groß oder leer." });
    if (units.length && !documentUnitsAreSubset(units, folder.units)) {
      return res.status(400).json({ error: "Die Dateifreigabe muss innerhalb der Ordnerfreigabe liegen." });
    }
    const name = pdfName(originalName);
    const limit = getDocumentStorageLimitBytes();
    if (getDocumentUsedBytes(metadata.files) + size > limit) {
      return res.status(400).json({ error: "Der verfügbare Dokumentenspeicher reicht für diese Datei nicht aus." });
    }

    const fileId = createDocumentId("file");
    const path = `files/${folder.id}/${fileId}.pdf`;
    const { data, error } = await adminClient.storage.from(DOCUMENT_BUCKET).createSignedUploadUrl(path);
    if (error || !data?.token) return res.status(500).json({ error: "Upload konnte nicht vorbereitet werden." });
    return res.status(200).json({ success: true, fileId, path, token: data.token, name, units });
  }

  if (action === "finalize-upload") {
    const fileId = String(body.fileId || "");
    const folder = metadata.folders.find(item => item.id === String(body.folderId || ""));
    const path = String(body.path || "");
    const name = pdfName(body.name);
    const units = sharingUnits(body.units);
    if (!folder || !/^file_[0-9a-f-]{36}$/i.test(fileId) || path !== `files/${folder.id}/${fileId}.pdf`) {
      return res.status(400).json({ error: "Uploaddaten sind ungültig." });
    }
    const stored = metadata.files.find(item => item.id === fileId || item.storagePath === path);
    if (stored) {
      // The write may have succeeded but its HTTP response may have been lost.
      if (stored.id === fileId && stored.storagePath === path && !stored.pendingDelete &&
          stored.folderId === folder.id && stored.uploadedBy === authorized.user.id &&
          stored.name === name && JSON.stringify(stored.units) === JSON.stringify(units)) {
        return res.status(200).json({ success: true, file: stored, library: coachLibrary(metadata) });
      }
      throw new DocumentConflictError();
    }
    if (units.length && !documentUnitsAreSubset(units, folder.units)) {
      return res.status(400).json({ error: "Die Dateifreigabe muss innerhalb der Ordnerfreigabe liegen." });
    }

    const { data: objects, error: listError } = await adminClient.storage
      .from(DOCUMENT_BUCKET)
      .list(`files/${folder.id}`, { search: `${fileId}.pdf`, limit: 10 });
    const object = objects?.find(item => item.name === `${fileId}.pdf`);
    if (listError) throw listError;
    if (!object) return res.status(400).json({ error: "Die hochgeladene Datei wurde nicht gefunden." });
    const size = Number(object.metadata?.size || 0);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_DOCUMENT_FILE_SIZE) {
      await adminClient.storage.from(DOCUMENT_BUCKET).remove([path]);
      return res.status(400).json({ error: "Die PDF-Datei ist zu groß oder leer." });
    }
    if (getDocumentUsedBytes(metadata.files) + size > getDocumentStorageLimitBytes()) {
      await adminClient.storage.from(DOCUMENT_BUCKET).remove([path]);
      return res.status(400).json({ error: "Der verfügbare Dokumentenspeicher reicht für diese Datei nicht aus." });
    }

    try {
      await verifyPdf(adminClient, path);
    } catch (error) {
      if (!(error instanceof DocumentValidationError)) throw error;
      await adminClient.storage.from(DOCUMENT_BUCKET).remove([path]);
      throw error;
    }

    const file = {
      id: fileId,
      folderId: folder.id,
      name,
      units,
      size,
      mimeType: "application/pdf",
      storagePath: path,
      uploadedBy: authorized.user.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    metadata.files.push(file);
    return commitChange(res, adminClient, metadata, { file });
  }

  if (action === "update-file") {
    const file = metadata.files.find(item => item.id === String(body.fileId || ""));
    if (!file) return res.status(404).json({ error: "Datei wurde nicht gefunden." });
    if (file.pendingDelete) throw new DocumentValidationError("Bitte schließe zuerst das Löschen ab.");
    const folder = metadata.folders.find(item => item.id === (body.folderId ?? file.folderId));
    if (!folder) throw new DocumentValidationError("Der Zielordner wurde nicht gefunden.");
    const units = sharingUnits(body.units, folder.units);
    file.name = pdfName(body.name);
    file.folderId = folder.id; // The immutable private storage key does not change.
    file.units = units;
    file.updatedAt = new Date().toISOString();
    return commitChange(res, adminClient, metadata, { file });
  }

  if (action === "delete-file") {
    const file = metadata.files.find(item => item.id === String(body.fileId || ""));
    if (!file) return res.status(404).json({ error: "Datei wurde nicht gefunden." });
    // Persist the intent before removing bytes. A retry can finish either step.
    if (!file.pendingDelete) {
      file.pendingDelete = true;
      await saveDocumentMetadata(adminClient, metadata);
    }
    const { error } = await adminClient.storage.from(DOCUMENT_BUCKET).remove([file.storagePath]);
    if (error && error.code !== "NoSuchKey") {
      return res.status(503).json({
        error: "Löschen noch ausständig. Die PDF ist für Spieler gesperrt. Bitte versuche es erneut.",
        library: coachLibrary(metadata)
      });
    }
    metadata.files = metadata.files.filter(item => item.id !== file.id);
    return commitChange(res, adminClient, metadata);
  }

  return res.status(400).json({ error: "Unbekannte Dokumentaktion." });
}

export function createDocumentsHandler({
  adminClient = supabaseAdmin,
  authorize = requireRole,
  verifyPdf = verifyUploadedPdf
} = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "private, no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    try {
      if (!adminClient) throw new Error("Supabase configuration is missing.");
      const authorized = await authorize(req, res, adminClient, req.method === "GET" ? ALL_ROLES : COACH_ROLES);
      if (!authorized) return;
      if (req.method === "POST" && !isCoach(authorized)) {
        return res.status(403).json({ error: "Nur Coaches und Admins dürfen Dokumente verwalten." });
      }
      await ensureDocumentBucket(adminClient);
      for (let attempt = 0; ; attempt++) {
        const metadata = await loadDocumentMetadata(adminClient);
        if (req.method === "GET") return await handleGet(req, res, authorized, metadata, adminClient);
        try {
          return await handlePost(req, res, authorized, metadata, adminClient, verifyPdf);
        } catch (error) {
          if (!(error instanceof DocumentConflictError) || req.body?.action !== "create-folder" || attempt >= 2) {
            throw error;
          }
        }
      }
    } catch (error) {
      if (error instanceof DocumentValidationError) {
        return res.status(400).json({ error: error.message });
      }
      if (error instanceof DocumentConflictError) {
        return res.status(409).json({ error: error.message, conflict: true });
      }
      console.error("Fehler in der Dokumentenablage", error.code || error.status || error.name);
      return res.status(503).json({
        error: error instanceof DocumentStoreError ? error.message :
          "Die Ablage ist gerade nicht erreichbar. Bitte aktualisiere die Ansicht und prüfe den letzten Stand."
      });
    }
  };
}

export default createDocumentsHandler();

