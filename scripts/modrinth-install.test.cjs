const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync } = require("node:crypto");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { Client, Server } = require("ssh2");
const { createHostingManagement } = require("../dist/server/hosting-management");
const { createHostedServersRouter } = require("../dist/server/hosted-servers");
const { recoverModrinthRestarts } = require("../dist/server/modrinth-recovery");

test("Modrinth install transfers a verified JAR through SFTP and restarts only after stopping", async t => {
  const projectId = "P1OZGk5p", versionId = "UlNmwSGT", jar = Buffer.from("fixture-jar-content");
  const files = new Map(), handles = new Map(), calls = [];
  const oldJar = Buffer.from("old-fixture-version"), oldHash = createHash("sha512").update(oldJar).digest("hex");
  let state = "active", badHash = false, renameFails = false, failStart = false, allowOverwrite = false, corruptDownload = false, nextHandle = 1;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ssh = new Server({ hostKeys: [privateKey.export({ type: "pkcs1", format: "pem" })] }, client => {
    client.on("authentication", ctx => ctx.accept());
    client.on("ready", () => client.on("session", accept => {
      accept().on("sftp", acceptSftp => {
        const sftp = acceptSftp();
        sftp.on("LSTAT", (id, name) => {
          if (name === "/plugins") return sftp.attrs(id, { mode: 0o040770, uid: 1, gid: 1, size: 0, atime: 0, mtime: 0 });
          const value = files.get(name);
          if (!value) return sftp.status(id, 2);
          return sftp.attrs(id, { mode: 0o100660, uid: 1, gid: 1, size: value.length, atime: 0, mtime: 0 });
        });
        sftp.on("OPEN", (id, name, flags) => {
          if (flags & 1) {
            if (!files.has(name)) return sftp.status(id, 2);
            const handle = Buffer.alloc(4); handle.writeUInt32BE(nextHandle++);
            handles.set(handle.toString("hex"), name);
            return sftp.handle(id, handle);
          }
          if (files.has(name)) return sftp.status(id, 4);
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(nextHandle++);
          handles.set(handle.toString("hex"), name);
          files.set(name, Buffer.alloc(0));
          sftp.handle(id, handle);
        });
        sftp.on("READ", (id, handle, offset, length) => {
          const value = files.get(handles.get(handle.toString("hex")));
          if (!value) return sftp.status(id, 2);
          if (offset >= value.length) return sftp.status(id, 1);
          sftp.data(id, value.subarray(offset, offset + length));
        });
        sftp.on("OPENDIR", (id, name) => {
          if (name !== "/plugins") return sftp.status(id, 2);
          const handle = Buffer.alloc(4); handle.writeUInt32BE(nextHandle++);
          handles.set(handle.toString("hex"), "directory");
          sftp.handle(id, handle);
        });
        sftp.on("READDIR", (id, handle) => {
          const key = handle.toString("hex");
          if (handles.get(key) !== "directory") return sftp.status(id, 1);
          handles.set(key, "directory-read");
          const names = [...files].filter(([name]) => name.startsWith("/plugins/")).map(([name, value]) => ({
            filename: name.slice("/plugins/".length), longname: name,
            attrs: { mode: 0o100660, uid: 1, gid: 1, size: value.length, atime: 0, mtime: 0 },
          }));
          if (!names.length) return sftp.status(id, 1);
          sftp.name(id, names);
        });
        sftp.on("WRITE", (id, handle, offset, data) => {
          const name = handles.get(handle.toString("hex")), previous = files.get(name);
          if (!name || !previous || offset !== previous.length) return sftp.status(id, 4);
          files.set(name, Buffer.concat([previous, data]));
          sftp.status(id, 0);
        });
        sftp.on("CLOSE", (id, handle) => { handles.delete(handle.toString("hex")); sftp.status(id, 0); });
        sftp.on("RENAME", (id, source, destination) => {
          const data = files.get(source);
          if (!data || (files.has(destination) && !allowOverwrite) || renameFails) return sftp.status(id, 4);
          files.set(destination, data); files.delete(source); sftp.status(id, 0);
        });
        sftp.on("REMOVE", (id, name) => { files.delete(name); sftp.status(id, 0); });
      });
    }));
  });
  ssh.listen(0, "127.0.0.1");
  await once(ssh, "listening");
  t.after(() => new Promise(resolve => ssh.close(resolve)));
  const hosted = { id: "fixture", owner_discord_id: "owner", name: "Fixture", software: "Paper", version: "1.21.4",
    address: "fixture.example", ssh_host: "10.0.0.2", ssh_host_fingerprint: "pin", encrypted_ssh_key: "key" };
  let restartPending = false;
  const database = {
    async query(sql) {
      if (sql.includes("JOIN modrinth_restart_pending")) {
        assert.match(sql, /INTERVAL '3 minutes'/);
        return { rows: restartPending ? [hosted] : [] };
      }
      if (sql.startsWith("SELECT 1 FROM server_deletions")) return { rows: [] };
      if (sql.startsWith("SELECT 1 FROM modrinth_restart_pending")) return { rows: restartPending ? [{}] : [] };
      if (sql.startsWith("INSERT INTO modrinth_restart_pending")) { restartPending = true; return { rows: [] }; }
      if (sql.startsWith("DELETE FROM modrinth_restart_pending")) { restartPending = false; return { rows: [] }; }
      return { rows: [hosted] };
    },
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
          if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
          return database.query(sql);
        },
        release() {},
      };
    },
  };
  const execute = async (_server, _key, action) => {
    calls.push(action);
    if (action === "stop") state = "inactive";
    if (action === "start") {
      if (failStart) throw new Error("start failed");
      state = "active";
    }
    return action === "status" ? state : "";
  };
  const management = createHostingManagement(database, () => "key", {
    async open() {
      const client = new Client();
      await new Promise((resolve, reject) => {
        client.once("ready", resolve).once("error", reject);
        client.connect({ host: "127.0.0.1", port: ssh.address().port, username: "test", password: "test" });
      });
      const sftp = await new Promise((resolve, reject) => client.sftp((error, result) => error ? reject(error) : resolve(result)));
      return { client, sftp };
    },
    execute,
  });
  const app = express();
  app.use(express.json(), createHostedServersRouter({
    database, management: management.router,
    requireAuthenticated(req, res, next) {
      const id = req.get("X-Test-User");
      if (!id) return res.sendStatus(401);
      req.user = { id, username: id, avatar: null }; next();
    },
    adminIds: new Set(), allowedHosts: new Set([hosted.ssh_host]), credentialsConfigured: true, decryptPrivateKey: () => "key",
  }));
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeIdleConnections(); }));
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1") return originalFetch(input, options);
    if (url.hostname === "cdn.modrinth.com") return new Response(corruptDownload ? Buffer.alloc(jar.length) : jar);
    if (url.pathname === "/v2/search") return Response.json({
      hits: [], offset: Number(url.searchParams.get("offset")), limit: 20, total_hits: 50,
    });
    if (url.pathname.startsWith("/v2/version_file/")) {
      if (!url.pathname.includes(oldHash)) return new Response(null, { status: 404 });
      if (url.pathname.endsWith("/update")) return Response.json({
        id: versionId, project_id: projectId, date_published: "2025-01-01T00:00:00Z",
      });
      return Response.json({ id: "OldVer01", project_id: projectId, version_number: "old",
        date_published: "2024-01-01T00:00:00Z", files: [{ hashes: { sha512: oldHash } }] });
    }
    if (url.pathname.endsWith("/version")) return Response.json([{
      id: versionId, project_id: projectId, status: "listed", version_type: "release", version_number: "1.0",
      environment: "server_only", loaders: ["paper"], game_versions: ["1.21.4"], dependencies: [],
      files: [{ filename: "fixture.jar", primary: true, size: jar.length,
        hashes: { sha512: badHash ? "a".repeat(128) : createHash("sha512").update(jar).digest("hex") },
        url: `https://cdn.modrinth.com/data/${projectId}/versions/${versionId}/fixture.jar` }],
    }]);
    return Response.json({ id: projectId, project_type: "mod", server_side: "required" });
  });
  const search = page => fetch(`http://127.0.0.1:${http.address().port}/fixture/modrinth?query=test${page}`, {
    headers: { "X-Test-User": "owner" },
  });
  const searchResponse = await search("&page=2");
  assert.equal(searchResponse.status, 200);
  assert.deepEqual(await searchResponse.json(), { projects: [], page: 2, pageSize: 20, total: 50 });
  for (const page of ["0", "-1", "1.2", "1e2", "01", "999999999999999999", "1&page=2"]) {
    assert.equal((await search(`&page=${page}`)).status, 400, page);
  }
  const install = (user = "owner") => fetch(`http://127.0.0.1:${http.address().port}/fixture/modrinth/install`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Blockhost-Request": "console", "X-Test-User": user },
    body: JSON.stringify({ projectId }),
  });
  assert.equal((await install("")).status, 401);
  assert.equal((await install("other")).status, 404);
  const response = await install();
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { installed: true, filename: "fixture.jar", version: "1.0", restarted: true });
  assert.deepEqual(files.get("/plugins/fixture.jar"), jar);
  assert.deepEqual(calls, ["status", "stop", "status", "start"]);
  calls.length = 0;
  assert.equal((await install()).status, 409);
  assert.deepEqual(calls, []);
  files.delete("/plugins/fixture.jar"); badHash = true;
  assert.equal((await install()).status, 500);
  assert.equal(files.size, 0);
  assert.deepEqual(calls, []);
  badHash = false; renameFails = true;
  assert.equal((await install()).status, 500);
  assert.equal(files.size, 0);
  assert.equal(state, "active");
  assert.equal(restartPending, false);
  assert.deepEqual(calls, ["status", "stop", "status", "start"]);
  calls.length = 0; renameFails = false; state = "inactive";
  const stoppedResponse = await install();
  assert.equal(stoppedResponse.status, 200);
  assert.equal((await stoppedResponse.json()).restarted, false);
  assert.equal(state, "inactive");
  assert.equal(restartPending, false);
  assert.deepEqual(files.get("/plugins/fixture.jar"), jar);
  assert.deepEqual(calls, ["status", "status"]);
  calls.length = 0; files.delete("/plugins/fixture.jar"); state = "active"; failStart = true;
  assert.equal((await install()).status, 502);
  assert.equal(state, "inactive");
  assert.equal(restartPending, true);
  assert.deepEqual(files.get("/plugins/fixture.jar"), jar);
  assert.equal((await install()).status, 409);
  const power = await fetch(`http://127.0.0.1:${http.address().port}/fixture/power`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Blockhost-Request": "console", "X-Test-User": "owner" },
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(power.status, 409);
  failStart = false; calls.length = 0;
  await recoverModrinthRestarts(database, () => "key", new Set(), execute);
  assert.equal(state, "inactive");
  assert.equal(restartPending, true);
  assert.deepEqual(calls, []);
  await recoverModrinthRestarts(database, () => "key", new Set([hosted.ssh_host]), execute);
  assert.equal(state, "active");
  assert.equal(restartPending, false);
  assert.deepEqual(calls, ["status", "start"]);

  files.clear(); calls.length = 0;
  files.set("/plugins/old.jar", oldJar);
  files.set("/plugins/manual.jar", Buffer.from("manual"));
  const endpoint = suffix => `http://127.0.0.1:${http.address().port}/fixture/modrinth/${suffix}`;
  const getInstalled = () => fetch(endpoint("installed"), { headers: { "X-Test-User": "owner" } });
  const post = (suffix, body, user = "owner") => fetch(endpoint(suffix), {
    method: "POST", headers: { "Content-Type": "application/json", "X-Blockhost-Request": "console", "X-Test-User": user },
    body: JSON.stringify(body),
  });
  const listing = await getInstalled();
  assert.equal(listing.status, 200);
  const entries = (await listing.json()).jars;
  assert.deepEqual(entries.map(item => item.filename), ["manual.jar", "old.jar"]);
  const old = entries.find(item => item.filename === "old.jar");
  const manual = entries.find(item => item.filename === "manual.jar");
  assert.equal((await post("check", old, "other")).status, 404);
  assert.equal((await post("check", { ...old, filename: "../old.jar" })).status, 400);
  const check = await post("check", old);
  assert.equal(check.status, 200);
  const updateHash = createHash("sha512").update(jar).digest("hex");
  assert.deepEqual(await check.json(), { matched: true, hash: oldHash, installedVersion: "old", updateVersion: "1.0", updateHash });
  const unknown = await post("check", manual);
  assert.equal((await unknown.json()).matched, false);
  assert.equal((await post("manage", { ...old, operation: "update", hash: "a".repeat(128), updateHash })).status, 409);
  assert.equal((await post("manage", { ...old, operation: "update", hash: oldHash, updateHash: "a".repeat(128) })).status, 409);
  assert.deepEqual(calls, []);
  allowOverwrite = true;
  assert.equal((await post("manage", { ...old, operation: "update", hash: oldHash, updateHash })).status, 200);
  assert.deepEqual(files.get("/plugins/old.jar"), jar);
  assert.deepEqual(calls, ["status", "stop", "status", "start"]);
  assert.equal(files.size, 2);
  calls.length = 0;
  assert.equal((await post("manage", { ...manual, size: manual.size + 1, operation: "remove" })).status, 409);
  assert.ok(files.has("/plugins/manual.jar"));
  assert.equal((await post("manage", { ...manual, operation: "remove" })).status, 200);
  assert.ok(!files.has("/plugins/manual.jar"));
  assert.deepEqual(calls, ["status", "stop", "status", "start"]);
  files.set("/plugins/old.jar", oldJar);
  calls.length = 0; corruptDownload = true;
  assert.equal((await post("manage", { ...old, operation: "update", hash: oldHash, updateHash })).status, 500);
  assert.deepEqual(files.get("/plugins/old.jar"), oldJar);
  assert.deepEqual(calls, []);
  assert.equal(files.size, 1);
  corruptDownload = false; renameFails = true;
  assert.equal((await post("manage", { ...old, operation: "update", hash: oldHash, updateHash })).status, 500);
  assert.deepEqual(files.get("/plugins/old.jar"), oldJar);
  assert.equal(state, "active");
  assert.equal(restartPending, false);
  assert.equal(files.size, 1);
  renameFails = false; calls.length = 0; state = "inactive";
  assert.equal((await post("manage", { ...old, operation: "remove" })).status, 200);
  assert.deepEqual(calls, ["status", "status"]);
  assert.equal(state, "inactive");
  assert.equal(files.size, 0);
});
