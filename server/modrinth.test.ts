import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { Pool } from "pg";
import { installModrinthJar, modrinthFile, modrinthLoaders, modrinthUpdate, searchModrinth, verifyModrinthFile } from "./modrinth";
import { HostedServerBusy, withHostedMutation } from "./hosted-mutation-lock";

const projectId = "P1OZGk5p";
const versionId = "UlNmwSGT";
function version(overrides: Record<string, unknown> = {}) {
  return {
    id: versionId, project_id: projectId, status: "listed", version_type: "release", version_number: "1.0",
    environment: "server_only", loaders: ["paper"], game_versions: ["1.21.4"], dependencies: [],
    files: [{ filename: "plugin.jar", primary: true, size: 3, hashes: { sha512: "a".repeat(128) },
      url: `https://cdn.modrinth.com/data/${projectId}/versions/${versionId}/plugin.jar` }],
    ...overrides,
  };
}

test("search covers mods and plugins across compatibility boundaries and paginates", async (t) => {
  let url: URL | undefined;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    url = new URL(String(input));
    return Response.json({ hits: [{ project_id: projectId, title: "Test", description: "Description", author: "Author", downloads: 123 }],
      offset: Number(url.searchParams.get("offset")), limit: 20, total_hits: 90 });
  });
  const result = await searchModrinth("Paper", "1.21.4", " test ", 3);
  assert.equal(result.projects[0].id, projectId);
  assert.deepEqual({ page: result.page, pageSize: result.pageSize, total: result.total }, { page: 3, pageSize: 20, total: 90 });
  assert.equal(url!.searchParams.get("offset"), "40");
  assert.equal(url!.searchParams.get("query"), "test");
  assert.equal(url!.searchParams.get("index"), "relevance");
  assert.deepEqual(JSON.parse(url!.searchParams.get("facets")!), [["project_type:mod", "project_type:plugin"]]);
  await searchModrinth("Custom", "1.21.4", "test");
  assert.deepEqual(JSON.parse(url!.searchParams.get("facets")!), [["project_type:mod", "project_type:plugin"]]);
  await searchModrinth("Vanilla", "1.21.4", "");
  assert.deepEqual(JSON.parse(url!.searchParams.get("facets")!), [["project_type:mod", "project_type:plugin"]]);
  await searchModrinth("Paper", "1.21.4", "");
  assert.equal(url!.searchParams.get("index"), "downloads");
  assert.deepEqual(JSON.parse(url!.searchParams.get("facets")!), [
    ["project_type:mod", "project_type:plugin"], ["categories:paper", "categories:spigot", "categories:bukkit"],
    ["versions:1.21.4"], ["server_side!=unsupported"],
  ]);
  assert.deepEqual(modrinthLoaders("Forge"), ["forge"]);
  assert.throws(() => modrinthLoaders("Custom"), /compatibility is unavailable/);
  await assert.rejects(searchModrinth("Paper", "1.21.4", "x\nbad"), /Search must/);
  for (const page of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, Infinity]) {
    await assert.rejects(searchModrinth("Paper", "1.21.4", "test", page), /Invalid Modrinth results page/);
  }
});

test("search rejects invalid Modrinth pagination metadata", async (t) => {
  let response: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  for (const metadata of [
    { offset: 1, limit: 20, total_hits: 0 },
    { offset: 0, limit: 10, total_hits: 0 },
    { offset: 0, limit: 20, total_hits: -1 },
    { offset: 0, limit: 20, total_hits: "100" },
    { offset: 0, limit: 20, total_hits: 2_147_483_648 },
  ]) {
    response = { hits: [], ...metadata };
    await assert.rejects(searchModrinth("Paper", "1.21.4", "test"), /invalid search result/);
  }
});

test("only a compatible version with a safe Modrinth CDN JAR can be selected", async (t) => {
  let result: unknown = [version()];
  let serverSide = "optional";
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) =>
    Response.json(String(input).includes("/version?")
      ? result : { id: projectId, project_type: "mod", server_side: serverSide }));
  assert.equal((await modrinthFile(projectId, "Paper", "1.21.4")).filename, "plugin.jar");
  serverSide = "unsupported";
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /does not support servers/);
  serverSide = "optional";
  result = [version({ game_versions: ["1.20.1"] })];
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /No compatible/);
  result = [version({ dependencies: [{ dependency_type: "required" }] })];
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /required dependencies/);
  result = [version({ dependencies: [{ dependency_type: "incompatible" }] })];
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /incompatible dependencies/);
  result = [version({ files: [{ filename: "plugin.jar", size: 3, hashes: { sha512: "a".repeat(128) },
    url: `https://attacker.example/data/${projectId}/versions/${versionId}/plugin.jar` }] })];
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /unexpected download URL/);
  result = [version({ files: [{ filename: "../plugin.jar", size: 3, hashes: { sha512: "a".repeat(128) },
    url: `https://cdn.modrinth.com/data/${projectId}/versions/${versionId}/plugin.jar` }] })];
  await assert.rejects(modrinthFile(projectId, "Paper", "1.21.4"), /unsafe/);
});

