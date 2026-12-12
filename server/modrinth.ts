import { createHash } from "node:crypto";
import { Transform } from "node:stream";

const api = "https://api.modrinth.com/v2";
const userAgent = "Blockhost/0.1 (https://github.com/Chris-Datacom/Minecraft-Server-Dashboard)";
const limit = 90 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9]{8}$/;
const versionPattern = /^[A-Za-z0-9._+-]{1,32}$/;
const searchPageSize = 20;
const maxSearchPage = Math.floor(2_147_483_647 / searchPageSize) + 1;

export class ModrinthError extends Error {
  constructor(message: string, public status = 422) { super(message); }
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function modrinthLoaders(software: string): string[] {
  switch (software.toLowerCase()) {
    case "paper": case "purpur": return ["paper", "spigot", "bukkit"];
    case "spigot": return ["spigot", "bukkit"];
    case "fabric": return ["fabric"];
    case "forge": return ["forge"];
    case "neoforge": return ["neoforge"];
    default: throw new ModrinthError("Modrinth compatibility is unavailable for this server software.");
  }
}

async function json(url: URL, body?: unknown, allowNotFound = false): Promise<unknown> {
  const response = await fetch(url, {
    headers: { "User-Agent": userAgent, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) throw new Error(`Modrinth request failed (HTTP ${response.status}).`);
  if (!response.body) throw new Error("Modrinth returned an empty response.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > 2 * 1024 * 1024) throw new Error("Modrinth response exceeded its size limit.");
    chunks.push(data);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Modrinth returned invalid JSON."); }
}

export async function searchModrinth(software: string, version: string, query: string, page = 1) {
  if (query.length > 100 || /[\x00-\x1f\x7f]/.test(query)) throw new ModrinthError("Search must be at most 100 characters without control characters.", 400);
  if (!Number.isSafeInteger(page) || page < 1 || page > maxSearchPage) throw new ModrinthError("Invalid Modrinth results page.", 400);
  const search = query.trim(), offset = (page - 1) * searchPageSize;
  const facets = [["project_type:mod", "project_type:plugin"]];
  if (!search && ["paper", "purpur", "spigot", "fabric", "forge", "neoforge"].includes(software.toLowerCase())) {
    if (!versionPattern.test(version)) throw new ModrinthError("This server has an invalid Minecraft version.");
    facets.push(modrinthLoaders(software).map(loader => "categories:" + loader), ["versions:" + version], ["server_side!=unsupported"]);
  }
  const url = new URL(api + "/search");
  url.searchParams.set("query", search);
  url.searchParams.set("index", search ? "relevance" : "downloads");
  url.searchParams.set("limit", String(searchPageSize));
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("facets", JSON.stringify(facets));
  const result = await json(url);
  if (!object(result) || !Array.isArray(result.hits) || result.hits.length > searchPageSize ||
      result.offset !== offset || result.limit !== searchPageSize ||
      !Number.isSafeInteger(result.total_hits) || Number(result.total_hits) < 0 || Number(result.total_hits) > 2_147_483_647) {
    throw new Error("Modrinth returned an invalid search result.");
  }
  const projects = result.hits.map((hit: unknown) => {
    if (!object(hit) || typeof hit.project_id !== "string" || !idPattern.test(hit.project_id) ||
        typeof hit.title !== "string" || typeof hit.description !== "string" ||
        typeof hit.author !== "string" || !Number.isSafeInteger(hit.downloads) || Number(hit.downloads) < 0) {
      throw new Error("Modrinth returned an invalid project.");
    }
    return { id: hit.project_id, title: hit.title.slice(0, 128), description: hit.description.slice(0, 512),
      author: hit.author.slice(0, 100), downloads: hit.downloads };
  });
  return { projects, page, pageSize: searchPageSize, total: Number(result.total_hits) };
}

export interface ModrinthFile {
  filename: string;
  url: string;
  sha512: string;
  size: number;
  version: string;
}

export async function modrinthFile(projectId: string, software: string, version: string): Promise<ModrinthFile & { versionId: string }> {
  if (!idPattern.test(projectId) || !versionPattern.test(version)) throw new ModrinthError("Invalid Modrinth project or Minecraft version.", 400);
  const loaders = modrinthLoaders(software);
  const project = await json(new URL(`${api}/project/${projectId}`));
  if (!object(project) || project.id !== projectId || project.project_type !== "mod" ||
      !["required", "optional", "unknown"].includes(String(project.server_side))) {
    throw new ModrinthError("This Modrinth project does not support servers.");
  }
  const url = new URL(`${api}/project/${projectId}/version`);
  url.searchParams.set("loaders", JSON.stringify(loaders));
  url.searchParams.set("game_versions", JSON.stringify([version]));
  url.searchParams.set("include_changelog", "false");
  const versions = await json(url);
  if (!Array.isArray(versions)) throw new Error("Modrinth returned invalid project versions.");
  const eligible = versions.filter((item: unknown) => object(item) && item.project_id === projectId &&
    Array.isArray(item.loaders) && item.loaders.some((loader: unknown) => typeof loader === "string" && loaders.includes(loader)) &&
    Array.isArray(item.game_versions) && item.game_versions.includes(version) && item.status === "listed" &&
    item.environment !== "client_only" && item.environment !== "singleplayer_only");
  const selected: unknown = eligible.find((item: Record<string, unknown>) => item.version_type === "release") || eligible[0];
  if (!object(selected) || !Array.isArray(selected.files) || !Array.isArray(selected.dependencies) ||
      typeof selected.id !== "string" || !idPattern.test(selected.id) || typeof selected.version_number !== "string") {
    throw new ModrinthError("No compatible Modrinth version is available for this server.");
  }
  if (selected.dependencies.some((dependency: unknown) => !object(dependency) ||
      !["required", "optional", "incompatible", "embedded"].includes(String(dependency.dependency_type)))) {
    throw new Error("Modrinth returned invalid dependency metadata.");
  }
  if (selected.dependencies.some((dependency: unknown) => object(dependency) && dependency.dependency_type === "required")) {
    throw new ModrinthError("This project has required dependencies. Install them manually before adding its JAR through the file manager.");
  }
  if (selected.dependencies.some((dependency: unknown) => object(dependency) && dependency.dependency_type === "incompatible")) {
    throw new ModrinthError("This project declares incompatible dependencies. Check your installed projects and install it manually.");
  }
  const file: unknown = selected.files.find((candidate: unknown) => object(candidate) && candidate.primary === true) || selected.files[0];
  if (!object(file) || !object(file.hashes) || typeof file.hashes.sha512 !== "string" ||
      !/^[a-f0-9]{128}$/i.test(file.hashes.sha512) || typeof file.filename !== "string" ||
      !/^[A-Za-z0-9._+() -]{1,200}\.jar$/i.test(file.filename) || file.filename === ".." ||
      (file.file_type !== undefined && file.file_type !== null && file.file_type !== "unknown") ||
      typeof file.url !== "string" || !Number.isSafeInteger(file.size) || Number(file.size) < 1 || Number(file.size) > limit) {
    throw new Error("Modrinth returned an unsafe or unsupported JAR file.");
  }
  const download = new URL(file.url);
  if (download.protocol !== "https:" || download.hostname !== "cdn.modrinth.com" || download.port ||
      download.username || download.password || !download.pathname.startsWith(`/data/${projectId}/versions/${selected.id}/`)) {
    throw new Error("Modrinth returned an unexpected download URL.");
  }
  return { filename: file.filename, url: download.toString(), sha512: file.hashes.sha512.toLowerCase(),
    size: Number(file.size), version: selected.version_number.slice(0, 128), versionId: selected.id };
}

export async function modrinthUpdate(hash: string, software: string, version: string) {
  if (!/^[a-f0-9]{128}$/.test(hash)) throw new ModrinthError("Invalid JAR checksum.", 400);
  const hashUrl = new URL(`${api}/version_file/${hash}`);
  hashUrl.searchParams.set("algorithm", "sha512");
  const current = await json(hashUrl, undefined, true);
  if (current === null) return { matched: false as const };
  if (!object(current) || typeof current.id !== "string" || !idPattern.test(current.id) ||
      typeof current.project_id !== "string" || !idPattern.test(current.project_id) ||
      typeof current.version_number !== "string" || typeof current.date_published !== "string" ||
      !Number.isFinite(Date.parse(current.date_published)) || !Array.isArray(current.files) ||
      !current.files.some((file: unknown) => object(file) && object(file.hashes) && file.hashes.sha512 === hash)) {
    throw new Error("Modrinth returned invalid hash metadata.");
  }
  const loaders = modrinthLoaders(software);
  if (!versionPattern.test(version)) throw new ModrinthError("This server has an invalid Minecraft version.");
  const updateUrl = new URL(`${api}/version_file/${hash}/update`);
  updateUrl.searchParams.set("algorithm", "sha512");
  const latest = await json(updateUrl, { loaders, game_versions: [version], version_types: ["release"] }, true);
  const installedVersion = current.version_number.slice(0, 128);
  if (latest === null) return { matched: true as const, installedVersion, update: null };
  if (!object(latest) || latest.project_id !== current.project_id || typeof latest.id !== "string" ||
      !idPattern.test(latest.id) || typeof latest.date_published !== "string" || !Number.isFinite(Date.parse(latest.date_published))) {
    throw new Error("Modrinth returned invalid update metadata.");
  }
  if (latest.id === current.id || Date.parse(latest.date_published) <= Date.parse(current.date_published)) {
    return { matched: true as const, installedVersion, update: null };
  }
  const file = await modrinthFile(current.project_id, software, version);
  if (file.versionId !== latest.id) throw new ModrinthError("The compatible update changed. Check again before updating.", 409);
  return { matched: true as const, installedVersion, update: file };
}

export async function downloadModrinth(file: ModrinthFile): Promise<Response> {
  const response = await fetch(file.url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(120000), redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Modrinth JAR download failed (HTTP ${response.status}).`);
  return response;
}

export function verifyModrinthFile(file: ModrinthFile): Transform {
  const hash = createHash("sha512");
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > file.size || size > limit) return callback(new Error("Modrinth JAR exceeded its expected size."));
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      if (size !== file.size || hash.digest("hex") !== file.sha512) return callback(new Error("Modrinth JAR checksum or size did not match."));
      callback();
    },
  });
}

export async function installModrinthJar(operations: {
  stage(): Promise<void>;
  state(): Promise<string>;
  stop(): Promise<void>;
  commit(): Promise<void>;
  cleanup(): Promise<void>;
  start(): Promise<void>;
}, completed = "The JAR was installed"): Promise<{ restarted: boolean }> {
  let stopped = false;
  let committed = false;
  let failure: unknown;
  let restartFailure: unknown;
  try {
    await operations.stage();
    const state = await operations.state();
    if (!["active", "inactive", "failed"].includes(state)) throw new ModrinthError("Wait until the server finishes starting or stopping.", 409);
    if (state === "active") {
      stopped = true;
      await operations.stop();
    }
    if (!["inactive", "failed"].includes(await operations.state())) throw new ModrinthError("The server did not stop; the JAR was not installed.", 409);
    await operations.commit();
    committed = true;
  } catch (error) { failure = error; }
  finally {
    try { await operations.cleanup(); }
    catch (error) {
      console.error("Could not clean up Modrinth staging:", error);
      if (!failure) failure = error;
    }
    if (stopped) {
      try { await operations.start(); }
      catch (error) { restartFailure = error; }
    }
  }
  if (restartFailure) {
    console.error("Could not restart server after Modrinth installation:", restartFailure);
    if (failure) console.error("Modrinth installation also failed:", failure);
    throw new ModrinthError(committed ? `${completed}, but the server could not be restarted.` : "The operation failed and the server could not be restarted.", 502);
  }
  if (failure && committed) throw new ModrinthError(`${completed}, but cleanup failed. Check the server files before retrying.`, 502);
  if (failure) throw failure;
  return { restarted: stopped };
}
