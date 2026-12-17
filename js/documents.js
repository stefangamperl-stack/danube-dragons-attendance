const documentLibrary = {
  folders: [], files: [], storage: null, revision: undefined, error: "",
  expanded: new Set(), busy: false, requestId: 0, owner: null, playerUnitsLoaded: false
};

function resetDocumentLibrary() {
  documentLibrary.requestId++;
  documentLibrary.expanded.clear();
  Object.assign(documentLibrary, {
    folders: [], files: [], storage: null, revision: undefined, error: "", owner: null
  });
  state.editingDocumentFolderId = state.editingDocumentFileId = null;
}

function isDocumentCoach() {
  return state.currentUser?.role === "adminCoach" || state.currentUser?.role === "headAdmin";
}

async function requestDocuments(query = "", options = {}) {
  const headers = await buildApiAuthHeaders();
  let response;
  try {
    response = await fetch(`/api/documents${query}`, {
      method: options.method || "GET",
      headers,
      cache: "no-store",
      body: options.body ? JSON.stringify(options.body) : undefined
    });
  } catch {
    throw new Error("Die Verbindung wurde unterbrochen. Bitte aktualisiere die Ablage und prüfe den letzten Stand.");
  }

  let result = null;
  try {
    result = await response.json();
  } catch {
    result = null;
  }

  if (!response.ok || !result) {
    const error = new Error(result?.error || "Keine gültige Antwort von der Ablage. Bitte versuche es erneut.");
    error.status = response.status;
    error.library = result?.library;
    error.conflict = result?.conflict;
    throw error;
  }
  return result;
}

function applyDocumentLibrary(result) {
  if (!Array.isArray(result?.folders) || !Array.isArray(result?.files)) {
    throw new Error("Die Ablage ist unvollständig. Bitte lade sie erneut.");
  }
  documentLibrary.folders = result.folders;
  documentLibrary.files = result.files;
  documentLibrary.storage = result.storage || null;
  documentLibrary.revision = result.revision;
  documentLibrary.error = "";
  documentLibrary.owner = state.currentUser;
}

async function loadDocuments({ silent = false } = {}) {
  const owner = state.currentUser;
  if (owner !== documentLibrary.owner) resetDocumentLibrary();
  const id = ++documentLibrary.requestId;
  try {
    const result = await requestDocuments();
    if (owner !== state.currentUser || id !== documentLibrary.requestId) return false;
    applyDocumentLibrary(result);
    return true;
  } catch (error) {
    if (owner !== state.currentUser || id !== documentLibrary.requestId) return false;
    documentLibrary.error = error.message || "Die Ablage konnte nicht geladen werden.";
    if (!silent) alert(documentLibrary.error);
    return false;
  }
}

async function loadDocumentPlayerUnits({ silent = true } = {}) {
  if (!isDocumentCoach()) return;
  documentLibrary.playerUnitsLoaded = false;
  try {
    const owner = state.currentUser;
    const result = await requestDocuments("?action=player-units");
    if (owner !== state.currentUser) return;
    if (!result.playerUnits) throw new Error("Freigaben konnten nicht geladen werden.");
    documentLibrary.playerUnitsLoaded = true;
    const mappings = result.playerUnits;
    players.forEach(player => {
      player.secondaryUnit = mappings[player.id] || "";
    });
  } catch (error) {
    console.error("Fehler beim Laden der zweiten Dokumenten-Units:", error);
    if (!silent) alert(error.message || "Die zweite Unit konnte nicht geladen werden.");
  }
}

async function savePlayerDocumentUnit(playerId, unit, { silent = false } = {}) {
  const player = players.find(item => item.id === playerId);
  if (player && !documentLibrary.playerUnitsLoaded) return false;
  const previousUnit = player?.secondaryUnit || "";
  if (previousUnit === unit) return true;
  try {
    const result = await requestDocuments("", {
      method: "POST",
      body: { action: "set-secondary-unit", playerId, unit, previousUnit }
    });
    if (player) player.secondaryUnit = result.unit || "";
    return true;
  } catch (error) {
    console.error("Fehler beim Speichern der zweiten Dokumenten-Unit:", error);
    if (!silent) alert(error.message || "Die zweite Unit konnte nicht gespeichert werden.");
    return false;
  }
}

