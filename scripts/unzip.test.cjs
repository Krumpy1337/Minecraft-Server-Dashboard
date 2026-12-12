const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { PassThrough, Readable } = require("node:stream");
const { deflateRawSync } = require("node:zlib");
const { spawnSync } = require("node:child_process");
const express = require("express");
const { createHostingManagement, extractZip, SftpGateway } = require("../dist/server/hosting-management");
const { customJarPath, customZipJars, validateCustomJarChunk } = require("../dist/server/custom-jar");
const { customZipInstallScript } = require("../dist/server/provisioning-provider");
const { createProvisioningRouter } = require("../dist/server/provisioning");
const { Pool } = require("pg");

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function archive(entries) {
  const files = [], central = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name), data = Buffer.from(item.content || "");
    const compressed = item.deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30), header = Buffer.alloc(46), crc = crc32(data);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    if (item.deflate) { local.writeUInt16LE(8, 8); header.writeUInt16LE(8, 10); }
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(item.size ?? data.length, 22); local.writeUInt16LE(name.length, 26);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(0x0314, 4); header.writeUInt16LE(20, 6);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(item.size ?? data.length, 24); header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((item.mode || 0) * 65536, 38); header.writeUInt32LE(offset, 42);
    files.push(local, name, compressed); central.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blockhost-unzip-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = filename => path.join(root, filename);
  const sftp = {
    lstat(filename, callback) {
      fs.lstat(target(filename), (error, stats) => {
        if (error && error.code === "ENOENT") error.code = 2;
        callback(error, stats);
      });
    },
    mkdir(filename, options, callback) { fs.mkdir(target(filename), options, callback); },
    rename(from, to, callback) { fs.rename(target(from), target(to), callback); },
    unlink(filename, callback) { fs.unlink(target(filename), callback); },
    setstat(filename, attrs, callback) { fs.truncate(target(filename), attrs.size, callback); },
    createReadStream(filename) { return fs.createReadStream(target(filename)); },
    createWriteStream(filename, options) { return fs.createWriteStream(target(filename), options); },
  };
  return { root, sftp };
}

test("custom ZIP inspection lists JARs and rejects unsafe archives and excessive uploads", async t => {
  const { root } = fixture(t);
  const id = "12345678-1234-4123-8123-123456789abc";
  const file = customJarPath(root, id);
  const bytes = archive([{ name: "pack/server.jar", content: "jar" }, { name: "pack/mods/mod.JAR", content: "mod" }]);
  fs.writeFileSync(file, bytes);
  assert.deepEqual(await customZipJars(root, id, bytes.length), ["pack/mods/mod.JAR", "pack/server.jar"]);
  assert.doesNotThrow(() => validateCustomJarChunk(1024 ** 3, 1024 ** 3 - 1, 1, "zip"));
  assert.throws(() => validateCustomJarChunk(1024 ** 3 + 1, 0, 1, "zip"));
  for (const entries of [[{ name: "../server.jar" }], [{ name: "server.jar", mode: 0o120777 }],
    [{ name: "data.txt" }], [{ name: "server.jar" }, { name: "server.jar" }]]) {
    const bad = archive(entries);
    fs.writeFileSync(file, bad);
    await assert.rejects(customZipJars(root, id, bad.length));
  }
});

