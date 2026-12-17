import assert from "node:assert/strict";
import { createDocumentsHandler } from "../api/documents.js";
import { DOCUMENT_BUCKET } from "../lib/documentStore.js";

class FakeStorage {
  constructor() {
    this.bucket = null;
    this.objects = new Map();
    this.downloadCalls = [];
    this.fail = {};
    this.uploads = [];
  }

  async getBucket(name) {
    if (!this.bucket || this.bucket.name !== name) {
      return { data: null, error: { message: "Bucket not found", statusCode: "404" } };
    }
    return { data: this.bucket, error: null };
  }

  async createBucket(name, options) {
    this.bucket = { name, ...options };
    return { data: this.bucket, error: null };
  }

  async updateBucket(name, options) {
    this.bucket = { name, ...(this.bucket || {}), ...options };
    return { data: this.bucket, error: null };
  }

  putFile(path, body, contentType = "application/pdf") {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    this.objects.set(path, {
      body: buffer,
      metadata: { size: buffer.length, mimetype: contentType }
    });
  }

  from(bucketName) {
    assert.equal(bucketName, DOCUMENT_BUCKET);
    return {
      download: async (path, options, parameters) => {
        this.downloadCalls.push({ path, options, parameters });
        const object = this.objects.get(path);
        if (!object) {
          return { data: null, error: { message: "Object not found", statusCode: "404" } };
        }
        return { data: new Blob([object.body]), error: null };
      },
      upload: async (path, body, options = {}) => {
        if (this.fail.upload) return { error: this.fail.upload };
        if (this.objects.has(path) && !options.upsert) {
          return { error: { status: 400, statusCode: "409", message: "The resource already exists" } };
        }
        this.uploads.push({ path, options });
        this.putFile(path, body, options.contentType || "application/octet-stream");
        return { data: { path }, error: null };
      },
      remove: async paths => {
        if (this.fail.remove && paths.some(path => path.startsWith("files/"))) return { error: this.fail.remove };
        paths.forEach(path => this.objects.delete(path));
        return { data: paths, error: null };
      },
      list: async (prefix, options = {}) => {
        if (this.fail.list) return { error: this.fail.list };
        const normalizedPrefix = `${String(prefix || "").replace(/\/$/, "")}/`;
        const data = [...this.objects.entries()]
          .filter(([path]) => path.startsWith(normalizedPrefix))
          .map(([path, object]) => ({
            name: path.slice(normalizedPrefix.length),
            metadata: object.metadata
          }))
          .filter(item => !item.name.includes("/"))
          .filter(item => !options.search || item.name.includes(options.search));
        const order = options.sortBy?.order === "desc" ? -1 : 1;
        data.sort((a, b) => order * a.name.localeCompare(b.name));
        return { data: data.slice(0, options.limit ?? 100), error: null };
      },
      createSignedUploadUrl: async path => ({
        data: { path, token: `token-for-${path}`, signedUrl: `https://upload.invalid/${path}` },
        error: null
      }),
      createSignedUrl: async (path, expiresIn) => ({
        data: { signedUrl: `https://download.invalid/${path}?expires=${expiresIn}` },
        error: null
      })
    };
  }
}

export function createFakeAdmin() {
  const storage = new FakeStorage();
  const players = [
    { id: "player-1", profile_id: "profile-player-1", unit: "QB", active: true },
    { id: "player-2", profile_id: "profile-player-2", unit: "RB", active: true }
  ];

  return {
    storage,
    from(table) {
      assert.equal(table, "players");
      const filters = [];
      return {
        select() { return this; },
        eq(column, value) { filters.push([column, value]); return this; },
        async single() {
          const data = players.find(player => filters.every(([column, value]) => player[column] === value));
          return data ? { data, error: null } : { data: null, error: { message: "Not found" } };
        }
      };
    }
  };
}

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    setHeader(name, value) { this[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

export function createApiHarness(options = {}) {
  const adminClient = createFakeAdmin();
  const authorize = async req => ({
    user: { id: req.testUserId || "coach-user" },
    profile: {
      id: req.testProfileId || "coach-profile",
      role: req.testRole || "adminCoach"
    }
  });
  const handler = createDocumentsHandler({
    adminClient,
    authorize,
    verifyPdf: async () => {},
    ...options
  });

  async function call({ method = "GET", body = {}, query = {}, headers = {}, role, profileId, userId } = {}) {
    const req = {
      method,
      headers,
      body,
      query,
      testRole: role,
      testProfileId: profileId,
      testUserId: userId
    };
    const res = createResponse();
    await handler(req, res);
    return res;
  }

  return { adminClient, call };
}
