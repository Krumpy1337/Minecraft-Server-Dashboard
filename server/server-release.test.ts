import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { resolveServerRelease, ServerJarVerifier, ServerRelease, stageServerRelease } from "./server-release";

test("resolves verified stable Paper, Purpur and Vanilla releases", async t => {
  const vanillaHash = "a".repeat(40), paperHash = "b".repeat(64), purpurHash = "c".repeat(32);
  const version = JSON.stringify({ id: "26.3", type: "release", javaVersion: { majorVersion: 25 },
    downloads: { server: { sha1: vanillaHash, size: 60, url: `https://piston-data.mojang.com/v1/objects/${vanillaHash}/server.jar` } } });
  const manifestHash = createHash("sha1").update(version).digest("hex");
  const seen: string[] = [];
  let paperUrl = `https://fill-data.papermc.io/v1/objects/${paperHash}/paper-26.3-5.jar`;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input); seen.push(url);
    if (url.endsWith("/version_manifest_v2.json")) return Response.json({ versions: [
      { id: "26.3", type: "release", sha1: manifestHash, url: `https://piston-meta.mojang.com/v1/packages/${manifestHash}/26.3.json` },
    ] });
    if (url.endsWith("/26.3.json")) return new Response(version);
    if (url.includes("fill.papermc.io")) return Response.json([
      { id: 8, channel: "EXPERIMENTAL" },
      { id: 4, channel: "STABLE", downloads: { "server:default": {
        name: "paper-26.3-4.jar", size: 70, checksums: { sha256: paperHash },
        url: `https://fill-data.papermc.io/v1/objects/${paperHash}/paper-26.3-4.jar` } } },
      { id: 5, channel: "STABLE", downloads: { "server:default": {
        name: "paper-26.3-5.jar", size: 70, checksums: { sha256: paperHash },
        url: paperUrl } } },
    ]);
    if (url.includes("api.purpurmc.org")) return Response.json({
      project: "purpur", version: "26.3", build: "2661", result: "SUCCESS", md5: purpurHash,
    });
    throw new Error("Unexpected URL: " + url);
  });
  const vanilla = await resolveServerRelease("Vanilla", "26.3");
  assert.equal(vanilla.hash, vanillaHash);
  assert.equal(vanilla.javaMajor, 25);
  assert.equal(vanilla.hashAlgorithm, "sha1");
  const paper = await resolveServerRelease("Paper", "26.3");
  assert.equal(paper.build, "5");
  assert.equal(paper.hash, paperHash);
  assert.equal(paper.hashAlgorithm, "sha256");
  const purpur = await resolveServerRelease("Purpur", "26.3");
  assert.equal(purpur.url, "https://api.purpurmc.org/v2/purpur/26.3/2661/download");
  assert.equal(purpur.hashAlgorithm, "md5");
  assert.ok(seen.every(url => url.startsWith("https://")));
  paperUrl = `https://attacker.example/v1/objects/${paperHash}/paper-26.3-5.jar`;
  await assert.rejects(resolveServerRelease("Paper", "26.3"), /unexpected URL/);
});

test("rejects malformed or tampered Minecraft metadata before selecting a server JAR", async t => {
  let url = "https://attacker.example/version.json";
  let version = "{}";
  const expected = createHash("sha1").update(version).digest("hex");
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (String(input).endsWith("/version_manifest_v2.json")) return Response.json({
      versions: [{ id: "26.3", type: "release", sha1: expected, url }],
    });
    return new Response(version);
  });
  await assert.rejects(resolveServerRelease("Vanilla", "../26.3"), /valid Minecraft release/);
  await assert.rejects(resolveServerRelease("Vanilla", "26.3"), /unexpected URL/);
  url = `https://piston-meta.mojang.com/v1/packages/${expected}/26.3.json`;
  version = '{"changed":true}';
  await assert.rejects(resolveServerRelease("Vanilla", "26.3"), /checksum did not match/);
});

test("JAR verification enforces the published checksum and size and records SHA-256", async () => {
  const jar = Buffer.from("server jar");
  const release: ServerRelease = { software: "Purpur", minecraftVersion: "26.3", build: "2661", javaMajor: 25,
    hashAlgorithm: "md5", hash: createHash("md5").update(jar).digest("hex"), size: null,
    url: "https://api.purpurmc.org/v2/purpur/26.3/2661/download" };
  const sink = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  const verifier = new ServerJarVerifier(release);
  assert.throws(() => verifier.sha256, /not completed/);
  await pipeline(Readable.from([jar]), verifier, sink());
  assert.equal(verifier.sha256, createHash("sha256").update(jar).digest("hex"));
  await assert.rejects(pipeline(Readable.from([Buffer.from("incorrect")]), new ServerJarVerifier(release), sink()), /checksum/);
  await assert.rejects(pipeline(Readable.from([jar]), new ServerJarVerifier({ ...release, size: jar.length - 1 }), sink()), /expected size/);
  await assert.rejects(pipeline(Readable.from([jar]), new ServerJarVerifier({ ...release, size: jar.length + 1 }), sink()), /checksum/);
  await assert.rejects(pipeline(Readable.from([]), new ServerJarVerifier(release), sink()), /checksum/);
});

test("release staging writes only verified bytes and refuses existing files or unexpected download URLs", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "blockhost-release-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const data = Buffer.from("verified server jar");
  const hash = createHash("sha1").update(data).digest("hex");
  const release: ServerRelease = { software: "Vanilla", minecraftVersion: "26.3", build: null, javaMajor: 25,
    url: `https://piston-data.mojang.com/v1/objects/${hash}/server.jar`, hashAlgorithm: "sha1", hash, size: data.length };
  let download = data;
  t.mock.method(globalThis, "fetch", async () => new Response(download));
  const filename = path.join(directory, "server.jar");
  assert.equal(await stageServerRelease(release, filename), createHash("sha256").update(data).digest("hex"));
  assert.deepEqual(await readFile(filename), data);
  await assert.rejects(stageServerRelease(release, filename), /EEXIST/);
  assert.deepEqual(await readFile(filename), data);

  const bad = path.join(directory, "bad.jar");
  download = Buffer.from("tampered");
  await assert.rejects(stageServerRelease(release, bad), /checksum/);
  await assert.rejects(readFile(bad), /ENOENT/);
  await assert.rejects(stageServerRelease({ ...release, url: "https://example.com/server.jar" }, bad), /unexpected URL/);
  await writeFile(bad, "keep");
  await assert.rejects(stageServerRelease({ ...release, url: "https://example.com/server.jar" }, bad), /unexpected URL/);
  assert.equal(await readFile(bad, "utf8"), "keep");
});
