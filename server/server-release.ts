import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, TransformCallback, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }

const userAgent = "Blockhost/0.1 (https://github.com/Chris-Datacom/Minecraft-Server-Dashboard)";
const versionPattern = /^\d{1,4}(?:\.\d{1,4}){1,3}$/;
const metadataLimit = 2 * 1024 * 1024;
const jarLimit = 512_000_000;

export interface ServerRelease {
  software: "Paper" | "Purpur" | "Vanilla";
  minecraftVersion: string;
  build: string | null;
  javaMajor: number;
  url: string;
  size: number | null;
  hashAlgorithm: "sha1" | "sha256" | "md5";
  hash: string;
}

export class ServerJarVerifier extends Transform {
  private readonly publishedHash;
  private readonly strongHash = createHash("sha256");
  private bytes = 0;
  private completedHash: string | undefined;

  constructor(private readonly release: ServerRelease) {
    super();
    const lengths = { sha1: 40, sha256: 64, md5: 32 };
    if (!Object.prototype.hasOwnProperty.call(lengths, release.hashAlgorithm) ||
        !new RegExp(`^[a-f0-9]{${lengths[release.hashAlgorithm]}}$`).test(release.hash) ||
        (release.size !== null && (!Number.isSafeInteger(release.size) || release.size < 1 || release.size > jarLimit))) {
      throw new Error("Invalid server JAR verification metadata.");
    }
    this.publishedHash = createHash(release.hashAlgorithm);
  }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    this.bytes += chunk.length;
    if (this.bytes > jarLimit || (this.release.size !== null && this.bytes > this.release.size)) {
      callback(new Error("Server JAR exceeded its expected size.")); return;
    }
    this.publishedHash.update(chunk);
    this.strongHash.update(chunk);
    callback(null, chunk);
  }

  _flush(callback: TransformCallback) {
    if (this.bytes === 0 || (this.release.size !== null && this.bytes !== this.release.size) ||
        this.publishedHash.digest("hex") !== this.release.hash) {
      callback(new Error("Server JAR size or published checksum did not match.")); return;
    }
    this.completedHash = this.strongHash.digest("hex");
    callback();
  }

  get sha256(): string {
    if (!this.completedHash) throw new Error("Server JAR verification has not completed.");
    return this.completedHash;
  }
}

function exactUrl(value: unknown, hostname: string, pathname: string): string {
  if (typeof value !== "string") throw new Error("Release metadata contains an invalid URL.");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Release metadata contains an invalid URL."); }
  if (url.protocol !== "https:" || url.hostname !== hostname || url.port || url.username || url.password ||
      url.pathname !== pathname || url.search || url.hash) throw new Error("Release metadata contains an unexpected URL.");
  return url.toString();
}