function formatDocumentBytes(value) {
  const bytes = Math.max(0, Number(value || 0));
  const unit = bytes < 1024 ? 0 : bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 * 0.99 ? 2 : 3;
  const amount = new Intl.NumberFormat("de-AT", { maximumFractionDigits: 2 }).format(bytes / 1024 ** unit);
  return amount + " " + ["B", "KB", "MB", "GB"][unit];
}

function formatDocumentDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("de-AT", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  }).format(date);
}

function documentSharingLabel(units) {
  if (!units?.length) return "Nur Coaches und Admins";
  return units.length === unitOrder.length ? "Alle Units" : units.join(", ");
}

function renderDocumentUnitSelector(name, selectedUnits = [], allowedUnits = unitOrder) {
  const selected = new Set(selectedUnits.filter(unit => allowedUnits.includes(unit)));
  return `
    <div class="documentSharing" data-selector="${name}">
      <div class="documentUnitGrid" role="group" aria-label="Freigegebene Positionen">
        ${unitOrder.map(unit => `
          <label class="documentUnitOption">
            <input type="checkbox" name="${name}" value="${unit}" onchange="syncSharingLabel('${name}')"
              ${selected.has(unit) && allowedUnits.includes(unit) ? "checked" : ""}
              ${allowedUnits.includes(unit) ? "" : "disabled"} />
            <span>${unit}</span>
          </label>
        `).join("")}
      </div>
      <div class="documentSharingActions">
        <button type="button" ${allowedUnits.length ? "" : "disabled"} onclick="selectDocumentUnits('${name}',true)">Alle erlaubten</button>
        <button type="button" ${allowedUnits.length ? "" : "disabled"} onclick="selectDocumentUnits('${name}',false)">Keine</button>
      </div>
      <span class="documentSharingLabel" aria-live="polite">${escapeHtml(documentSharingLabel([...selected]))}</span>
    </div>
  `;
}

function getDocumentUnitSelection(name) {
  return [...document.querySelectorAll(`input[name="${name}"]:checked:not(:disabled)`)].map(input => input.value);
}

function syncSharingLabel(name) {
  const container = document.querySelector(`[data-selector="${name}"]`);
  container.querySelector(".documentSharingLabel").textContent = documentSharingLabel(getDocumentUnitSelection(name));
  container.querySelectorAll("button").forEach(button => {
    button.disabled = !container.querySelector("input:enabled");
  });
}

function selectDocumentUnits(name, checked) {
  document.querySelectorAll(`input[name="${name}"]:enabled`).forEach(input => { input.checked = checked; });
  syncSharingLabel(name);
}

function syncDocumentFolderUnitOptions(parentId, selectorName) {
  const allowed = getDocumentFolder(parentId)?.units || unitOrder;
  document.querySelectorAll(`input[name="${selectorName}"]`).forEach(input => {
    input.disabled = !allowed.includes(input.value);
    if (input.disabled) input.checked = false;
  });
  syncSharingLabel(selectorName);
}

function getDocumentFolder(folderId) {
  return documentLibrary.folders.find(folder => folder.id === folderId) || null;
}

function getDocumentFolderDescendants(folderId) {
  const result = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    documentLibrary.folders.forEach(folder => {
      if (!result.has(folder.id) && (folder.parentId === folderId || result.has(folder.parentId))) {
        result.add(folder.id);
        changed = true;
      }
    });
  }
  return result;
}

function documentFolderPath(folder) {
  const names = [];
  const seen = new Set();
  while (folder && !seen.has(folder.id)) {
    seen.add(folder.id);
    names.unshift(folder.name);
    folder = getDocumentFolder(folder.parentId);
  }
  return names.join(" / ");
}