test("hash lookup rejects mismatches and never suggests the same or an older release", async t => {
  const hash = "b".repeat(128);
  let current: unknown = { id: "OldVer01", project_id: projectId, version_number: "old",
    date_published: "2025-01-01T00:00:00Z", files: [{ hashes: { sha512: hash } }] };
  let latest: unknown = { id: versionId, project_id: projectId, date_published: "2024-01-01T00:00:00Z" };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/update")) return Response.json(latest);
    if (url.pathname.includes("/version_file/")) return Response.json(current);
    throw new Error("An older release should not be fetched for installation.");
  });
  assert.deepEqual(await modrinthUpdate(hash, "Paper", "1.21.4"), { matched: true, installedVersion: "old", update: null });
  latest = { id: "OldVer01", project_id: projectId, date_published: "2026-01-01T00:00:00Z" };
  assert.equal((await modrinthUpdate(hash, "Paper", "1.21.4")).matched, true);
  current = { id: "OldVer01", project_id: projectId, version_number: "old",
    date_published: "2025-01-01T00:00:00Z", files: [{ hashes: { sha512: "c".repeat(128) } }] };
  await assert.rejects(modrinthUpdate(hash, "Paper", "1.21.4"), /invalid hash metadata/);
});

test("download stream enforces exact size and SHA-512 before it can be committed", async () => {
  const data = Buffer.from("abc");
  const file = { filename: "plugin.jar", url: "https://cdn.modrinth.com/", version: "1",
    size: data.length, sha512: createHash("sha512").update(data).digest("hex") };
  const sink = () => new Writable({ write(_chunk, _encoding, done) { done(); } });
  await pipeline(Readable.from([data]), verifyModrinthFile(file), sink());
  await assert.rejects(pipeline(Readable.from([Buffer.from("abd")]), verifyModrinthFile(file), sink()), /checksum/);
  await assert.rejects(pipeline(Readable.from([Buffer.from("abcd")]), verifyModrinthFile(file), sink()), /expected size/);
  await assert.rejects(pipeline(Readable.from([Buffer.from("ab")]), verifyModrinthFile(file), sink()), /size did not match/);
});

test("installs restart only previously running servers and recover after errors", async () => {
  const calls: string[] = [];
  let state = "active";
  const ops = {
    async stage() { calls.push("stage"); },
    async state() { calls.push("state"); return state; },
    async stop() { calls.push("stop"); state = "inactive"; },
    async commit() { calls.push("commit"); },
    async cleanup() { calls.push("cleanup"); },
    async start() { calls.push("start"); state = "active"; },
  };
  assert.deepEqual(await installModrinthJar(ops), { restarted: true });
  assert.deepEqual(calls, ["stage", "state", "stop", "state", "commit", "cleanup", "start"]);
  calls.length = 0; state = "inactive";
  assert.deepEqual(await installModrinthJar(ops), { restarted: false });
  assert.deepEqual(calls, ["stage", "state", "state", "commit", "cleanup"]);
  calls.length = 0; state = "active";
  await assert.rejects(installModrinthJar({ ...ops, async commit() { throw new Error("rename failed"); } }), /rename failed/);
  assert.ok(calls.includes("cleanup")); assert.ok(calls.includes("start"));
  calls.length = 0; state = "active";
  await assert.rejects(installModrinthJar({ ...ops, async stop() { calls.push("stop"); throw new Error("stop failed"); } }), /stop failed/);
  assert.ok(calls.includes("cleanup")); assert.ok(calls.includes("start"));
  calls.length = 0; state = "activating";
  await assert.rejects(installModrinthJar(ops), /finishes starting or stopping/);
  assert.deepEqual(calls, ["stage", "state", "cleanup"]);
  calls.length = 0; state = "active";
  await assert.rejects(installModrinthJar({ ...ops, async stage() { throw new Error("checksum mismatch"); } }), /checksum mismatch/);
  assert.deepEqual(calls, ["cleanup"]);
});

test("power and installation mutations cannot run simultaneously for the same server", async t => {
  const pool = new Pool();
  t.mock.method(pool, "connect", async () => ({
    async query(sql: string) { return { rows: [sql.includes("pg_try_advisory_lock") ? { locked: true } : { unlocked: true }] }; },
    release() {},
  }));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const first = withHostedMutation("one", () => pending, pool);
  await assert.rejects(withHostedMutation("one", async () => {}, pool), HostedServerBusy);
  await withHostedMutation("two", async () => {}, pool);
  release(); await first;
  await withHostedMutation("one", async () => {}, pool);
});

test("a database advisory lock held by another process prevents a server mutation", async t => {
  const pool = new Pool();
  let released = false, ran = false;
  t.mock.method(pool, "connect", async () => ({
    async query() { return { rows: [{ locked: false }] }; },
    release() { released = true; },
  }));
  await assert.rejects(withHostedMutation("one", async () => { ran = true; }, pool), HostedServerBusy);
  assert.equal(ran, false);
  assert.equal(released, true);
});