async function metadata(url: string, expectedSha1?: string): Promise<unknown> {
  const response = await fetch(url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(15000), redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Release metadata request failed (HTTP ${response.status}).`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > metadataLimit) throw new Error("Release metadata exceeded its size limit.");
    chunks.push(data);
  }
  const data = Buffer.concat(chunks);
  if (expectedSha1 && createHash("sha1").update(data).digest("hex") !== expectedSha1) {
    throw new Error("Minecraft version metadata checksum did not match.");
  }
  try { return JSON.parse(data.toString("utf8")); }
  catch { throw new Error("Release metadata is not valid JSON."); }
}

function fileSize(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > jarLimit) {
    throw new Error("Release metadata contains an invalid JAR size.");
  }
  return Number(value);
}

async function minecraftRelease(version: string) {
  const manifest = await metadata("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
  if (!object(manifest) || !Array.isArray(manifest.versions)) throw new Error("Invalid Minecraft release manifest.");
  const matches = manifest.versions.filter((entry: unknown) => object(entry) && entry.id === version && entry.type === "release");
  const entry: unknown = matches[0];
  if (matches.length !== 1 || !object(entry) || typeof entry.sha1 !== "string" || !/^[a-f0-9]{40}$/.test(entry.sha1)) {
    throw new Error("The requested Minecraft release was not found or is ambiguous.");
  }
  const url = exactUrl(entry.url, "piston-meta.mojang.com", `/v1/packages/${entry.sha1}/${version}.json`);
  const release = await metadata(url, entry.sha1);
  if (!object(release) || release.id !== version || release.type !== "release" || !object(release.javaVersion) ||
      !Number.isSafeInteger(release.javaVersion.majorVersion) || Number(release.javaVersion.majorVersion) < 1 ||
      Number(release.javaVersion.majorVersion) > 99 || !object(release.downloads) || !object(release.downloads.server)) {
    throw new Error("Invalid Minecraft version metadata.");
  }
  const server = release.downloads.server;
  if (typeof server.sha1 !== "string" || !/^[a-f0-9]{40}$/.test(server.sha1)) throw new Error("Invalid Minecraft server checksum.");
  return {
    javaMajor: Number(release.javaVersion.majorVersion), hash: server.sha1, size: fileSize(server.size),
    url: exactUrl(server.url, "piston-data.mojang.com", `/v1/objects/${server.sha1}/server.jar`),
  };
}

export async function resolveServerRelease(software: ServerRelease["software"], version: string): Promise<ServerRelease> {
  if (!versionPattern.test(version)) throw new Error("Choose a valid Minecraft release version.");
  if (!["Paper", "Purpur", "Vanilla"].includes(software)) throw new Error("Unsupported server release source.");
  const minecraft = await minecraftRelease(version);
  if (software === "Vanilla") return {
    software, minecraftVersion: version, build: null, javaMajor: minecraft.javaMajor,
    url: minecraft.url, size: minecraft.size, hashAlgorithm: "sha1", hash: minecraft.hash,
  };
  if (software === "Paper") {
    const builds = await metadata(`https://fill.papermc.io/v3/projects/paper/versions/${version}/builds`);
    if (!Array.isArray(builds)) throw new Error("Invalid Paper build metadata.");
    const stable = builds.filter((item: unknown) => object(item) && item.channel === "STABLE");
    if (!stable.length || stable.some((item: JsonObject) => !Number.isSafeInteger(item.id) || Number(item.id) < 1)) {
      throw new Error("No valid stable Paper build is available for this release.");
    }
    stable.sort((a: JsonObject, b: JsonObject) => Number(b.id) - Number(a.id));
    const selected: unknown = stable[0];
    if (!object(selected) || !object(selected.downloads) || !object(selected.downloads["server:default"])) {
      throw new Error("Invalid Paper download metadata.");
    }
    const download = selected.downloads["server:default"], build = String(selected.id);
    if (!object(download.checksums) || typeof download.checksums.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(download.checksums.sha256) || download.name !== `paper-${version}-${build}.jar`) {
      throw new Error("Invalid Paper download metadata.");
    }
    const hash = download.checksums.sha256;
    return { software, minecraftVersion: version, build, javaMajor: minecraft.javaMajor, hashAlgorithm: "sha256", hash,
      size: fileSize(download.size),
      url: exactUrl(download.url, "fill-data.papermc.io", `/v1/objects/${hash}/paper-${version}-${build}.jar`) };
  }
  const result = await metadata(`https://api.purpurmc.org/v2/purpur/${version}/latest`);
  if (!object(result) || result.project !== "purpur" || result.version !== version || result.result !== "SUCCESS" ||
      typeof result.build !== "string" || !/^[1-9]\d{0,9}$/.test(result.build) ||
      typeof result.md5 !== "string" || !/^[a-f0-9]{32}$/.test(result.md5)) {
    throw new Error("Invalid Purpur build metadata.");
  }
  return { software, minecraftVersion: version, build: result.build, javaMajor: minecraft.javaMajor,
    url: `https://api.purpurmc.org/v2/purpur/${version}/${result.build}/download`,
    size: null, hashAlgorithm: "md5", hash: result.md5 };
}

export async function stageServerRelease(release: ServerRelease, filename: string): Promise<string> {
  if (!path.isAbsolute(filename) || !versionPattern.test(release.minecraftVersion)) throw new Error("Invalid server JAR staging target.");
  if (release.software === "Vanilla" && release.hashAlgorithm === "sha1" && release.build === null && /^[a-f0-9]{40}$/.test(release.hash)) {
    exactUrl(release.url, "piston-data.mojang.com", `/v1/objects/${release.hash}/server.jar`);
  } else if (release.software === "Paper" && release.hashAlgorithm === "sha256" &&
      typeof release.build === "string" && /^[1-9]\d*$/.test(release.build) &&
      Number.isSafeInteger(Number(release.build)) && /^[a-f0-9]{64}$/.test(release.hash)) {
    exactUrl(release.url, "fill-data.papermc.io",
      `/v1/objects/${release.hash}/paper-${release.minecraftVersion}-${release.build}.jar`);
  } else if (release.software === "Purpur" && release.hashAlgorithm === "md5" &&
      typeof release.build === "string" && /^[1-9]\d{0,9}$/.test(release.build) && /^[a-f0-9]{32}$/.test(release.hash)) {
    exactUrl(release.url, "api.purpurmc.org", `/v2/purpur/${release.minecraftVersion}/${release.build}/download`);
  } else throw new Error("Invalid server release download identity.");

  const verifier = new ServerJarVerifier(release);
  const file = await open(filename, "wx", 0o600);
  let closed = false;
  try {
    const response = await fetch(release.url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(300000), redirect: "error" });
    if (!response.ok || !response.body) throw new Error(`Server JAR download failed (HTTP ${response.status}).`);
    const body = response.body;
    const chunks = async function* () { for await (const chunk of body) yield Buffer.from(chunk); };
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        file.writeFile(chunk).then(() => callback(), callback);
      },
    });
    await pipeline(Readable.from(chunks()), verifier, output);
    await file.sync();
    await file.close();
    closed = true;
    const directory = await open(path.dirname(filename), "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return verifier.sha256;
  } catch (error) {
    try {
      if (!closed) await file.close();
      await unlink(filename);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Server JAR staging failed and its temporary file could not be removed.");
    }
    throw error;
  }
}
