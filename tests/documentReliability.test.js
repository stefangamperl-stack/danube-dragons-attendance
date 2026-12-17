import test from "node:test";
import assert from "node:assert/strict";
import { createApiHarness } from "./documentHarness.js";

const player = { role: "player", profileId: "profile-player-1" };
function setup(options) {
  const { call, adminClient } = createApiHarness(options);
  const post = (action, data, actor) => call({ method: "POST", body: { action, ...data }, ...actor });
  const create = (name, units = ["QB"], parentId = "") => post("create-folder", { name, units, parentId });
  const upload = async (folderId, units = ["QB"]) => {
    const { body } = await post("prepare-upload", { folderId, units, size: 12, name: "Spielplan.pdf" });
    assert.ok(body.path);
    adminClient.storage.putFile(body.path, "%PDF-1.6\nend");
    return post("finalize-upload", { ...body, folderId });
  };
  return { call, post, create, upload, storage: adminClient.storage };
}

test("concurrent saves cannot silently overwrite one another", async () => {
  const { create, call } = setup();
  const results = await Promise.all(["A", "B", "C"].map(name => create(name)));
  assert.ok(results.every(r => r.statusCode === 200));
  assert.deepEqual((await call()).body.folders.map(f => f.name).sort(), ["A", "B", "C"]);
});

test("invalid metadata never becomes an empty writable library", async () => {
  const { storage, create } = setup();
  storage.putFile("_meta/folders.json", "[{", "application/json");
  const res = await create("Neu");
  assert.equal(res.statusCode, 503);
  assert.equal(storage.uploads.length, 0);
});

test("a failed index write cannot destroy a PDF", async () => {
  const { storage, post, create, upload, call } = setup();
  const { body: { folder } } = await create("Team");
  const { body: { file } } = await upload(folder.id);
  storage.fail.upload = { status: 503, message: "unavailable" };
  const failed = await post("delete-file", { fileId: file.id });
  assert.equal(failed.statusCode, 503);
  assert.ok(storage.objects.has(file.storagePath));
  assert.equal((await call(player)).body.files.length, 1);
});

test("out of scope children and cycles return structured errors", async () => {
  const { create, post } = setup();
  const { body: { folder } } = await create("Offense");
  assert.equal((await create("LB", ["LB"], folder.id)).statusCode, 400);
  const { body: { folder: child } } = await create("QB", ["QB"], folder.id);
  const loop = await post("update-folder", { ...folder, folderId: folder.id, parentId: child.id });
  assert.equal(loop.statusCode, 400);
  assert.match(loop.body.error, /Unterordner/);
});

test("only staff can see a folder with no selected units, even after reloading", async () => {
  const { create, post, call } = setup();
  const created = await create("Vorbereitung", []);
  assert.equal(created.statusCode, 200);
  const { folder } = created.body;
  assert.equal((await call({ role: "headAdmin" })).body.folders.length, 1);
  assert.deepEqual((await call(player)).body.folders, []);
  assert.equal((await post("delete-folder", { folderId: folder.id })).statusCode, 200);
  assert.deepEqual((await call()).body.folders, []);
});

test("new folders are appended after gaps left by deletion", async () => {
  const { create, post, call } = setup();
  const { body: { folder } } = await create("Erster");
  await create("Zweiter");
  await post("delete-folder", { folderId: folder.id });
  await create("A");
  assert.deepEqual((await call()).body.folders.map(f => f.name), ["Zweiter", "A"]);
});

test("the first write preserves all three previous indexes, paths and secondary grants", async () => {
  const { storage, call, create, post } = setup();
  const original = {
    folders: [{ id: "folder_lb", name: "Defense", units: ["LB"], parentId: null }],
    files: [{ id: "file_old", folderId: "folder_lb", name: "Übung.pdf", storagePath: "files/folder_lb/file_old.pdf", size: 12, units: ["LB"] }],
    "player-units": { "player-1": "LB" }
  };
  for (const [key, value] of Object.entries(original)) {
    storage.putFile("_meta/" + key + ".json", JSON.stringify(value), "application/json");
  }
  storage.putFile(original.files[0].storagePath, "%PDF-1.6\nend");
  const before = (await call(player)).body;
  assert.equal(before.files[0].name, "Übung.pdf");
  assert.ok(!("storagePath" in before.files[0]));
  assert.equal(storage.uploads.length, 0);
  assert.equal((await create("Intern", [])).statusCode, 200);
  assert.deepEqual((await call(player)).body, before);
  assert.equal((await call()).body.storage.usedBytes, 12);
  const grant = { action: "download", fileId: "file_old" };
  assert.equal((await call({ ...player, query: grant })).statusCode, 200);
  assert.equal((await post("set-secondary-unit", { playerId: "player-1", unit: "unknown" })).statusCode, 400);
  assert.equal((await post("set-secondary-unit", { playerId: "player-1", unit: "", previousUnit: "" })).statusCode, 409);
  assert.equal((await post("set-secondary-unit", { playerId: "player-1", unit: "", previousUnit: "LB" })).statusCode, 200);
  const revoked = await call(player);
  assert.deepEqual(revoked.body.units, ["QB"]);
  assert.deepEqual(revoked.body.files, []);
  assert.deepEqual(revoked.body.folders, []);
  assert.equal((await call({ ...player, query: grant })).statusCode, 403);
  assert.deepEqual((await call()).body.files, original.files);
  assert.ok(storage.uploads.every(({ options }) => options.upsert === false));
});

