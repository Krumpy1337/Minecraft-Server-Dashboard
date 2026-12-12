import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createProvisioningRouter } from "./provisioning";
import { customJarPath } from "./custom-jar";

test("custom uploads enforce ownership, budget and resumable chunk positions", async t => {
  const directory = mkdtempSync(path.join(tmpdir(), "blockhost-upload-api-"));
  const previous = { enabled: process.env.HOSTING_ENABLED, directory: process.env.HOSTING_CUSTOM_JAR_DIR };
  process.env.HOSTING_ENABLED = "true";
  process.env.HOSTING_CUSTOM_JAR_DIR = directory;
  t.after(() => {
    if (previous.enabled === undefined) delete process.env.HOSTING_ENABLED; else process.env.HOSTING_ENABLED = previous.enabled;
    if (previous.directory === undefined) delete process.env.HOSTING_CUSTOM_JAR_DIR; else process.env.HOSTING_CUSTOM_JAR_DIR = previous.directory;
    rmSync(directory, { recursive: true });
  });
  const pool = new Pool();
  let upload: { id: string; owner: string; request: string; size: number; uploaded_bytes: number; sha256: string | null; job_id: string | null } | undefined;
  let used = 0;
  t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
    if (sql.includes("JOIN service_plans")) return { rows: [{}] };
    if (sql.includes("FROM provisioning_jobs")) return { rows: [] };
    if (sql.includes("SUM(size)")) return { rows: [{ bytes: String(used) }] };
    if (sql.includes("INSERT INTO custom_jar_uploads")) {
      upload = { id: String(values?.[0]), owner: String(values?.[1]), request: String(values?.[2]), size: Number(values?.[3]),
        uploaded_bytes: 0, sha256: null, job_id: null };
      return { rows: [] };
    }
    if (sql.includes("FROM custom_jar_uploads")) {
      const matches = upload && (sql.includes("owner_discord_id=$1") ?
        upload.owner === values?.[0] && upload.request === values?.[1] :
        upload.id === values?.[0] && upload.owner === values?.[1]);
      return { rows: matches ? [upload] : [] };
    }
    if (sql.includes("UPDATE custom_jar_uploads SET uploaded_bytes")) {
      if (!upload) throw new Error("Missing upload fixture.");
      upload.uploaded_bytes = Number(values?.[1]); upload.sha256 = values?.[2] ? String(values[2]) : null;
    }
    return { rows: [] };
  });
  t.mock.method(pool, "connect", async () => ({ query: pool.query.bind(pool), release() {} }));
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, res, next) => {
    const id = req.get("X-Test-User");
    if (!id) { res.sendStatus(401); return; }
    req.user = { id, username: id, avatar: null }; next();
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve()); listener.closeIdleConnections();
  }));
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/custom-uploads`;
  const requestId = "12345678-1234-4123-8123-123456789abc";
  const reserve = (user: string, size: number, extra: Record<string, string> = {}) => fetch(base, { method: "POST",
    headers: { "X-Test-User": user, "X-Blockhost-Request": "custom-jar", "Content-Type": "application/json", ...extra },
    body: JSON.stringify({ requestId, size }) });
  assert.equal((await reserve("owner", 6, { Origin: "https://foreign.invalid" })).status, 403);
  assert.equal((await reserve("owner", 512_000_001)).status, 400);
  used = 3_999_999_995;
  assert.equal((await reserve("owner", 6)).status, 503);
  used = 0;
  const initial = await (await reserve("owner", 6)).json() as { id: string; offset: number; ready: boolean };
  assert.equal(initial.offset, 0); assert.equal(initial.ready, false);
  const chunk = (user: string, offset: number, body: string) => fetch(`${base}/${initial.id}?offset=${offset}`, { method: "PUT",
    headers: { "X-Test-User": user, "X-Blockhost-Request": "custom-jar", "Content-Type": "application/octet-stream" }, body });
  assert.equal((await chunk("other", 0, "abc")).status, 404);
  assert.deepEqual(await (await chunk("owner", 0, "abc")).json(), { id: initial.id, offset: 3, ready: false });
  assert.equal((await chunk("owner", 0, "abc")).status, 409);
  const resumed = await (await reserve("owner", 6)).json() as { offset: number };
  assert.equal(resumed.offset, 3);
  assert.deepEqual(await (await chunk("owner", 3, "def")).json(), { id: initial.id, offset: 6, ready: true });
  assert.equal(readFileSync(customJarPath(directory, initial.id), "utf8"), "abcdef");
});

test("custom creation requires a complete upload owned by the same account and request", async t => {
  const previous = { enabled: process.env.HOSTING_ENABLED, directory: process.env.HOSTING_CUSTOM_JAR_DIR };
  process.env.HOSTING_ENABLED = "true"; process.env.HOSTING_CUSTOM_JAR_DIR = "/tmp";
  t.after(() => {
    if (previous.enabled === undefined) delete process.env.HOSTING_ENABLED; else process.env.HOSTING_ENABLED = previous.enabled;
    if (previous.directory === undefined) delete process.env.HOSTING_CUSTOM_JAR_DIR; else process.env.HOSTING_CUSTOM_JAR_DIR = previous.directory;
  });
  const requestId = "12345678-1234-4123-8123-123456789abc", uploadId = "22345678-1234-4123-8123-123456789abc";
  const upload = { id: uploadId, owner: "owner", request: requestId, size: 6, uploaded_bytes: 3, sha256: null as string | null, job_id: null as string | null };
  let saved: Record<string, unknown> | undefined;
  const pool = new Pool();
  t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
    if (sql.includes("SELECT * FROM provisioning_jobs WHERE owner_discord_id")) {
      return { rows: saved && saved.owner_discord_id === values?.[0] && saved.request_id === values?.[1] ? [saved] : [] };
    }
    if (sql.includes("FROM provisioning_worker")) return { rows: [{}] };
    if (sql.includes("JOIN service_plans")) return { rows: [{ max_servers: 2, max_vcpus_per_server: 4, max_ram_mb_per_server: 4096, max_disk_gb_per_server: 32 }] };
    if (sql.includes("COUNT")) return { rows: [{ count: 0 }] };
    if (sql.includes("FROM custom_jar_uploads")) return { rows:
      upload.id === values?.[0] && upload.owner === values?.[1] && upload.request === values?.[2] ? [upload] : [] };
    if (sql.includes("INSERT INTO provisioning_jobs")) {
      saved = { id: values?.[0], owner_discord_id: values?.[1], request_id: values?.[2], name: values?.[3],
        hostname: values?.[4], vcpus: values?.[5], ram_mb: values?.[6], disk_gb: values?.[7], software: values?.[8],
        custom_upload_id: values?.[9], status: "queued", stage: "Waiting", cleanup_complete: false, created_at: new Date(), updated_at: new Date() };
      return { rows: [saved] };
    }
    if (sql.includes("UPDATE custom_jar_uploads SET job_id")) upload.job_id = String(values?.[1]);
    return { rows: [] };
  });
  t.mock.method(pool, "connect", async () => ({ query: pool.query.bind(pool), release() {} }));
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, res, next) => {
    const id = req.get("X-Test-User");
    if (!id) { res.sendStatus(401); return; }
    req.user = { id, username: id, avatar: null }; next();
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve()); listener.closeIdleConnections();
  }));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/jobs`;
  const submit = (user: string, request = requestId, file = uploadId) => fetch(url, { method: "POST",
    headers: { "X-Test-User": user, "X-Blockhost-Request": "provision", "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: request, customUploadId: file, name: "Test", slug: "my-custom",
      vcpus: 4, ramMb: 4096, diskGb: 32, software: "Custom", version: "26.3", eulaAccepted: true }) });
  assert.equal((await submit("other")).status, 409);
  assert.equal((await submit("owner", "32345678-1234-4123-8123-123456789abc")).status, 409);
  assert.equal((await submit("owner")).status, 409);
  assert.equal(saved, undefined);
  upload.uploaded_bytes = 6; upload.sha256 = "a".repeat(64);
  const queued = await submit("owner");
  assert.equal(queued.status, 202);
  const job = await queued.json() as { id: string };
  assert.equal(upload.job_id, job.id);
  assert.equal((await submit("owner")).status, 200);
  assert.equal((await submit("owner", requestId, "42345678-1234-4123-8123-123456789abc")).status, 409);
});
