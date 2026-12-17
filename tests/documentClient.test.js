import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { createApiHarness } from "./documentHarness.js";
import { DOCUMENT_BUCKET } from "../lib/documentStore.js";

// Exercise the locked Supabase JS version and requireRole, replacing only HTTP.
function mockService() {
  const objects = new Map();
  const calls = [];
  const failures = [];
  const config = { missingBucket: true, conflict: false };
  const bucketPath = "/storage/v1/bucket/" + DOCUMENT_BUCKET;
  const objectPath = "/storage/v1/object/" + DOCUMENT_BUCKET;
  const rest = async (url, opts) => {
    const { pathname, searchParams } = new URL(url);
    const headers = new Headers(opts.headers);
    const token = headers.get("Authorization").slice(7);
    const body = opts.body;
    const method = opts.method;
    calls.push(pathname);
    if (pathname === "/auth/v1/user") {
      return token === "expired" ? Response.json({ message: "Invalid token" }, { status: 401 })
        : Response.json({ id: token });
    }
    if (pathname === "/rest/v1/profiles") {
      assert.equal(token, "server-test");
      const id = searchParams.get("id").slice(3);
      return Response.json({ id, role: id === "inactive" ? "headAdmin" : id, active: id !== "inactive" });
    }
    if (pathname === bucketPath && method === "GET") {
      if (config.missingBucket) return Response.json({ code: "NoSuchBucket", statusCode: "404", message: "Missing bucket" }, { status: 400 });
      return Response.json({ id: DOCUMENT_BUCKET, name: DOCUMENT_BUCKET, public: false });
    }
    if (pathname === "/storage/v1/bucket" && method === "POST") {
      const bucket = JSON.parse(body);
      assert.equal(bucket.public, false);
      assert.deepEqual(bucket.allowed_mime_types, ["application/pdf", "application/json"]);
      config.missingBucket = false;
      return Response.json({ name: DOCUMENT_BUCKET });
    }
    if (pathname === "/storage/v1/object/list/" + DOCUMENT_BUCKET) {
      const { prefix, sortBy } = JSON.parse(body);
      assert.equal(sortBy.order, "desc");
      assert.equal(prefix, "_meta/revisions");
      return Response.json([...objects.keys()].filter(k => k.startsWith(prefix + "/"))
        .sort().reverse().map(k => ({ name: k.split("/").pop() })));
    }
    if (pathname === objectPath && method === "DELETE") {
      for (const key of JSON.parse(body).prefixes) objects.delete(key);
      return Response.json([]);
    }
    if (pathname.startsWith(objectPath + "/")) {
      const key = pathname.slice(objectPath.length + 1);
      if (method === "GET") {
        assert.ok(searchParams.get("cacheNonce"));
        assert.equal(opts.cache, "no-store");
        if (config.storageDenied) return Response.json({ code: "AccessDenied", message: "Access denied" }, { status: 403 });
        if (!objects.has(key)) return Response.json({ code: "NoSuchKey", message: "Object not found" }, { status: 400 });
        return new Response(objects.get(key), { headers: { "Content-Type": "application/json" } });
      }
      if (method === "POST") {
        assert.equal(headers.get("x-upsert"), "false");
        assert.equal(headers.get("content-type"), "application/json");
        if (config.conflict || objects.has(key)) {
          return Response.json({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }, { status: 400 });
        }
        objects.set(key, Buffer.from(body));
        return Response.json({ Key: key, Id: "local" });
      }
    }
    throw new Error("Unconfigured " + method + " " + pathname);
  };
  const adminClient = createClient("https://salix-simulated.invalid", "server-test", {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async (...args) => {
        try { return await rest(...args); }
        catch (e) { failures.push(e.message); return Response.json({ message: "Test failed" }, { status: 400 }); }
      }
    }
  });
  const { call } = createApiHarness({ adminClient, authorize: undefined });
  const request = async (token, body) => {
    const res = await call({
      method: body ? "POST" : "GET",
      headers: token ? { authorization: "Bearer " + token } : {},
      body
    });
    assert.deepEqual(failures, []);
    assert.equal(res["cache-control"], "private, no-store");
    return res;
  };
  return { request, calls, config, objects };
}

test("expired, missing, inactive and non-staff sessions cannot write or touch storage", async () => {
  const { request, calls } = mockService();
  for (const [token, expected] of [["", 401], ["expired", 401], ["inactive", 403], ["player", 403], ["other", 403]]) {
    assert.equal((await request(token, { action: "create-folder", name: "Team", units: [] })).statusCode, expected);
  }
  assert.ok(calls.every(path => !path.startsWith("/storage/")));
});

test("Supabase JS parses initial missing objects, reloads empty folders, detects 409 and permits deletion", async () => {
  const { request, config, objects } = mockService();
  const result = await request("adminCoach", { action: "create-folder", name: "Schulung", units: [] });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.library.revision, 1);
  const loaded = await request("headAdmin");
  assert.deepEqual(loaded.body.folders, [result.body.folder]);
  const remove = { action: "delete-folder", folderId: result.body.folder.id, revision: 1 };
  config.conflict = true;
  assert.equal((await request("headAdmin", remove)).statusCode, 409);
  config.conflict = false;
  assert.equal((await request("headAdmin", remove)).statusCode, 200);
  assert.deepEqual((await request("adminCoach")).body.folders, []);
  assert.equal(objects.size, 2);
});

test("permission errors cannot cause an empty snapshot to be saved", async () => {
  const { request, config, objects } = mockService();
  config.storageDenied = true;
  assert.equal((await request("adminCoach", { action: "create-folder", name: "Intern", units: [] })).statusCode, 503);
  assert.equal(objects.size, 0);
});