test("players cannot mutate documents and never receive the storage balance or other players' units", async () => {
  const { post, create, storage, call } = setup();
  const { body: { folder } } = await create("Pläne");
  const count = storage.uploads.length;
  for (const action of ["create-folder", "update-folder", "delete-folder", "move-folder", "prepare-upload",
      "finalize-upload", "update-file", "delete-file", "set-secondary-unit"]) {
    const res = await post(action, { folderId: folder.id, units: ["QB"], name: "Test", playerId: "player-1", unit: "LB" }, player);
    assert.equal(res.statusCode, 403, action);
  }
  assert.equal(storage.uploads.length, count);
  const { body } = await call(player);
  assert.equal(body.storage, undefined);
  assert.equal(body.folders[0].units, undefined);
  assert.equal(body.folders[0].id, folder.id);
  assert.deepEqual((await call({ ...player, query: { action: "player-units" } })).body.playerUnits, { "player-1": "" });
  assert.equal((await call({ role: "player", profileId: "missing" })).statusCode, 404);
});

test("a missing or restricted ancestor denies direct downloads even for older inconsistent records", async () => {
  const { storage, call } = setup();
  const folders = [
    { id: "root", name: "Defense", units: ["LB"] },
    { id: "leaf", name: "Spielzüge", parentId: "root", units: ["QB"] },
    { id: "orphan", name: "Alt", parentId: "removed", units: ["QB"] },
    { id: "cycle", name: "Zyklus", parentId: "cycle", units: ["QB"] }
  ];
  storage.putFile("_meta/folders.json", JSON.stringify(folders));
  const files = folders.slice(1).map(({ id }) => ({
    id, folderId: id, name: "Alt.pdf", storagePath: "files/" + id + "/old.pdf", size: 100, units: ["QB"]
  }));
  storage.putFile("_meta/files.json", JSON.stringify(files));
  storage.putFile("_meta/player-units.json", JSON.stringify({ "player-1": "LB" }));
  const res = await call(player);
  assert.deepEqual(res.body.folders.map(f => f.id), ["root"]);
  assert.deepEqual(res.body.files, []);
  for (const { id } of files) {
    assert.equal((await call({ ...player, query: { action: "download", fileId: id } })).statusCode, 403);
  }
});

test("failed physical removal remains visible to staff only and can be retried after a reload", async () => {
  const { create, upload, post, call, storage } = setup();
  const { body: { folder } } = await create("Offense");
  const { body: { file } } = await upload(folder.id);
  const fileId = file.id;
  assert.equal((await post("delete-folder", { folderId: folder.id })).statusCode, 400);
  storage.fail.remove = { status: 503 };
  const failed = await post("delete-file", { fileId });
  assert.equal(failed.statusCode, 503);
  assert.ok((await call()).body.files[0].pendingDelete);
  assert.equal((await call()).body.storage.usedBytes, file.size);
  assert.deepEqual((await call(player)).body.files, []);
  assert.equal((await call({ ...player, query: { action: "download", fileId } })).statusCode, 404);
  assert.equal((await post("update-file", { fileId, name: "Retry", units: ["QB"] })).statusCode, 400);
  delete storage.fail.remove;
  assert.equal((await post("delete-file", { fileId })).statusCode, 200);
  assert.equal((await call()).body.storage.usedBytes, 0);
  assert.equal(storage.objects.has(file.storagePath), false);
  assert.equal((await post("delete-folder", { folderId: folder.id })).statusCode, 200);
});