test("custom ZIP installer preserves protected settings, selects the requested JAR and rejects links", t => {
  const { root } = fixture(t);
  const archivePath = path.join(root, "upload.zip");
  const environment = path.join(root, "test-server.env");
  fs.writeFileSync(environment, 'SERVER_JAR=server.jar\nJAVA_OPTS="-Xms1G"\n');
  fs.writeFileSync(path.join(root, "server.properties"), "online-mode=true\n");
  fs.writeFileSync(path.join(root, "eula.txt"), "eula=true\n");
  fs.writeFileSync(archivePath, archive([
    { name: "pack/server.jar", content: "chosen" }, { name: "pack/mods/other.jar", content: "mod", deflate: true },
    { name: "pack/server.properties", content: "online-mode=false" }, { name: "pack/eula.txt", content: "eula=false" },
  ]));
  const run = chosen => spawnSync("python3", ["-c", customZipInstallScript(), root, archivePath, chosen,
    String(process.getuid()), String(process.getgid()), environment], { encoding: "utf8" });
  let result = run("pack/server.jar");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(root, "server.jar"), "utf8"), "chosen");
  assert.equal(fs.readFileSync(path.join(root, "mods/other.jar"), "utf8"), "mod");
  assert.equal(fs.readFileSync(path.join(root, "server.properties"), "utf8"), "online-mode=true\n");
  assert.equal(fs.readFileSync(path.join(root, "eula.txt"), "utf8"), "eula=true\n");
  assert.match(fs.readFileSync(environment, "utf8"), /^SERVER_JAR="server.jar"$/m);
  assert.notEqual(run("pack/missing.jar").status, 0);
  fs.unlinkSync(path.join(root, "mods/other.jar"));
  fs.symlinkSync(path.join(root, "server.properties"), path.join(root, "mods/other.jar"));
  result = run("pack/server.jar");
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(root, "server.properties"), "utf8"), "online-mode=true\n");
});

test("custom ZIP installer keeps nested server JAR paths for relative dependencies", t => {
  const { root } = fixture(t);
  const archivePath = path.join(root, "upload.zip"), environment = path.join(root, "test-server.env");
  fs.writeFileSync(environment, "SERVER_JAR=server.jar\n");
  fs.writeFileSync(archivePath, archive([
    { name: "bin/server.jar", content: "chosen" }, { name: "bin/libs/dependency.jar", content: "dependency" },
    { name: "mods/mod.jar", content: "mod" },
  ]));
  const result = spawnSync("python3", ["-c", customZipInstallScript(), root, archivePath, "bin/server.jar",
    String(process.getuid()), String(process.getgid()), environment], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(root, "bin/server.jar"), "utf8"), "chosen");
  assert.equal(fs.readFileSync(path.join(root, "bin/libs/dependency.jar"), "utf8"), "dependency");
  assert.match(fs.readFileSync(environment, "utf8"), /^SERVER_JAR="bin\/server.jar"$/m);
});

