import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { Pool } from "pg";
import { appendCustomJarChunk, cleanupCustomJarUploads, customJarPath, validateCustomJarChunk } from "./custom-jar";

const id = "12345678-1234-4123-8123-123456789abc";
test("custom JAR uploads enforce the exact file and chunk bounds", () => {
  assert.doesNotThrow(() => validateCustomJarChunk(512_000_000, 496_000_000, 16_000_000));
  for (const [total, offset, length] of [[512_000_001, 0, 1], [1, 0, 2], [20_000_000, 0, 16_000_001],
    [1, -1, 1], [1, 0, 0], [1.5, 0, 1]]) assert.throws(() => validateCustomJarChunk(total, offset, length));
  assert.throws(() => customJarPath("/tmp", "../bad"));
});

test("chunks recover uncommitted bytes, verify completion and roll back truncated uploads", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "blockhost-custom-jar-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = customJarPath(dir, id);
  assert.deepEqual(await appendCustomJarChunk(dir, id, 6, 0, 3, Readable.from([Buffer.from("abc")])), { offset: 3 });
  writeFileSync(file, "abcuncommitted");
  await assert.rejects(appendCustomJarChunk(dir, id, 6, 3, 3, Readable.from([Buffer.from("d")])), /truncated/);
  assert.equal(readFileSync(file, "utf8"), "abc");
  assert.deepEqual(await appendCustomJarChunk(dir, id, 6, 3, 3, Readable.from([Buffer.from("def")])), {
    offset: 6, sha256: createHash("sha256").update("abcdef").digest("hex"),
  });
  assert.equal(readFileSync(file, "utf8"), "abcdef");
});

test("custom JAR staging refuses symlink and missing prior chunks", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "blockhost-custom-jar-"));
  t.after(() => rmSync(dir, { recursive: true }));
  await assert.rejects(appendCustomJarChunk(dir, id, 2, 1, 1, Readable.from(["a"])));
  symlinkSync(path.join(dir, "other"), customJarPath(dir, id));
  await assert.rejects(appendCustomJarChunk(dir, id, 1, 0, 1, Readable.from(["a"])));
});

test("staged JAR remains readable by the worker group under a restrictive umask", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "blockhost-custom-jar-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const previous = process.umask(0o077);
  try { await appendCustomJarChunk(dir, id, 1, 0, 1, Readable.from(["a"])); }
  finally { process.umask(previous); }
  assert.equal(statSync(customJarPath(dir, id)).mode & 0o777, 0o640);
});

test("cleanup removes eligible uploads and recovers when the file is already gone", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "blockhost-custom-jar-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const ids = [id, "22345678-1234-4123-8123-123456789abc"];
  writeFileSync(customJarPath(dir, ids[0]), "data");
  const pool = new Pool();
  const deleted: string[] = [];
  t.mock.method(pool, "connect", async () => ({ release() {}, async query(sql: string, values?: string[]) {
    if (sql.includes("SELECT u.id")) return { rows: ids.length ? [{ id: ids[0] }] : [] };
    if (sql.includes("DELETE FROM custom_jar_uploads")) {
      assert.equal(values?.[0], ids[0]); deleted.push(ids.shift()!);
    }
    return { rows: [] };
  } }));
  await cleanupCustomJarUploads(pool, dir);
  assert.equal(existsSync(customJarPath(dir, id)), false);
  assert.equal(deleted.length, 2);
});