test("moving a PDF enforces target permissions, preserves its data and releases the source folder", async () => {
  const { create, upload, post, call, storage } = setup();
  const { body: { folder: first } } = await create("Team");
  const { body: { folder: second } } = await create("Nur RB", ["RB"]);
  const { body: { file } } = await upload(first.id);
  const input = { fileId: file.id, folderId: second.id, units: ["QB"], name: "Spielzüge.PDF" };
  assert.equal((await post("update-file", input)).statusCode, 400);
  const res = await post("update-file", { ...input, units: ["RB"] });
  assert.equal(res.body.file.folderId, second.id);
  assert.equal(res.body.file.storagePath, file.storagePath);
  assert.equal(res.body.file.name, "Spielzüge.pdf");
  assert.ok(storage.objects.has(file.storagePath));
  assert.equal((await post("delete-folder", { folderId: first.id })).statusCode, 200);
  assert.equal((await call({ ...player, query: { action: "download", fileId: file.id } })).statusCode, 403);
  assert.equal((await call({ ...player, profileId: "profile-player-2" })).body.files.length, 1);
});

test("duplicate names, stale edits, and incompatible reductions are rejected without writes", async () => {
  const { create, call, upload, post, storage } = setup();
  const { body: { folder, library } } = await create("Übungen");
  assert.equal((await create("  übungen  ")).statusCode, 400);
  await upload(folder.id);
  const count = storage.uploads.length;
  const input = { folderId: folder.id, name: "Neu", units: [] };
  assert.equal((await post("update-folder", input)).statusCode, 400);
  assert.equal((await post("update-folder", { ...input, units: ["QB"], revision: library.revision })).statusCode, 409);
  assert.equal((await post("update-folder", { ...input, units: ["bad"] })).statusCode, 400);
  assert.equal((await call()).body.folders[0].name, "Übungen");
  assert.equal(storage.uploads.length, count);
});

test("real PDF header check rejects renamed text and does not publish an invalid upload", async t => {
  const { create, upload, call, storage } = setup({ verifyPdf: undefined });
  const { body: { folder } } = await create("PDF");
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(new URL(url).hostname, "download.invalid");
    assert.equal(opts.headers.Range, "bytes=0-7");
    return new Response("No PDF", { status: 206 });
  });
  assert.equal((await upload(folder.id)).statusCode, 400);
  assert.equal([...storage.objects.keys()].some(path => path.startsWith("files/")), false);
  assert.deepEqual((await call()).body.files, []);
  globalThis.fetch.mock.mockImplementation(async () => new Response("%PDF-1.7", { status: 206 }));
  assert.equal((await upload(folder.id)).statusCode, 200);
});

test("storage allowance is rechecked with actual PDF size on completion", async t => {
  const prev = process.env.SALIX_DOCUMENT_STORAGE_LIMIT_BYTES;
  process.env.SALIX_DOCUMENT_STORAGE_LIMIT_BYTES = "20";
  t.after(() => {
    if (prev === undefined) delete process.env.SALIX_DOCUMENT_STORAGE_LIMIT_BYTES;
    else process.env.SALIX_DOCUMENT_STORAGE_LIMIT_BYTES = prev;
  });
  const { create, upload, call, post, storage } = setup();
  const { body: { folder } } = await create("Kader");
  const data = { name: "Test.pdf", folderId: folder.id, units: ["QB"] };
  for (const size of [-1, 0, 0.1, "invalid", 21]) {
    assert.equal((await post("prepare-upload", { ...data, size })).statusCode, 400);
  }
  await upload(folder.id);
  const { body } = await post("prepare-upload", { ...data, size: 2 });
  storage.putFile(body.path, "%PDF-1.6\nend");
  assert.equal((await post("finalize-upload", { ...body, folderId: folder.id })).statusCode, 400);
  assert.equal(storage.objects.has(body.path), false);
  assert.equal((await call()).body.storage.availableBytes, 8);
});

test("revision order stays correct beyond 10 and malformed latest data blocks writes", async () => {
  const { create, call, storage } = setup();
  for (let i = 0; i < 13; i++) assert.equal((await create("Ordner " + i)).statusCode, 200);
  assert.equal((await call()).body.folders.length, 13);
  assert.equal(storage.objects.size, 2);
  const version = storage.uploads.at(-1).path;
  storage.putFile(version, '{"folders": []}');
  assert.equal((await create("Neu")).statusCode, 503);
  assert.equal(storage.uploads.length, 13);
  storage.fail.list = { status: 503 };
  assert.equal((await call()).statusCode, 503);
});