test("custom ZIP creation binds the selected JAR and upload to the owner and request", async t => {
  const { root } = fixture(t);
  const previous = [process.env.HOSTING_ENABLED, process.env.HOSTING_CUSTOM_JAR_DIR, process.env.HOSTING_CUSTOM_ZIP_ENABLED];
  process.env.HOSTING_ENABLED = "true"; process.env.HOSTING_CUSTOM_JAR_DIR = root; process.env.HOSTING_CUSTOM_ZIP_ENABLED = "true";
  t.after(() => {
    for (const [name, value] of [["HOSTING_ENABLED", previous[0]], ["HOSTING_CUSTOM_JAR_DIR", previous[1]], ["HOSTING_CUSTOM_ZIP_ENABLED", previous[2]]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const pool = new Pool();
  let upload, saved;
  t.mock.method(pool, "query", async (sql, values) => {
    if (sql.includes("SELECT software,custom_upload_id")) return { rows: [] };
    if (sql.includes("SELECT * FROM provisioning_jobs WHERE owner_discord_id")) {
      return { rows: saved && saved.owner_discord_id === values[0] && saved.request_id === values[1] ? [saved] : [] };
    }
    if (sql.includes("FROM provisioning_worker")) return { rows: [{}] };
    if (sql.includes("JOIN service_plans")) return { rows: [{ max_servers: 2, max_vcpus_per_server: 4, max_ram_mb_per_server: 4096, max_disk_gb_per_server: 32 }] };
    if (sql.includes("COUNT")) return { rows: [{ count: 0 }] };
    if (sql.includes("SUM(size)")) return { rows: [{ bytes: "0" }] };
    if (sql.includes("INSERT INTO custom_jar_uploads")) {
      upload = { id: values[0], owner: values[1], request: values[2], size: values[3], kind: values[4], uploaded_bytes: 0, sha256: null, job_id: null };
      return { rows: [] };
    }
    if (sql.includes("FROM custom_jar_uploads")) {
      const ownerFirst = sql.includes("owner_discord_id=$1");
      const matches = upload && (ownerFirst ? upload.owner === values[0] && upload.request === values[1] :
        upload.id === values[0] && upload.owner === values[1] && (values.length < 3 || upload.request === values[2]));
      return { rows: matches ? [upload] : [] };
    }
    if (sql.includes("UPDATE custom_jar_uploads SET uploaded_bytes")) {
      upload.uploaded_bytes = values[1]; upload.sha256 = values[2]; return { rows: [] };
    }
    if (sql.includes("UPDATE custom_jar_uploads SET job_id")) { upload.job_id = values[1]; return { rows: [] }; }
    if (sql.includes("INSERT INTO provisioning_jobs")) {
      saved = { id: values[0], owner_discord_id: values[1], request_id: values[2], name: values[3], hostname: values[4],
        vcpus: values[5], ram_mb: values[6], disk_gb: values[7], software: values[8], custom_upload_id: values[9],
        custom_jar_entry: values[10], status: "queued", stage: "Waiting", cleanup_complete: false, created_at: new Date(), updated_at: new Date() };
      return { rows: [saved] };
    }
    return { rows: [] };
  });
  t.mock.method(pool, "connect", async () => ({ query: pool.query.bind(pool), release() {} }));
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, res, next) => {
    req.user = { id: req.get("X-Test-User"), username: "test", avatar: null }; next();
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeIdleConnections(); }));
  const base = `http://127.0.0.1:${listener.address().port}`;
  const requestId = "12345678-1234-4123-8123-123456789abc";
  const bytes = archive([{ name: "pack/server.jar", content: "server" }, { name: "pack/mods/mod.jar", content: "mod" }]);
  const headers = { "X-Test-User": "owner", "X-Blockhost-Request": "custom-jar", "Content-Type": "application/json" };
  const initial = await (await fetch(base + "/custom-uploads", { method: "POST", headers,
    body: JSON.stringify({ requestId, size: bytes.length, kind: "zip" }) })).json();
  assert.equal((await fetch(`${base}/custom-uploads/${initial.id}?offset=0`, { method: "PUT",
    headers: { ...headers, "Content-Type": "application/octet-stream" }, body: bytes })).status, 200);
  const list = await fetch(`${base}/custom-uploads/${initial.id}/jars`, { headers });
  assert.deepEqual((await list.json()).jars, ["pack/mods/mod.jar", "pack/server.jar"]);
  assert.equal((await fetch(`${base}/custom-uploads/${initial.id}/jars`, { headers: { ...headers, "X-Test-User": "other" } })).status, 409);
  const body = { requestId, customUploadId: initial.id, name: "Test", slug: "my-custom", vcpus: 4, ramMb: 4096,
    diskGb: 32, software: "CustomZip", version: "26.3", eulaAccepted: true };
  const submit = jar => fetch(base + "/jobs", { method: "POST", headers: { ...headers, "X-Blockhost-Request": "provision" },
    body: JSON.stringify({ ...body, customJarEntry: jar }) });
  assert.equal((await submit("missing.jar")).status, 400);
  assert.equal((await submit("pack/server.jar")).status, 202);
  assert.equal(saved.custom_jar_entry, "pack/server.jar");
  assert.equal((await submit("pack/server.jar")).status, 200);
  assert.equal((await submit("pack/mods/mod.jar")).status, 409);
});

test("ZIP extraction merges archive paths into the server root from any folder", async t => {
  const { root, sftp } = fixture(t);
  fs.mkdirSync(path.join(root, "uploads"));
  fs.mkdirSync(path.join(root, "mods"));
  fs.writeFileSync(path.join(root, "mods/existing.jar"), "keep");
  fs.writeFileSync(path.join(root, "uploads/World.ZIP"), archive([
    { name: "mods/new.jar", content: "hello", deflate: true }, { name: "mods/" }, { name: "empty/" },
  ]));
  assert.equal(await extractZip(sftp, "/uploads/World.ZIP", "skip"), "/");
  assert.equal(fs.readFileSync(path.join(root, "mods/new.jar"), "utf8"), "hello");
  assert.equal(fs.readFileSync(path.join(root, "mods/existing.jar"), "utf8"), "keep");
  assert.ok(fs.statSync(path.join(root, "empty")).isDirectory());
  assert.ok(fs.existsSync(path.join(root, "uploads/World.ZIP")));
  assert.equal(fs.existsSync(path.join(root, "uploads/World")), false);
  assert.equal(fs.existsSync(path.join(root, "World")), false);
});

test("ZIP extraction uses the configured staging filesystem and cleans up interrupted reads", async t => {
  const { root, sftp } = fixture(t);
  const staging = path.join(root, "staging");
  fs.mkdirSync(staging);
  const previous = process.env.HOSTING_CUSTOM_JAR_DIR;
  process.env.HOSTING_CUSTOM_JAR_DIR = staging;
  t.after(() => { if (previous === undefined) delete process.env.HOSTING_CUSTOM_JAR_DIR; else process.env.HOSTING_CUSTOM_JAR_DIR = previous; });
  fs.writeFileSync(path.join(root, "world.zip"), archive([{ name: "file", content: "ok" }]));
  await extractZip(sftp, "/world.zip", "skip");
  assert.deepEqual(fs.readdirSync(staging), []);
  sftp.createReadStream = () => Readable.from((async function* () {
    yield Buffer.from("data");
    throw new Error("Source read failed");
  })());
  await assert.rejects(extractZip(sftp, "/world.zip", "skip"), /Source read failed/);
  assert.deepEqual(fs.readdirSync(staging), []);
});

test("ZIP extraction rejects unsafe, conflicting and oversized entries before modifying the root", async t => {
  const { root, sftp } = fixture(t);
  for (const entries of [
    [{ name: "../escape.txt" }],
    [{ name: "/absolute.txt" }],
    [{ name: "link", mode: 0o120777 }],
    [{ name: "one" }, { name: "one/two" }],
    [{ name: "same" }, { name: "same" }],
    [{ name: "huge", content: "x", deflate: true, size: 2 * 1024 * 1024 * 1024 + 1 }],
  ]) {
    fs.writeFileSync(path.join(root, "bad.zip"), archive(entries));
    await assert.rejects(extractZip(sftp, "/bad.zip", "skip"));
    assert.deepEqual(fs.readdirSync(root), ["bad.zip"]);
  }
});

test("ZIP extraction accepts declared sizes up to 2 GiB and rejects larger archives", async t => {
  const { root, sftp } = fixture(t);
  fs.writeFileSync(path.join(root, "file"), "existing");
  fs.writeFileSync(path.join(root, "large.zip"), archive([
    { name: "file", content: "x", deflate: true, size: 2 * 1024 * 1024 * 1024 },
  ]));
  await extractZip(sftp, "/large.zip", "skip");
  fs.writeFileSync(path.join(root, "large.zip"), archive([
    { name: "file", content: "x", deflate: true, size: 2 * 1024 * 1024 * 1024 + 1 },
  ]));
  await assert.rejects(extractZip(sftp, "/large.zip", "skip"), /2 GiB extracted-size limit/);
});

test("ZIP extraction accepts archive metadata at 1 GiB and rejects larger files", async t => {
  const { root, sftp } = fixture(t);
  fs.writeFileSync(path.join(root, "large.zip"), archive([{ name: "file", content: "ok" }]));
  const lstat = sftp.lstat;
  let declaredSize = 1024 ** 3;
  sftp.lstat = (filename, callback) => lstat(filename, (error, stats) => {
    if (!error && filename === "/large.zip") stats.size = declaredSize;
    callback(error, stats);
  });
  assert.equal(await extractZip(sftp, "/large.zip", "skip"), "/");
  declaredSize++;
  await assert.rejects(extractZip(sftp, "/large.zip", "skip"), /1 GiB/);
});

test("a failed transfer reports when server root extraction is incomplete", async t => {
  const { root, sftp } = fixture(t);
  fs.writeFileSync(path.join(root, "broken.zip"), archive([{ name: "first", content: "data" }, { name: "second", content: "data" }]));
  const write = sftp.createWriteStream;
  let writes = 0;
  sftp.createWriteStream = (...args) => { if (++writes === 2) throw new Error("Write failed"); return write(...args); };
  await assert.rejects(extractZip(sftp, "/broken.zip", "skip"), /incomplete.*check/i);
  assert.equal(fs.readFileSync(path.join(root, "first"), "utf8"), "data");
  assert.equal(fs.existsSync(path.join(root, "second")), false);
});

test("ZIP extraction detects corrupted file contents", async t => {
  const { root, sftp } = fixture(t);
  const bytes = archive([{ name: "file", content: "data" }]);
  bytes[34] ^= 1;
  fs.writeFileSync(path.join(root, "corrupt.zip"), bytes);
  await assert.rejects(extractZip(sftp, "/corrupt.zip", "overwrite"), /checksum/i);
  assert.equal(fs.existsSync(path.join(root, "file")), false);
});

test("ZIP extraction skips or overwrites matching files while keeping unrelated files", async t => {
  const { root, sftp } = fixture(t);
  fs.writeFileSync(path.join(root, "world.zip"), archive([
    { name: "nested/existing.txt", content: "replacement" },
    { name: "nested/new.txt", content: "new" },
  ]));
  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "nested/existing.txt"), "original");
  fs.writeFileSync(path.join(root, "unrelated.txt"), "keep");
  await extractZip(sftp, "/world.zip", "skip");
  assert.equal(fs.readFileSync(path.join(root, "nested/existing.txt"), "utf8"), "original");
  assert.equal(fs.readFileSync(path.join(root, "nested/new.txt"), "utf8"), "new");
  await extractZip(sftp, "/world.zip", "overwrite");
  assert.equal(fs.readFileSync(path.join(root, "nested/existing.txt"), "utf8"), "replacement");
  assert.equal(fs.readFileSync(path.join(root, "unrelated.txt"), "utf8"), "keep");
});

