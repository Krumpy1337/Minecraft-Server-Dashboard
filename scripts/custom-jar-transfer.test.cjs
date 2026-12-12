const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync } = require("node:crypto");
const { once } = require("node:events");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Server, utils } = require("ssh2");
const hosted = require("../dist/server/hosted-servers");
const { customJarPath, transferCustomJar } = require("../dist/server/custom-jar");

test("custom JAR transfers over pinned SSH and rejects changed contents or host identity", async t => {
  const directory = mkdtempSync(path.join(tmpdir(), "blockhost-transfer-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const uploadId = "12345678-1234-4123-8123-123456789abc";
  const remote = "/srv/minecraft/.blockhost-upload-22345678-1234-4123-8123-123456789abc.jar";
  const bytes = Buffer.alloc(80000, 42), files = new Map(), handles = new Map();
  writeFileSync(customJarPath(directory, uploadId), bytes);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ type: "pkcs1", format: "pem" });
  const fingerprint = "SHA256:" + createHash("sha256").update(utils.parseKey(key).getPublicSSH()).digest("base64");
  let nextHandle = 0;
  const ssh = new Server({ hostKeys: [key] }, client => {
    client.on("error", error => assert.equal(error.message, "KEY_EXCHANGE_FAILED"));
    client.on("authentication", context => context.accept());
    client.on("ready", () => client.on("session", accept => {
      accept().on("sftp", acceptSftp => {
        const sftp = acceptSftp();
        sftp.on("OPEN", (id, name) => {
          if (files.has(name)) return sftp.status(id, 4);
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(++nextHandle);
          handles.set(handle.toString("hex"), name);
          files.set(name, Buffer.alloc(0));
          sftp.handle(id, handle);
        });
        sftp.on("WRITE", (id, handle, offset, data) => {
          const name = handles.get(handle.toString("hex")), previous = files.get(name);
          if (!previous || offset !== previous.length) return sftp.status(id, 4);
          files.set(name, Buffer.concat([previous, data]));
          sftp.status(id, 0);
        });
        sftp.on("CLOSE", (id, handle) => { handles.delete(handle.toString("hex")); sftp.status(id, 0); });
      });
    }));
  });
  ssh.listen(0, "127.0.0.1");
  await once(ssh, "listening");
  t.after(() => new Promise(resolve => ssh.close(resolve)));
  const options = hosted.sshOptions;
  t.mock.method(hosted, "sshOptions", (host, pin, privateKey, username) =>
    options(host, pin, privateKey, username, ssh.address().port));
  const upload = { id: uploadId, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  await transferCustomJar(directory, upload, "127.0.0.1", fingerprint, key, remote);
  assert.deepEqual(files.get(remote), bytes);
  await assert.rejects(transferCustomJar(directory, upload, "127.0.0.1", fingerprint, key, remote));
  files.delete(remote);
  await assert.rejects(transferCustomJar(directory, { ...upload, sha256: "0".repeat(64) },
    "127.0.0.1", fingerprint, key, remote), /checksum/);
  files.delete(remote);
  await assert.rejects(transferCustomJar(directory, upload, "127.0.0.1", "SHA256:" + Buffer.alloc(32).toString("base64"), key, remote));
  assert.equal(files.has(remote), false);
});
