import { createHash } from "node:crypto";
import { close as closeFile, constants, fstat, open as openFile } from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Pool } from "pg";
import { Client } from "ssh2";
import * as yauzl from "yauzl";
import { sshOptions } from "./hosted-servers";
import { inspectZipEntries, zipArchiveLimit } from "./zip";

export const customJarLimit = 512_000_000;
export const customJarBudget = 4_000_000_000;
export const customJarChunkLimit = 16_000_000;

export function customJarPath(directory: string, id: string): string {
  if (!path.isAbsolute(directory) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    throw new Error("Invalid custom JAR staging identity.");
  }
  return path.join(directory, id + ".jar");
}

export type CustomUploadKind = "jar" | "zip";
export function validateCustomJarChunk(total: number, offset: number, length: number, kind: CustomUploadKind = "jar"): void {
  if (![total, offset, length].every(Number.isSafeInteger) || total < 1 || total > (kind === "zip" ? zipArchiveLimit : customJarLimit) ||
      offset < 0 || length < 1 || length > customJarChunkLimit || offset + length > total) {
    throw new Error("Invalid custom JAR size or chunk range.");
  }
}

export async function appendCustomJarChunk(
  directory: string, id: string, total: number, offset: number, length: number, source: Readable, kind: CustomUploadKind = "jar",
): Promise<{ offset: number; sha256?: string }> {
  validateCustomJarChunk(total, offset, length, kind);
  const filename = customJarPath(directory, id);
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | (offset === 0 ? constants.O_CREAT : 0);
  const file = await open(filename, flags, 0o640);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < offset) throw new Error("Custom JAR staging file changed.");
    await file.chmod(0o640);
    if (stat.size !== offset) await file.truncate(offset);
    let written = 0;
    try {
      for await (const chunk of source) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (written + data.length > length) throw new Error("Custom JAR chunk exceeds its declared size.");
        let position = 0;
        while (position < data.length) {
          const result = await file.write(data, position, data.length - position, offset + written + position);
          if (!result.bytesWritten) throw new Error("Custom JAR staging write made no progress.");
          position += result.bytesWritten;
        }
        written += data.length;
      }
      if (written !== length) throw new Error("Custom JAR chunk was truncated.");
      await file.sync();
      if (offset === 0) {
        const parent = await open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } catch (error) {
      try { await file.truncate(offset); await file.sync(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "Custom JAR chunk and rollback failed."); }
      throw error;
    }
    if (offset + length !== total) return { offset: offset + length };
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
    return { offset: total, sha256: hash.digest("hex") };
  } finally { await file.close(); }
}

export class CustomZipError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function customZipJars(directory: string, id: string, size: number): Promise<string[]> {
  const filename = customJarPath(directory, id);
  const fd = await new Promise<number>((resolve, reject) =>
    openFile(filename, constants.O_RDONLY | constants.O_NOFOLLOW, (error, value) => error ? reject(error) : resolve(value)));
  let zip: yauzl.ZipFile | undefined;
  try {
    const stat = await new Promise<import("node:fs").Stats>((resolve, reject) =>
      fstat(fd, (error, value) => error ? reject(error) : resolve(value)));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size || size < 1 || size > zipArchiveLimit) {
      throw new CustomZipError(409, "The staged ZIP file changed.");
    }
    zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
      yauzl.fromFd(fd, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, value) =>
        error || !value ? reject(new CustomZipError(400, "Could not read the ZIP archive.")) : resolve(value)));
    const { entries } = await inspectZipEntries(zip, "/srv/minecraft", (status, message) => new CustomZipError(status, message));
    if (entries.some(item => !item.directory && item.entry.compressionMethod !== 0 && item.entry.compressionMethod !== 8)) {
      throw new CustomZipError(400, "ZIP archive contains an unsupported compression method.");
    }
    const jars = entries.filter(item => !item.directory && /\.jar$/i.test(item.name)).map(item => item.name).sort();
    if (!jars.length) throw new CustomZipError(400, "The ZIP archive does not contain a JAR.");
    return jars;
  } finally {
    if (zip) await new Promise<void>((resolve, reject) => {
      zip!.once("close", resolve); zip!.once("error", reject); zip!.close();
    });
    else await new Promise<void>((resolve, reject) => closeFile(fd, error => error ? reject(error) : resolve()));
  }
}

export async function cleanupCustomJarUploads(database: Pool, directory: string): Promise<void> {
  for (let count = 0; count < 100; count++) {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const upload = (await client.query<{ id: string }>(`SELECT u.id FROM custom_jar_uploads u
        LEFT JOIN provisioning_jobs j ON j.id=u.job_id
        WHERE (u.job_id IS NULL AND u.updated_at < NOW()-INTERVAL '24 hours')
           OR (u.job_id IS NOT NULL AND j.status IN ('completed','failed','deleted'))
        ORDER BY u.updated_at FOR UPDATE OF u SKIP LOCKED LIMIT 1`)).rows[0];
      if (!upload) { await client.query("COMMIT"); return; }
      try { await unlink(customJarPath(directory, upload.id)); }
      catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      }
      await client.query("DELETE FROM custom_jar_uploads WHERE id=$1", [upload.id]);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "Custom JAR cleanup rollback failed."); }
      throw error;
    } finally { client.release(); }
  }
}

export async function transferCustomJar(
  directory: string, upload: { id: string; size: number; sha256: string; kind?: CustomUploadKind },
  host: string, fingerprint: string, key: string, remote: string,
): Promise<void> {
  if (!Number.isSafeInteger(upload.size) || upload.size < 1 || upload.size > (upload.kind === "zip" ? zipArchiveLimit : customJarLimit) ||
      !/^[a-f0-9]{64}$/.test(upload.sha256) || !/^\/srv\/minecraft\/\.blockhost-upload-[a-f0-9-]{36}\.(jar|zip)$/.test(remote) ||
      !remote.endsWith(upload.kind === "zip" ? ".zip" : ".jar")) {
    throw new Error("Invalid custom JAR transfer identity.");
  }
  const file = await open(customJarPath(directory, upload.id), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== upload.size) throw new Error("Custom JAR staging file changed.");
    await new Promise<void>((resolve, reject) => {
      const client = new Client();
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true; clearTimeout(timer); client.end();
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => { client.destroy(); finish(new Error("Custom JAR transfer timed out.")); }, 30 * 60 * 1000);
      client.on("error", finish);
      client.on("close", () => { if (!finished) finish(new Error("Custom JAR transfer connection closed.")); });
      client.on("ready", () => client.sftp((error, sftp) => {
        if (error) { finish(error); return; }
        const hash = createHash("sha256");
        let bytes = 0;
        const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > upload.size) { callback(new Error("Custom JAR staging file grew during transfer.")); return; }
          hash.update(chunk); callback(null, chunk);
        } });
        void pipeline(file.createReadStream({ start: 0, autoClose: false }), counter, sftp.createWriteStream(remote, { flags: "wx", mode: 0o640 }))
          .then(() => {
            if (bytes !== upload.size || hash.digest("hex") !== upload.sha256) throw new Error("Custom JAR checksum or size changed during transfer.");
            sftp.end(); finish();
          }).catch((failure: unknown) => { sftp.end(); finish(failure instanceof Error ? failure : new Error("Custom JAR transfer failed.")); });
      }));
      try { client.connect(sshOptions(host, fingerprint, key, "mcdeploy")); }
      catch (error) { finish(error instanceof Error ? error : new Error("Invalid custom JAR connection.")); }
    });
  } finally { await file.close(); }
}