test("overwriting rejects invalid choices and preserves existing files on corrupt ZIP entries", async t => {
  const { root, sftp } = fixture(t);
  const bytes = archive([{ name: "file", content: "data" }]);
  bytes[34] ^= 1;
  fs.writeFileSync(path.join(root, "world.zip"), bytes);
  fs.writeFileSync(path.join(root, "file"), "original");
  await assert.rejects(extractZip(sftp, "/world.zip", "invalid"), /skip or overwrite/);
  await assert.rejects(extractZip(sftp, "/world.zip", "overwrite"), /checksum/i);
  assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "original");
  assert.deepEqual(fs.readdirSync(root).sort(), ["file", "world.zip"]);
});

test("ZIP extraction refuses file and folder conflicts and symbolic links", async t => {
  const { root, sftp } = fixture(t);
  fs.writeFileSync(path.join(root, "world.zip"), archive([{ name: "nested/file", content: "new" }]));
  fs.writeFileSync(path.join(root, "nested"), "keep");
  await assert.rejects(extractZip(sftp, "/world.zip", "overwrite"), /conflicts/);
  assert.equal(fs.readFileSync(path.join(root, "nested"), "utf8"), "keep");
  fs.unlinkSync(path.join(root, "nested"));
  fs.symlinkSync(root, path.join(root, "nested"));
  await assert.rejects(extractZip(sftp, "/world.zip", "overwrite"), /Symbolic links/);
});

