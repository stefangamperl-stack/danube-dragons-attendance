import test from "node:test";
import assert from "node:assert/strict";
import { createApiHarness } from "./documentHarness.js";
import { MAX_DOCUMENT_FILE_SIZE } from "../lib/documentStore.js";

test("the complete document manager lifecycle works with uncached metadata", async () => {
  const { adminClient, call } = createApiHarness();

  let response = await call();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.folders, []);
  assert.equal(adminClient.storage.bucket.public, false);

  response = await call({
    method: "POST",
    body: { action: "create-folder", name: "Defense", parentId: "", units: ["DL", "LB", "DB"] }
  });
  assert.equal(response.statusCode, 200);
  const defenseId = response.body.folder.id;

  response = await call();
  assert.equal(response.body.folders.length, 1, "an empty folder must remain visible after creation");

  response = await call({
    method: "POST",
    body: { action: "create-folder", name: "Linebacker", parentId: defenseId, units: ["LB"] }
  });
  assert.equal(response.statusCode, 200);
  const linebackerId = response.body.folder.id;

  response = await call({
    method: "POST",
    body: { action: "create-folder", name: "Offense", parentId: "", units: ["QB", "RB"] }
  });
  assert.equal(response.statusCode, 200);
  const offenseId = response.body.folder.id;

  response = await call({
    method: "POST",
    body: { action: "move-folder", folderId: offenseId, direction: "up" }
  });
  assert.equal(response.statusCode, 200);
  response = await call();
  assert.equal(response.body.folders.filter(folder => !folder.parentId)[0].id, offenseId);

  response = await call({
    method: "POST",
    body: { action: "update-folder", folderId: defenseId, name: "Defense Playbooks", parentId: "", units: ["DL", "LB", "DB"] }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.folder.name, "Defense Playbooks");

  response = await call({
    method: "POST",
    body: { action: "set-secondary-unit", playerId: "player-1", unit: "LB" }
  });
  assert.equal(response.statusCode, 200);

  response = await call({ role: "player", profileId: "profile-player-1", userId: "player-user-1" });
  assert.deepEqual(response.body.units, ["QB", "LB"]);
  assert.equal(response.body.folders.some(folder => folder.id === linebackerId), true);

  response = await call({
    method: "POST",
    body: { action: "prepare-upload", folderId: linebackerId, name: "Reads.pdf", size: 12, units: ["LB"] }
  });
  assert.equal(response.statusCode, 200);
  const upload = response.body;
  adminClient.storage.putFile(upload.path, "%PDF-test-content");

  response = await call({
    method: "POST",
    body: {
      action: "finalize-upload",
      folderId: linebackerId,
      fileId: upload.fileId,
      path: upload.path,
      name: upload.name,
      units: upload.units
    }
  });
  assert.equal(response.statusCode, 200);
  const fileId = response.body.file.id;

  response = await call({ role: "player", profileId: "profile-player-1", userId: "player-user-1" });
  assert.equal(response.body.files.some(file => file.id === fileId), true);

  response = await call({
    query: { action: "download", fileId },
    role: "player",
    profileId: "profile-player-2",
    userId: "player-user-2"
  });
  assert.equal(response.statusCode, 403);

  response = await call({
    query: { action: "download", fileId },
    role: "player",
    profileId: "profile-player-1",
    userId: "player-user-1"
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.body.signedUrl, /expires=90/);

  response = await call({
    method: "POST",
    body: { action: "update-file", fileId, name: "Updated Reads", units: ["LB"] }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.file.name, "Updated Reads.pdf");

  response = await call({
    method: "POST",
    body: { action: "delete-folder", folderId: defenseId }
  });
  assert.equal(response.statusCode, 400, "a folder with children must not be deleted");

  response = await call({ method: "POST", body: { action: "delete-file", fileId } });
  assert.equal(response.statusCode, 200);
  assert.equal(adminClient.storage.objects.has(upload.path), false);

  response = await call({ method: "POST", body: { action: "delete-folder", folderId: linebackerId } });
  assert.equal(response.statusCode, 200);
  response = await call({ method: "POST", body: { action: "delete-folder", folderId: defenseId } });
  assert.equal(response.statusCode, 200);
  response = await call({ method: "POST", body: { action: "delete-folder", folderId: offenseId } });
  assert.equal(response.statusCode, 200);

  response = await call();
  assert.deepEqual(response.body.folders, []);
  assert.deepEqual(response.body.files, []);

  const metadataReads = adminClient.storage.downloadCalls.filter(call => call.path.startsWith("_meta/"));
  assert.ok(metadataReads.length > 0);
  metadataReads.forEach(call => {
    assert.equal(call.parameters?.cache, "no-store");
    assert.ok(call.options?.cacheNonce);
  });
});

test("invalid and oversized uploads are rejected", async () => {
  const { call } = createApiHarness();
  let response = await call({
    method: "POST",
    body: { action: "create-folder", name: "QB", units: ["QB"] }
  });
  const folderId = response.body.folder.id;

  response = await call({
    method: "POST",
    body: { action: "prepare-upload", folderId, name: "Video.mp4", size: 100, units: ["QB"] }
  });
  assert.equal(response.statusCode, 400);

  response = await call({
    method: "POST",
    body: { action: "prepare-upload", folderId, name: "Huge.pdf", size: MAX_DOCUMENT_FILE_SIZE + 1, units: ["QB"] }
  });
  assert.equal(response.statusCode, 400);

  response = await call({
    method: "POST",
    body: { action: "prepare-upload", folderId, name: "Wrong unit.pdf", size: 100, units: ["DB"] }
  });
  assert.equal(response.statusCode, 400);
});