function renderDocumentParentOptions(selectedParentId = "", editingFolderId = "", forFile = false) {
  const blocked = editingFolderId ? getDocumentFolderDescendants(editingFolderId) : new Set();
  const options = documentLibrary.folders
    .filter(folder => folder.id !== editingFolderId && !blocked.has(folder.id))
    .map(folder => ({ id: folder.id, path: documentFolderPath(folder) }))
    .sort((a, b) => a.path.localeCompare(b.path, "de"));
  return `
    ${forFile ? "" : '<option value="">Oberste Ebene</option>'}
    ${options.map(folder => `<option value="${folder.id}" ${folder.id === selectedParentId ? "selected" : ""}>${escapeHtml(folder.path)}</option>`).join("")}
  `;
}

function renderDocumentFile(file, coachMode) {
  const isEditing = state.editingDocumentFileId === file.id;
  const folder = getDocumentFolder(file.folderId);
  const allowedUnits = folder?.units || unitOrder;

  if (coachMode && file.pendingDelete) {
    return `<div class="documentFile documentPending">
      <strong>${escapeHtml(file.name)}</strong>
      <span>Löschen ausständig. Für Spieler gesperrt.</span>
      <button class="dangerButton" type="button" onclick="deleteDocumentFile('${file.id}')">Löschen abschließen</button>
    </div>`;
  }

  if (coachMode && isEditing) {
    return `
      <div class="documentFile documentFileEditing">
        <div class="field">
          <label for="documentFileName-${file.id}">Dateiname</label>
          <input id="documentFileName-${file.id}" class="input" maxlength="120" value="${escapeHtml(file.name)}" />
        </div>
        <div class="field">
          <label for="documentFileFolder-${file.id}">Zielordner</label>
          <select id="documentFileFolder-${file.id}" class="select" onchange="syncDocumentFolderUnitOptions(this.value,'documentFileUnits-${file.id}')">
            ${renderDocumentParentOptions(file.folderId, "", true)}
          </select>
        </div>
        <div class="field">
          <label>Sichtbar für Positionen</label>
          ${renderDocumentUnitSelector(`documentFileUnits-${file.id}`, file.units, allowedUnits)}
        </div>
        <div class="rowActions">
          <button class="button" type="button" onclick="updateDocumentFile('${file.id}')">Speichern</button>
          <button class="secondaryButton" type="button" onclick="cancelDocumentFileEdit()">Abbrechen</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="documentFile">
      <div class="documentFileIcon" aria-hidden="true">PDF</div>
      <div class="documentFileInfo">
        <strong>${escapeHtml(file.name)}</strong>
        <span>${formatDocumentBytes(file.size)}${file.createdAt ? ` · ${formatDocumentDate(file.createdAt)}` : ""}</span>
        ${coachMode ? `<span>${escapeHtml(documentSharingLabel(file.units))}</span>` : ""}
      </div>
      <div class="documentFileActions">
        <button class="secondaryButton" type="button" onclick="openDocument('${file.id}')">Öffnen</button>
        ${coachMode ? `
          <button class="secondaryButton" type="button" onclick="startDocumentFileEdit('${file.id}')">Bearbeiten</button>
          <button class="dangerButton" type="button" onclick="deleteDocumentFile('${file.id}')">Löschen</button>
        ` : ""}
      </div>
    </div>
  `;
}

function toggleDocumentFolder(folderId, button) {
  const opening = !documentLibrary.expanded.has(folderId);
  if (opening) documentLibrary.expanded.add(folderId);
  else documentLibrary.expanded.delete(folderId);
  document.getElementById("folderContent-" + folderId).hidden = !opening;
  button.setAttribute("aria-expanded", String(opening));
}

function renderDocumentFolder(folder, staff, siblings, index, depth = 0) {
  const editing = staff && state.editingDocumentFolderId === folder.id;
  const files = documentLibrary.files.filter(file => file.folderId === folder.id);
  const children = documentLibrary.folders.filter(item => item.parentId === folder.id);
  const parent = getDocumentFolder(folder.parentId);
  const expanded = documentLibrary.expanded.has(folder.id);
  const count = `${files.length} ${files.length === 1 ? "PDF" : "PDFs"}` +
    (children.length ? ` · ${children.length} Unterordner` : "");
  const empty = !children.length && !files.length;
  const showUpload = staff && !editing;
  return `
    <section class="documentTreeBranch" id="folder-${folder.id}" style="--document-depth:${depth > 0 && depth < 5 ? 1 : 0}">
      <div class="documentFolderCard">
        <button type="button" class="documentFolderToggle" aria-expanded="${expanded}" aria-controls="folderContent-${folder.id}" onclick="toggleDocumentFolder('${folder.id}',this)">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
            <path d="M3 19V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" stroke-linejoin="round"/>
          </svg>
          <span>
            <strong class="documentFolderTitle">${escapeHtml(folder.name)}</strong>
            <span class="documentFolderCount">${count}</span>
            ${staff ? `<span class="documentSharingLabel">${escapeHtml(documentSharingLabel(folder.units))}</span>` : ""}
          </span>
          <span class="documentChevron" aria-hidden="true">⌄</span>
        </button>
        <div id="folderContent-${folder.id}" ${expanded ? "" : "hidden"}>
          ${staff ? (editing ? `
            <div class="documentFolderEditGrid">
              <div class="field">
                <label for="documentFolderName-${folder.id}">Ordnername</label>
                <input id="documentFolderName-${folder.id}" class="input" maxlength="120" value="${escapeHtml(folder.name)}" />
              </div>
              <div class="field">
                <label for="documentFolderParent-${folder.id}">Übergeordneter Ordner</label>
                <select id="documentFolderParent-${folder.id}" class="select" onchange="syncDocumentFolderUnitOptions(this.value,'documentFolderUnits-${folder.id}')">
                  ${renderDocumentParentOptions(folder.parentId || "", folder.id)}
                </select>
              </div>
            </div>
            <div class="field">
              <label>Freigabe für Spieler</label>
              ${renderDocumentUnitSelector(`documentFolderUnits-${folder.id}`, folder.units, parent?.units || unitOrder)}
            </div>
            <div class="rowActions">
              <button class="button" type="button" onclick="updateDocumentFolder('${folder.id}')">Speichern</button>
              <button class="secondaryButton" type="button" onclick="cancelDocumentFolderEdit()">Abbrechen</button>
            </div>
          ` : `
            <div class="documentFolderActions">
              <button class="iconButton" type="button" title="Nach oben" aria-label="Ordner nach oben" ${index === 0 ? "disabled" : ""} onclick="moveDocumentFolder('${folder.id}','up')">↑</button>
              <button class="iconButton" type="button" title="Nach unten" aria-label="Ordner nach unten" ${index === siblings.length - 1 ? "disabled" : ""} onclick="moveDocumentFolder('${folder.id}','down')">↓</button>
              <button class="secondaryButton" type="button" onclick="startDocumentFolderEdit('${folder.id}')">Bearbeiten</button>
              <button class="dangerButton" type="button" ${empty ? "" : "disabled"} onclick="deleteDocumentFolder('${folder.id}')">Löschen</button>
            </div>
            ${empty ? "" : '<p class="documentHint">Zum Löschen zuerst alle PDFs und Unterordner verschieben oder entfernen.</p>'}
          `) : ""}
          ${files.length || empty ? `<div class="documentFiles">
            ${files.map(file => renderDocumentFile(file, staff)).join("")}
            ${empty ? '<p class="smallMuted documentEmptyHint">Dieser Ordner ist leer.</p>' : ""}
          </div>` : ""}
          ${showUpload ? `
            <details class="documentUploadBox">
              <summary>PDF hinzufügen</summary>
              <div class="field">
                <label for="documentUpload-${folder.id}">PDF auswählen</label>
                <input id="documentUpload-${folder.id}" class="input" type="file" accept="application/pdf,.pdf" />
              </div>
              <div class="field">
                <label>Freigabe für Spieler</label>
                ${renderDocumentUnitSelector(`documentUploadUnits-${folder.id}`, folder.units, folder.units)}
              </div>
              <button class="button" type="button" onclick="uploadDocument('${folder.id}')">PDF hochladen</button>
            </details>
          ` : ""}
          ${children.map((child, i) => renderDocumentFolder(child, staff, children, i, depth + 1)).join("")}
        </div>
      </div>
    </section>
  `;
}

function getRootDocumentFolders() {
  const ids = new Set(documentLibrary.folders.map(folder => folder.id));
  return documentLibrary.folders.filter(folder => !folder.parentId || !ids.has(folder.parentId));
}

function renderDocumentStorage() {
  const storage = documentLibrary.storage;
  if (!storage) return "";
  const percent = storage.limitBytes > 0
    ? Math.min(100, Math.round((storage.usedBytes / storage.limitBytes) * 100))
    : 0;
  return `
    <div class="card documentStorageCard">
      <div class="documentStorageHeader">
        <div>
          <div class="smallMuted">Speicher für Teamdokumente</div>
          <strong>${formatDocumentBytes(storage.availableBytes)} verfügbar</strong>
        </div>
        <span>${formatDocumentBytes(storage.usedBytes)} von ${formatDocumentBytes(storage.limitBytes)}</span>
      </div>
      <div class="documentStorageTrack" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
        <span style="width:${percent}%"></span>
      </div>
      <p class="documentHint">Maximal ${formatDocumentBytes(storage.maxFileSizeBytes)} pro PDF.</p>
    </div>
  `;
}

function renderDocumentsView() {
  const content = document.getElementById("content");
  document.getElementById("screenTitle").textContent = "Dokumente";
  document.getElementById("screenSubtitle").textContent = isDocumentCoach()
    ? "Ordner, PDF-Dateien und Positionsfreigaben verwalten"
    : "Für deine Position freigegebene Unterlagen";

  if (documentLibrary.error) {
    content.innerHTML = `
      <div class="card documentErrorCard">
        <h2>Dokumente nicht verfügbar</h2>
        <p>${escapeHtml(documentLibrary.error)}</p>
        <button class="button" type="button" onclick="reloadDocumentsView()">Erneut versuchen</button>
      </div>
    `;
    return;
  }

  const roots = getRootDocumentFolders();
  const staff = isDocumentCoach();
  content.innerHTML = `
    ${staff ? `
      ${renderDocumentStorage()}
      <details class="card documentCreateFolderCard" ${roots.length ? "" : "open"}>
        <summary>Neuen Ordner anlegen</summary>
        <div class="documentFolderEditGrid">
          <div class="field">
            <label for="documentNewFolderName">Ordnername</label>
            <input id="documentNewFolderName" class="input" maxlength="120" placeholder="z. B. Playbooks" />
          </div>
          <div class="field">
            <label for="documentNewFolderParent">Übergeordneter Ordner</label>
            <select id="documentNewFolderParent" class="select" onchange="syncDocumentFolderUnitOptions(this.value,'documentNewFolderUnits')">${renderDocumentParentOptions()}</select>
          </div>
        </div>
        <div class="field">
          <label>Freigabe für Spieler</label>
          <span class="documentHint">Ohne Auswahl sehen nur Coaches und Admins den Ordner. Du kannst ihn auch ohne PDF anlegen.</span>
          ${renderDocumentUnitSelector("documentNewFolderUnits")}
        </div>
        <button class="button" type="button" onclick="createDocumentFolder()">Ordner anlegen</button>
      </details>
    ` : ""}
    <div class="documentLibraryHeading">
      <h2>${staff ? "Ordner" : "Teamdokumente"}</h2>
      <button class="secondaryButton" type="button" onclick="reloadDocumentsView()">Aktualisieren</button>
    </div>
    <div class="documentFeedback" role="status" aria-live="polite" hidden></div>
    <div class="documentTree ${staff ? "coachDocumentTree" : "playerDocumentTree"}">
      ${roots.map((folder, i) => renderDocumentFolder(folder, staff, roots, i)).join("")}
      ${roots.length ? "" : `<div class="card"><p class="smallMuted">${staff ? "Noch keine Ordner vorhanden." : "Für deine Units sind derzeit keine Ordner freigegeben."}</p></div>`}
    </div>
  `;
}

async function reloadDocumentsView() {
  if (documentLibrary.busy) return;
  const owner = state.currentUser;
  state.editingDocumentFolderId = state.editingDocumentFileId = null;
  await loadDocuments({ silent: true });
  if (state.currentView === "documents" && owner === state.currentUser) renderDocumentsView();
}

function showDocumentFeedback(message, failed = false) {
  const panel = document.querySelector(".documentFeedback");
  if (!panel) return;
  panel.textContent = message;
  panel.classList.toggle("isError", failed);
  panel.hidden = false;
  if (failed) panel.scrollIntoView({ block: "nearest" });
}

function expandDocumentPath(folderId) {
  const seen = new Set();
  while (folderId && !seen.has(folderId)) {
    seen.add(folderId);
    documentLibrary.expanded.add(folderId);
    folderId = getDocumentFolder(folderId)?.parentId;
  }
}

// A second tap must not duplicate a write. Only use the matching server response,
// and never repaint a different view or another user's document library.
async function changeDocuments(body, message, uploadFile) {
  if (documentLibrary.busy || !isDocumentCoach()) return;
  const owner = state.currentUser;
  const id = ++documentLibrary.requestId;
  const current = () => state.currentView === "documents" && state.currentUser === owner && id === documentLibrary.requestId;
  const post = data => requestDocuments("", { method: "POST", body: { ...data, revision: documentLibrary.revision } });
  documentLibrary.busy = true;
  try {
    let result = await post(body);
    if (uploadFile) {
      if (!current()) return;
      const { error } = await supabaseClient.storage.from("salix-documents")
        .uploadToSignedUrl(result.path, result.token, uploadFile, { contentType: "application/pdf", upsert: false });
      if (error) throw new Error("Die PDF konnte nicht übertragen werden. Bitte prüfe die Verbindung.");
      if (owner !== state.currentUser) return;
      const finish = {
        action: "finalize-upload", folderId: body.folderId, fileId: result.fileId,
        path: result.path, name: result.name, units: result.units
      };
      // Retry the same upload ID after temporary failures, never transfer a second copy.
      try {
        result = await post(finish);
      } catch (error) {
        if (error.status && error.status < 500 && !error.conflict) throw error;
        if (owner !== state.currentUser) return;
        result = await post(finish);
      }
    }
    if (!current()) return;
    if (!result.success) throw new Error("Speicherung nicht bestätigt. Bitte aktualisiere die Ablage.");
    const library = result.library || await requestDocuments();
    if (!current()) return;
    applyDocumentLibrary(library);
    state.editingDocumentFolderId = state.editingDocumentFileId = null;
    const target = result.folder?.id || result.file?.folderId || body.folderId;
    if (body.action === "delete-folder") documentLibrary.expanded.delete(body.folderId);
    else expandDocumentPath(target);
    renderDocumentsView();
    showDocumentFeedback(message);
    const card = document.getElementById("folder-" + target);
    if (card && body.action !== "delete-folder") {
      card.querySelector(".documentFolderToggle")?.scrollIntoView({ block: "nearest" });
    }
  } catch (error) {
    if (!current()) return;
    if (error.library || error.conflict || error.status === 404 || error.status === 403 || error.status === 401) {
      state.editingDocumentFolderId = state.editingDocumentFileId = null;
      if (error.library) applyDocumentLibrary(error.library);
      else {
        const latest = await loadDocuments({ silent: true });
        if (owner !== state.currentUser || state.currentView !== "documents") return;
        if (!latest) return renderDocumentsView();
      }
      renderDocumentsView();
    }
    showDocumentFeedback(error.conflict
      ? "Jemand hat die Ablage geändert. Die aktuelle Version ist geladen. Bitte prüfe deine Änderung und versuche es erneut."
      : error.message || "Bitte prüfe deine Verbindung und aktualisiere die Ablage.", true);
  } finally {
    documentLibrary.busy = false;
  }
}

function createDocumentFolder() {
  const name = document.getElementById("documentNewFolderName").value.trim();
  const parentId = document.getElementById("documentNewFolderParent").value;
  const units = getDocumentUnitSelection("documentNewFolderUnits");
  if (!name) return showDocumentFeedback("Bitte einen Ordnernamen eingeben.", true);
  return changeDocuments({ action: "create-folder", name, parentId, units }, `Ordner „${name}“ angelegt.`);
}

function startDocumentFolderEdit(folderId) {
  state.editingDocumentFolderId = folderId;
  state.editingDocumentFileId = null;
  renderDocumentsView();
  document.getElementById("documentFolderName-" + folderId)?.focus();
}

function cancelDocumentFolderEdit() {
  state.editingDocumentFolderId = null;
  renderDocumentsView();
}

function updateDocumentFolder(folderId) {
  const name = document.getElementById(`documentFolderName-${folderId}`).value.trim();
  const parentId = document.getElementById(`documentFolderParent-${folderId}`).value;
  const units = getDocumentUnitSelection(`documentFolderUnits-${folderId}`);
  if (!name) return showDocumentFeedback("Bitte einen Ordnernamen eingeben.", true);
  return changeDocuments({ action: "update-folder", folderId, name, parentId, units }, "Ordner gespeichert.");
}

function moveDocumentFolder(folderId, direction) {
  return changeDocuments({ action: "move-folder", folderId, direction }, "Reihenfolge gespeichert.");
}

function deleteDocumentFolder(folderId) {
  const folder = getDocumentFolder(folderId);
  if (!folder || !window.confirm(`Leeren Ordner „${documentFolderPath(folder)}“ löschen?`)) return;
  return changeDocuments({ action: "delete-folder", folderId }, `Ordner „${folder.name}“ gelöscht.`);
}

function uploadDocument(folderId) {
  const file = document.getElementById(`documentUpload-${folderId}`)?.files?.[0];
  const units = getDocumentUnitSelection(`documentUploadUnits-${folderId}`);
  if (!file || !file.name.toLowerCase().endsWith(".pdf")) return showDocumentFeedback("Bitte eine PDF auswählen.", true);
  if (!file.size || file.size > documentLibrary.storage.maxFileSizeBytes) {
    return showDocumentFeedback("Die PDF ist leer oder überschreitet die maximale Dateigröße.", true);
  }
  if (file.size > documentLibrary.storage.availableBytes) return showDocumentFeedback("Zu wenig Speicherplatz für diese PDF.", true);
  return changeDocuments({ action: "prepare-upload", folderId, fileName: file.name, size: file.size, units }, "PDF hochgeladen.", file);
}

function startDocumentFileEdit(fileId) {
  state.editingDocumentFileId = fileId;
  state.editingDocumentFolderId = null;
  renderDocumentsView();
  document.getElementById("documentFileName-" + fileId)?.focus();
}

function cancelDocumentFileEdit() {
  state.editingDocumentFileId = null;
  renderDocumentsView();
}

function updateDocumentFile(fileId) {
  const name = document.getElementById(`documentFileName-${fileId}`).value.trim();
  const folderId = document.getElementById(`documentFileFolder-${fileId}`).value;
  const units = getDocumentUnitSelection(`documentFileUnits-${fileId}`);
  if (!name) return showDocumentFeedback("Bitte einen Dateinamen eingeben.", true);
  return changeDocuments({ action: "update-file", fileId, folderId, name, units }, "PDF gespeichert.");
}

function deleteDocumentFile(fileId) {
  const file = documentLibrary.files.find(item => item.id === fileId);
  if (!file || !window.confirm(`PDF „${file.name}“ endgültig löschen?`)) return;
  return changeDocuments({ action: "delete-file", fileId, folderId: file.folderId }, `PDF „${file.name}“ gelöscht.`);
}

async function openDocument(fileId) {
  const newTab = window.open("", "_blank");
  if (newTab) {
    newTab.opener = null;
    newTab.document.title = "Dokument wird geöffnet";
    newTab.document.body.textContent = "Dokument wird geöffnet …";
  }

  try {
    const owner = state.currentUser;
    const result = await requestDocuments(`?action=download&fileId=${encodeURIComponent(fileId)}`);
    if (state.currentUser !== owner) {
      newTab?.close();
      return;
    }
    if (!result.signedUrl) throw new Error("Die PDF konnte nicht geöffnet werden.");
    if (newTab) newTab.location.replace(result.signedUrl);
    else window.location.assign(result.signedUrl);
  } catch (error) {
    if (newTab) newTab.close();
    if ([401, 403, 404].includes(error.status) && state.currentView === "documents") await reloadDocumentsView();
    showDocumentFeedback(error.message || "Die Datei konnte nicht geöffnet werden.", true);
  }
}