test("ZIP extraction never overwrites its own archive", async t => {
  const { root, sftp } = fixture(t);
  fs.mkdirSync(path.join(root, "uploads"));
  const bytes = archive([{ name: "new.txt", content: "new" }, { name: "uploads/world.zip", content: "not the archive" }]);
  const filename = path.join(root, "uploads/world.zip");
  fs.writeFileSync(filename, bytes);
  await assert.rejects(extractZip(sftp, "/uploads/world.zip", "overwrite"), /cannot overwrite itself/);
  assert.deepEqual(fs.readFileSync(filename), bytes);
  assert.equal(fs.existsSync(path.join(root, "new.txt")), false);
  await extractZip(sftp, "/uploads/world.zip", "skip");
  assert.deepEqual(fs.readFileSync(filename), bytes);
  assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "new");
});

test("ZIP extraction sends an early response and reports errors after streaming starts", async t => {
  const { root, sftp } = fixture(t);
  const names = ["HOST", "FINGERPRINT", "API_URL", "CA_FILE", "API_USER", "API_PASSWORD", "ACCESS_FINGERPRINT", "ACCESS_KEY_FILE"];
  for (const name of names) {
    const key = "SFTP_GATEWAY_" + name;
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = "test";
  }
  process.env.SFTP_GATEWAY_HOST = "127.0.0.1";
  process.env.SFTP_GATEWAY_API_URL = "https://127.0.0.1";
  process.env.SFTP_GATEWAY_CA_FILE = path.join(root, "ca");
  fs.writeFileSync(process.env.SFTP_GATEWAY_CA_FILE, "test");
  fs.writeFileSync(path.join(root, "world.zip"), archive([{ name: "file", content: "ok" }]));
  const originalRead = sftp.createReadStream;
  const pending = new PassThrough();
  sftp.createReadStream = () => pending;
  t.mock.method(SftpGateway.prototype, "open", async () => ({ client: { destroy() {}, end() {} }, sftp: { ...sftp, end() {} } }));
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { id: "owner" };
    res.locals.hostedServer = { id: "fixture", encrypted_ssh_key: "key" };
    next();
  }, createHostingManagement({}, () => "key").router);
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise((resolve, reject) => {
    listener.closeIdleConnections();
    listener.close(error => error ? reject(error) : resolve());
  }));
  const url = `http://127.0.0.1:${listener.address().port}/files`;
  const request = body => fetch(url, { method: "POST", headers: {
    "Content-Type": "application/json", "X-Blockhost-Request": "console",
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const response = await request({ operation: "unzip", path: "/world.zip", conflict: "skip" });
  assert.equal(response.status, 200);
  pending.end(fs.readFileSync(path.join(root, "world.zip")));
  assert.deepEqual(await response.json(), { updated: true });
  sftp.createReadStream = originalRead;
  const failed = await request({ operation: "unzip", path: "/world.zip", conflict: "invalid" });
  const result = await failed.json();
  assert.equal(result.status, 400);
  assert.match(result.operationError, /skip or overwrite/);
});

test("chunked ZIP uploads enforce ownership, limits, recovery, cancellation and overwrite", async t => {
  const { root, sftp } = fixture(t);
  const names = ["HOST", "FINGERPRINT", "API_URL", "CA_FILE", "API_USER", "API_PASSWORD", "ACCESS_FINGERPRINT", "ACCESS_KEY_FILE"];
  for (const name of names) {
    const key = "SFTP_GATEWAY_" + name, previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = "test";
  }
  process.env.SFTP_GATEWAY_HOST = "127.0.0.1";
  process.env.SFTP_GATEWAY_API_URL = "https://127.0.0.1";
  process.env.SFTP_GATEWAY_CA_FILE = path.join(root, "ca");
  fs.writeFileSync(process.env.SFTP_GATEWAY_CA_FILE, "test");
  t.mock.method(SftpGateway.prototype, "open", async () => ({ client: { destroy() {}, end() {} }, sftp: { ...sftp, end() {} } }));
  const uploads = new Map();
  const database = {
    async connect() {
      return {
        async query(sql, values = []) {
          if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/.test(sql)) return { rows: [] };
          if (sql.includes("COALESCE(SUM(size)")) return { rows: [{ bytes: String([...uploads.values()].reduce((sum, item) => sum + item.size, 0)) }] };
          if (sql.startsWith("SELECT 1 FROM hosted_zip_uploads")) return { rows: [...uploads.values()].filter(item => item.server_id === values[0] && item.destination === values[1]) };
          if (sql === "SELECT * FROM hosted_zip_uploads WHERE request_id=$1") return { rows: [...uploads.values()].filter(item => item.request_id === values[0]) };
          if (sql.includes("INSERT INTO hosted_zip_uploads")) {
            const [id, request_id, server_id, owner_id, session_hash, destination, size, overwrite_existing] = values;
            uploads.set(id, { id, request_id, server_id, owner_id, session_hash, destination, size, overwrite_existing, offset_bytes: 0 });
            return { rows: [] };
          }
          if (sql.includes("SELECT * FROM hosted_zip_uploads")) {
            const item = uploads.get(values[0]);
            return { rows: item && item.server_id === values[1] && item.owner_id === values[2] && item.session_hash === values[3] ? [item] : [] };
          }
          if (sql.startsWith("UPDATE hosted_zip_uploads")) { uploads.get(values[0]).offset_bytes = values[1]; return { rows: [] }; }
          if (sql.startsWith("DELETE FROM hosted_zip_uploads")) { uploads.delete(values[0]); return { rows: [] }; }
          throw new Error("Unexpected query: " + sql);
        },
        release() {},
      };
    },
  };
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { id: req.get("X-Test-User") || "owner" };
    req.sessionID = "session";
    res.locals.hostedServer = { id: "fixture", encrypted_ssh_key: "key" };
    next();
  }, createHostingManagement(database, () => "key").router);
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise((resolve, reject) => {
    listener.closeIdleConnections();
    listener.close(error => error ? reject(error) : resolve());
  }));
  const url = `http://127.0.0.1:${listener.address().port}/files/uploads`;
  const headers = { "Content-Type": "application/json", "X-Blockhost-Request": "console" };
  const reserve = (name, size, overwrite = false, requestId = randomUUID()) => fetch(url, { method: "POST", headers, body: JSON.stringify({ path: "/" + name, size, overwrite, requestId }) });
  const chunk = (id, offset, body, user = "owner") => fetch(`${url}/${id}?offset=${offset}`, {
    method: "PUT", headers: { "Content-Type": "application/octet-stream", "X-Blockhost-Request": "console", "X-Test-User": user }, body,
  });
  assert.equal((await reserve("too-big.zip", 1024 ** 3 + 1)).status, 400);
  const requestId = randomUUID();
  let response = await reserve("large.zip", 1024 ** 3, false, requestId);
  assert.equal(response.status, 200);
  const large = await response.json();
  assert.deepEqual(await (await reserve("large.zip", 1024 ** 3, false, requestId)).json(), large);
  assert.equal((await chunk(large.id, 0, Buffer.alloc(16000001))).status, 400);
  assert.deepEqual(await (await chunk(large.id, 0, Buffer.alloc(16000000))).json(), { id: large.id, offset: 16000000, complete: false });
  assert.equal((await fetch(`${url}/${large.id}`, { method: "DELETE", headers, body: "{}" })).status, 200);
  assert.equal(fs.existsSync(path.join(root, ".blockhost-upload-" + large.id)), false);

  fs.writeFileSync(path.join(root, "pack.zip"), "old");
  assert.equal((await reserve("pack.zip", 7)).status, 409);
  response = await reserve("pack.zip", 7, true);
  const upload = await response.json();
  assert.equal((await chunk(upload.id, 0, "abc", "other")).status, 404);
  assert.equal((await chunk(upload.id, 1, "abc")).status, 409);
  assert.deepEqual(await (await chunk(upload.id, 0, "abc")).json(), { id: upload.id, offset: 3, complete: false });
  fs.appendFileSync(path.join(root, ".blockhost-upload-" + upload.id), "interrupted");
  assert.deepEqual(await (await chunk(upload.id, 3, "defg")).json(), { id: upload.id, offset: 7, complete: true });
  assert.equal(fs.readFileSync(path.join(root, "pack.zip"), "utf8"), "abcdefg");
  assert.equal(uploads.size, 0);

  const reserved = [];
  for (let index = 0; index < 4; index++) reserved.push(await (await reserve(`budget-${index}.zip`, 1024 ** 3)).json());
  assert.equal((await reserve("budget-overflow.zip", 1)).status, 503);
  for (const item of reserved) assert.equal((await fetch(`${url}/${item.id}`, { method: "DELETE", headers, body: "{}" })).status, 200);
  assert.equal(uploads.size, 0);
});
