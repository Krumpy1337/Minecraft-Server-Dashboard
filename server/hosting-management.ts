import { createHash, randomBytes, randomUUID } from "node:crypto";
import { close as closeFile, open as openFile, readFileSync, write as writeFileChunk } from "node:fs";
import { unlink } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Request, RequestHandler, Router } from "express";
import * as crc32 from "crc-32";
import { Pool, PoolClient } from "pg";
import { Client, FileEntryWithStats, SFTPWrapper, Stats, utils } from "ssh2";
import * as yauzl from "yauzl";
import { executeConsole, executeRestrictedSsh, HostedServer, sshOptions } from "./hosted-servers";
import { minecraftStatus } from "./minecraft-status";
import { HostedServerBusy, requireNoPendingModrinthRestart, withHostedMutation } from "./hosted-mutation-lock";
import { recoverModrinthRestarts } from "./modrinth-recovery";
import { downloadModrinth, installModrinthJar, modrinthFile, modrinthLoaders, modrinthUpdate, ModrinthError, searchModrinth, verifyModrinthFile } from "./modrinth";
import { inspectZipEntries, zipArchiveLimit } from "./zip";

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const uploadLimit = 90 * 1024 * 1024;
const zipUploadLimit = zipArchiveLimit;
const zipChunkLimit = 16_000_000;
const zipUploadBudget = 4 * 1024 * 1024 * 1024;
const editLimit = 256 * 1024;
export function uploadCounter(editing: boolean, zip = false): Transform {
  const limit = editing ? editLimit : zip ? zipUploadLimit : uploadLimit;
  let bytes = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > limit ? new HttpError(413, "Upload exceeded its size limit.") : null, chunk);
  } });
}
export function playerStatusTarget(server: HostedServer): { host: string; port: number } {
  if (server.direct_port != null) {
    if (!Number.isInteger(server.direct_port) || server.direct_port < 60000 || server.direct_port > 61000) {
      throw new Error("Invalid direct gateway port.");
    }
    return { host: "10.0.0.17", port: server.direct_port };
  }
  const host = process.env.VELOCITY_STATUS_HOST;
  const port = Number(process.env.VELOCITY_STATUS_PORT || 37001);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Velocity status connection is not configured.");
  return { host, port };
}
export function filePath(value: unknown): string {
  if (value === undefined || value === "" || value === "/") return "/";
  if (typeof value !== "string" || value.length > 1024 || /[\\\x00-\x1f\x7f]/.test(value) ||
      value.split("/").some((part) => part === "." || part === "..")) throw new HttpError(400, "Invalid server file path.");
  return "/" + value.split("/").filter(Boolean).join("/");
}
export function clientIp(req: Request): string {
  let ip = req.socket.remoteAddress;
  if (process.env.SFTP_TRUST_CLOUDFLARE === "true") {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "")) throw new HttpError(403, "Use the configured website tunnel.");
    ip = req.get("CF-Connecting-IP");
  }
  if (!ip || ip.includes("%")) throw new HttpError(403, "Could not verify the website connection's IP address.");
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  if (!isIP(ip)) throw new HttpError(403, "Could not verify the website connection's IP address.");
  return isIP(ip) === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
}
export function publicKeys(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 5) throw new HttpError(400, "Supply up to five Ed25519 public keys.");
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length > 512 || /[\x00-\x1f\x7f]/.test(item.trim()) || !/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(item.trim())) throw new HttpError(400, "Use Ed25519 public keys, one per line. Never submit private keys.");
    const key = item.trim();
    const parsed = utils.parseKey(key);
    if (parsed instanceof Error || Array.isArray(parsed) || parsed.type !== "ssh-ed25519") throw new HttpError(400, "An SSH public key is invalid.");
    const identity = parsed.getPublicSSH().toString("base64");
    if (seen.has(identity)) throw new HttpError(400, "Duplicate SSH public key.");
    seen.add(identity);
    keys.push(key);
  }
  return keys;
}
function call<T>(invoke: (callback: (error: Error | undefined, result: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result)));
}
function action(invoke: (callback: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => invoke((error) => error ? reject(error) : resolve()));
}
export async function readDirectoryChunk(sftp: Pick<SFTPWrapper, "readdir">, handle: Buffer): Promise<FileEntryWithStats[] | false> {
  try { return await call<FileEntryWithStats[]>((callback) => sftp.readdir(handle, callback)); }
  catch (error) {
    if (object(error) && error.code === 1) return false;
    throw error;
  }
}
async function exists(sftp: SFTPWrapper, filename: string): Promise<Stats | undefined> {
  try { return await call<Stats>((callback) => sftp.lstat(filename, callback)); }
  catch (error) {
    if (object(error) && error.code === 2) return undefined;
    throw error;
  }
}
async function safePath(sftp: SFTPWrapper, filename: string, allowMissing = false): Promise<Stats | undefined> {
  let current = "";
  let result: Stats | undefined;
  const parts = filename.split("/").filter(Boolean);
  if (!parts.length) return call<Stats>((callback) => sftp.lstat("/", callback));
  for (let index = 0; index < parts.length; index++) {
    current += "/" + parts[index];
    result = await exists(sftp, current);
    if (!result && allowMissing && index === parts.length - 1) return undefined;
    if (!result) throw new HttpError(404, "Server file not found.");
    if (result.isSymbolicLink()) throw new HttpError(400, "Symbolic links cannot be accessed through the file manager.");
    if (index < parts.length - 1 && !result.isDirectory()) throw new HttpError(400, "The parent path is not a folder.");
  }
  return result;
}
async function readSmallFile(sftp: SFTPWrapper, filename: string): Promise<Buffer> {
  const stats = await safePath(sftp, filename);
  if (!stats?.isFile() || stats.size > editLimit) throw new HttpError(413, "Only regular text files up to 256 KiB can be edited.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of sftp.createReadStream(filename)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > editLimit) throw new HttpError(413, "The file grew beyond the editor limit.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
function revision(content: Buffer): string { return `"${createHash("sha256").update(content).digest("hex")}"`; }

export async function extractZip(sftp: SFTPWrapper, filename: string, conflict: unknown): Promise<string> {
  if (conflict !== "skip" && conflict !== "overwrite") throw new HttpError(400, "Choose whether to skip or overwrite matching files.");
  if (!/\.zip$/i.test(filename) || filename === "/" || !path.posix.basename(filename).slice(0, -4)) {
    throw new HttpError(400, "Select a ZIP archive with a non-empty name.");
  }
  const stats = await safePath(sftp, filename);
  if (!stats?.isFile()) throw new HttpError(400, "Select a regular ZIP file.");
  if (stats.size > zipUploadLimit) throw new HttpError(413, "ZIP archives must be at most 1 GiB.");
  const destination = "/";
  const destinationStats = await safePath(sftp, destination);
  if (!destinationStats?.isDirectory()) throw new HttpError(409, "The server root is not a folder.");

  const stagingDirectory = process.env.HOSTING_CUSTOM_JAR_DIR || tmpdir();
  if (!path.isAbsolute(stagingDirectory)) throw new Error("ZIP staging directory must be absolute.");
  const temporary = path.join(stagingDirectory, ".blockhost-unzip-" + randomUUID());
  const archive = await new Promise<number>((resolve, reject) =>
    openFile(temporary, "wx+", 0o600, (error, fd) => error ? reject(error) : resolve(fd)));
  let unlinked = false;
  let zip: yauzl.ZipFile | undefined;
  let modified = false;
  try {
    await unlink(temporary);
    unlinked = true;
    const writer = new Writable({ write(chunk: Buffer, _encoding, callback) {
      const write = (offset: number) => writeFileChunk(archive, chunk, offset, chunk.length - offset, null, (error, bytes) => {
        if (error) callback(error);
        else if (!bytes) callback(new Error("ZIP staging write made no progress."));
        else if (offset + bytes === chunk.length) callback();
        else write(offset + bytes);
      });
      write(0);
    } });
    await pipeline(sftp.createReadStream(filename), uploadCounter(false, true), writer);
    zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
      yauzl.fromFd(archive, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, value) =>
        error || !value ? reject(new HttpError(400, "Could not read the ZIP archive.")) : resolve(value)));
    const { entries, paths } = await inspectZipEntries(zip, "", (status, message) => new HttpError(status, message));
    if (conflict === "overwrite" && entries.some(item => !item.directory && "/" + item.name === path.posix.normalize(filename))) {
      throw new HttpError(409, "The archive contains its own path and cannot overwrite itself.");
    }
    const directories = [...paths.entries()].filter(([, type]) => type === "directory")
      .map(([name]) => name).sort((a, b) => a.split("/").length - b.split("/").length);
    for (const directory of directories) {
      const target = "/" + directory;
      const current = await safePath(sftp, target, true);
      if (current && !current.isDirectory()) throw new HttpError(409, "An extraction folder conflicts with an existing file.");
      if (!current) {
        await action(callback => sftp.mkdir(target, { mode: 0o770 }, callback));
        modified = true;
      }
    }
    for (const item of entries) {
      if (item.directory) continue;
      const target = "/" + item.name;
      const current = await safePath(sftp, target, true);
      if (current && !current.isFile()) throw new HttpError(409, "An extracted file conflicts with an existing folder or special file.");
      if (current && conflict === "skip") continue;
      const stream = await new Promise<Readable>((resolve, reject) =>
        zip!.openReadStream(item.entry, (error, value) => error || !value ? reject(error || new Error("Cannot read ZIP entry.")) : resolve(value)));
      let checksum = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) { checksum = crc32.buf(chunk, checksum); callback(null, chunk); },
        flush(callback) { callback((checksum >>> 0) === item.entry.crc32 ? undefined : new HttpError(400, "ZIP entry checksum does not match.")); },
      });
      const staged = path.posix.join(path.posix.dirname(target), ".blockhost-upload-" + randomUUID());
      let committed = false;
      let stagedCreated = false;
      try {
        const writer = sftp.createWriteStream(staged, { flags: "wx", mode: 0o660 });
        writer.once("open", () => { stagedCreated = true; });
        await pipeline(stream, verify, writer);
        const latest = await safePath(sftp, target, true);
        if (latest && !latest.isFile()) throw new HttpError(409, "An extracted file conflicts with an existing folder or special file.");
        if (!current && latest) throw new HttpError(409, "A file appeared during extraction. Check it before retrying.");
        await action(callback => sftp.rename(staged, target, callback));
        committed = true;
        modified = true;
      } finally {
        stream.destroy();
        if (!committed && stagedCreated) {
          try { if (await exists(sftp, staged)) await action(callback => sftp.unlink(staged, callback)); }
          catch (cleanupError) { console.error("Could not remove interrupted ZIP entry:", cleanupError instanceof Error ? cleanupError.message : "Unknown error"); }
        }
      }
    }
    return destination;
  } catch (error) {
    if (modified) {
      const message = error instanceof Error ? error.message : "Extraction failed.";
      throw new HttpError(error instanceof HttpError ? error.status : 502, `${message} Extraction may be incomplete; check the destination before retrying.`);
    }
    throw error;
  } finally {
    try {
      if (zip) await new Promise<void>((resolve, reject) => {
        zip!.once("close", resolve);
        zip!.once("error", reject);
        zip!.close();
      });
      else await action(callback => closeFile(archive, callback));
    }
    finally { if (!unlinked) await unlink(temporary); }
  }
}

function installedJar(value: unknown): { directory: string; filename: string; size: number; modified: number; path: string } {
  if (!object(value) || !["plugins", "mods"].includes(String(value.directory)) ||
      typeof value.filename !== "string" || value.filename.length > 255 || !/\.jar$/i.test(value.filename) ||
      /[\\/\x00-\x1f\x7f]/.test(value.filename) || !Number.isSafeInteger(value.size) || Number(value.size) < 0 ||
      !Number.isSafeInteger(value.modified) || Number(value.modified) < 0) throw new HttpError(400, "Invalid installed JAR.");
  const directory = String(value.directory);
  return { directory, filename: value.filename, size: Number(value.size), modified: Number(value.modified),
    path: `/${directory}/${value.filename}` };
}
async function checkInstalledJar(sftp: SFTPWrapper, jar: ReturnType<typeof installedJar>): Promise<void> {
  const stats = await safePath(sftp, jar.path);
  if (!stats?.isFile() || stats.size !== jar.size || stats.mtime !== jar.modified) {
    throw new HttpError(409, "The JAR changed. Refresh the installed list before trying again.");
  }
}
async function installedJarHash(sftp: SFTPWrapper, jar: ReturnType<typeof installedJar>): Promise<string> {
  await checkInstalledJar(sftp, jar);
  if (jar.size > 512_000_000) throw new HttpError(413, "This JAR exceeds the 512 MB verification limit. Manage it using SFTP.");
  const hash = createHash("sha512");
  let bytes = 0;
  for await (const chunk of sftp.createReadStream(jar.path)) {
    bytes += chunk.length;
    if (bytes > jar.size) throw new HttpError(409, "The JAR changed while reading it. Refresh and retry.");
    hash.update(chunk);
  }
  if (bytes !== jar.size) throw new HttpError(409, "The JAR changed while reading it. Refresh and retry.");
  await checkInstalledJar(sftp, jar);
  return hash.digest("hex");
}

export class SftpGateway {
  readonly host = process.env.SFTP_GATEWAY_HOST!;
  readonly publicHost = process.env.SFTP_GATEWAY_PUBLIC_HOST || "sftp.krumpy.xyz";
  readonly port = Number(process.env.SFTP_GATEWAY_PUBLIC_PORT || 2022);
  private readonly ca = readFileSync(process.env.SFTP_GATEWAY_CA_FILE!);
  private readonly apiUrl = new URL(process.env.SFTP_GATEWAY_API_URL!);
  constructor() {
    if (this.apiUrl.protocol !== "https:" || !isIP(this.host) || !Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error("Invalid SFTP gateway configuration.");
  }
  async request(method: string, suffix: string, body?: unknown, token?: string): Promise<unknown> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpsRequest(new URL("/api/v2" + suffix, this.apiUrl), {
        method, ca: this.ca, timeout: 10000,
        headers: {
          Authorization: token ? `Bearer ${token}` : `Basic ${Buffer.from(`${process.env.SFTP_GATEWAY_API_USER}:${process.env.SFTP_GATEWAY_API_PASSWORD}`).toString("base64")}`,
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        },
      }, (response) => {
        let text = "";
        response.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
          if (Buffer.byteLength(text) > 131072) response.destroy(new Error("Gateway API response is too large."));
        });
        response.on("error", reject);
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) return reject(new Error(`Gateway management request failed (HTTP ${response.statusCode}).`));
          try { resolve(text ? JSON.parse(text) : null); } catch { reject(new Error("Invalid gateway management response.")); }
        });
      });
      request.on("timeout", () => request.destroy(new Error("Gateway management request timed out.")));
      request.on("error", reject);
      request.end(payload);
    });
  }
  async token(): Promise<string> {
    const result = await this.request("GET", "/token");
    if (!object(result) || typeof result.access_token !== "string") throw new Error("Invalid gateway authentication response.");
    return result.access_token;
  }
  async user(server: HostedServer, token: string): Promise<JsonObject> {
    const result = await this.request("GET", "/users/" + encodeURIComponent(server.id), undefined, token);
    if (!object(result) || result.username !== server.id || (result.public_keys !== undefined && !Array.isArray(result.public_keys)) || !object(result.filters)) throw new Error("Invalid gateway user response.");
    return { ...result, public_keys: result.public_keys ?? [] };
  }
  async updateUser(server: HostedServer, user: JsonObject, ips: string[], keys: string[], token: string, disconnect: boolean): Promise<void> {
    const allowed = ips.map((ip) => ip + (isIP(ip) === 4 ? "/32" : "/128")).sort();
    await this.request("PUT", "/users/" + encodeURIComponent(server.id) + (disconnect ? "?disconnect=1" : ""), {
      ...user, additional_info: server.owner_discord_id, status: ips.length && keys.length ? 1 : 0, public_keys: keys,
      ...(object(user.filesystem) && object(user.filesystem.sftpconfig) ? {
        filesystem: { ...user.filesystem, sftpconfig: { ...user.filesystem.sftpconfig, private_key: { status: "Redacted" } } },
      } : {}),
      filters: { ...(object(user.filters) ? user.filters : {}), allowed_ip: allowed },
    }, token);
  }
  async synchronizeFirewall(grants: Array<{ ip: string; expiresAt: number }>): Promise<void> {
    const config = sshOptions(this.host, process.env.SFTP_GATEWAY_ACCESS_FINGERPRINT!,
      readFileSync(process.env.SFTP_GATEWAY_ACCESS_KEY_FILE!, "utf8"), "sftpaccess");
    const response: unknown = JSON.parse(await executeRestrictedSsh(config, "sync", JSON.stringify(grants)));
    if (!object(response) || response.synchronized !== true) throw new Error("Gateway did not confirm the IP access update.");
  }
  async open(server: HostedServer, key: string): Promise<{ client: Client; sftp: SFTPWrapper }> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      const timer = setTimeout(() => { client.end(); reject(new Error("File connection timed out.")); }, 15000);
      client.on("error", (error) => { clearTimeout(timer); client.end(); reject(error); });
      client.once("ready", () => client.sftp((error, sftp) => {
        clearTimeout(timer);
        if (error) { client.end(); reject(error); } else resolve({ client, sftp });
      }));
      try { client.connect(sshOptions(this.host, process.env.SFTP_GATEWAY_FINGERPRINT!, key, `web-${server.id}`, 2022)); }
      catch (error) { clearTimeout(timer); client.end(); reject(error); }
    });
  }
}

interface Grant { server_id: string; ip: string; expires_at: Date }
interface ModrinthServices {
  open(server: HostedServer, key: string): Promise<{ client: Client; sftp: SFTPWrapper }>;
  execute: typeof executeConsole;
}
export function createHostingManagement(database: Pool, decrypt: (value: string) => string, modrinthServices?: ModrinthServices, allowedHosts = new Set<string>()) {
  const names = ["HOST", "FINGERPRINT", "API_URL", "CA_FILE", "API_USER", "API_PASSWORD", "ACCESS_FINGERPRINT", "ACCESS_KEY_FILE"];
  const configured = names.some((name) => Boolean(process.env["SFTP_GATEWAY_" + name]));
  if (configured && names.some((name) => !process.env["SFTP_GATEWAY_" + name])) throw new Error("SFTP_GATEWAY configuration is incomplete.");
  const gateway = configured ? new SftpGateway() : undefined;
  const router = Router();
  const samples = new Map<string, { invocation: string; time: number; cpu: bigint }>();
  const lastMutation = new Map<string, { count: number; reset: number }>();
  const activeZipExtractions = new Set<string>();
  const requireGateway = () => {
    if (!gateway) throw new HttpError(503, "SFTP gateway is not configured.");
    return gateway;
  };
  const sessionHash = (session: string) => createHash("sha256").update(session).digest("hex");
  async function synchronize(client: PoolClient) {
    const target = requireGateway();
    await client.query(`DELETE FROM sftp_access_grants g WHERE expires_at <= NOW() OR NOT EXISTS (
      SELECT 1 FROM hosted_servers h WHERE h.id=g.server_id AND
      (h.owner_discord_id=g.owner_discord_id OR g.owner_discord_id=ANY($1::text[]))
    ) OR NOT EXISTS (
      SELECT 1 FROM "session" s WHERE s.expire > NOW()
      AND encode(sha256(convert_to(s.sid, 'UTF8')), 'hex')=g.session_hash
    ) OR EXISTS (SELECT 1 FROM server_deletions d WHERE d.server_id=g.server_id)`,
    [(process.env.DISCORD_ADMIN_USER_IDS || "").split(",").map((id) => id.trim()).filter(Boolean)]);
    const grants = (await client.query<Grant>("SELECT server_id, ip, expires_at FROM sftp_access_grants WHERE expires_at > NOW()")).rows;
    const servers = (await client.query<HostedServer>(`SELECT * FROM hosted_servers h
      WHERE NOT EXISTS(SELECT 1 FROM server_deletions d WHERE d.server_id=h.id) ORDER BY id`)).rows;
    const token = await target.token();
    for (const server of servers) {
      const user = await target.user(server, token);
      const ips = [...new Set(grants.filter((grant) => grant.server_id === server.id).map((grant) => grant.ip))].sort();
      const allowed = ips.map((ip) => ip + (isIP(ip) === 4 ? "/32" : "/128"));
      const filters = object(user.filters) ? user.filters : {};
      const old = Array.isArray(filters.allowed_ip) ? filters.allowed_ip.filter((ip): ip is string => typeof ip === "string").sort() : [];
      const ownerChanged = user.additional_info !== server.owner_discord_id;
      const keys = ownerChanged ? [] : publicKeys(user.public_keys);
      const enabled = ips.length && keys.length ? 1 : 0;
      if (ownerChanged || JSON.stringify(allowed) !== JSON.stringify(old) || user.status !== enabled) {
        await target.updateUser(server, user, ips, keys, token, ownerChanged || old.some((ip) => !allowed.includes(ip)) || enabled === 0);
      }
    }
    await target.synchronizeFirewall(grants.map((grant) => ({ ip: grant.ip, expiresAt: grant.expires_at.getTime() })));
  }
  async function accessTransaction(change?: (client: PoolClient) => Promise<void>) {
    let client: PoolClient | undefined;
    try {
      client = await database.connect();
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(41927)");
      if (change) await change(client);
      await synchronize(client);
      await client.query("COMMIT");
    } catch (error) {
      if (client) {
        try { await client.query("ROLLBACK"); }
        catch (rollbackError) { console.error("Could not roll back SFTP access state:", rollbackError instanceof Error ? rollbackError.message : "Unknown error"); }
      }
      if (gateway) {
        try { await gateway.synchronizeFirewall([]); }
        catch (firewallError) { console.error("Could not fail-close the SFTP firewall:", firewallError instanceof Error ? firewallError.message : "Unknown error"); }
      }
      throw error;
    } finally { client?.release(); }
  }
  const guard: RequestHandler = (req, res, next) => {
    const origin = req.get("Origin");
    if (req.get("X-Blockhost-Request") !== "console" || (origin && origin !== `${req.protocol}://${req.get("host")}`) ||
        !(req.is("application/json") || (req.method === "PUT" && req.is("application/octet-stream")))) {
      res.status(403).json({ error: "A same-origin management request is required." }); return;
    }
    const now = Date.now();
    for (const [key, value] of lastMutation) if (value.reset <= now) lastMutation.delete(key);
    const chunk = req.method === "PUT" && req.path.startsWith("/files/uploads/");
    const key = `${req.user!.id}:${res.locals.hostedServer.id}${chunk ? ":zip-chunks" : ""}`;
    const value = lastMutation.get(key) || { count: 0, reset: now + 10000 };
    if (value.count >= (chunk ? 100 : 20)) { res.setHeader("Retry-After", "10"); res.status(429).json({ error: "Too many operations. Wait ten seconds." }); return; }
    value.count++;
    lastMutation.set(key, value);
    next();
  };
  const route = (handler: (req: Request, server: HostedServer) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    try {
      const result = await handler(req, res.locals.hostedServer);
      if (!res.headersSent) res.json(result);
    } catch (error) {
      if (error instanceof HttpError || error instanceof ModrinthError) { res.status(error.status).json({ error: error.message }); return; }
      if (error instanceof HostedServerBusy) { res.status(409).json({ error: error.message }); return; }
      next(error);
    }
  };
  router.get("/modrinth", route(async (req, server) => {
    if (req.query.query !== undefined && typeof req.query.query !== "string") throw new HttpError(400, "Invalid search query.");
    if (req.query.page !== undefined && (typeof req.query.page !== "string" || !/^[1-9][0-9]*$/.test(req.query.page))) {
      throw new HttpError(400, "Invalid Modrinth results page.");
    }
    try { return await searchModrinth(server.software, server.version, req.query.query || "", Number(req.query.page || 1)); }
    catch (error) {
      if (error instanceof ModrinthError) throw error;
      console.error("Modrinth search failed:", error instanceof Error ? error.message : "Unknown error");
      throw new HttpError(502, "Could not search Modrinth. Try again later.");
    }
  }));
  async function withJarConnection<T>(server: HostedServer, work: (sftp: SFTPWrapper, key: string) => Promise<T>): Promise<T> {
    const key = decrypt(server.encrypted_ssh_key);
    const connection = await (modrinthServices ? modrinthServices.open(server, key) : requireGateway().open(server, key));
    const timer = setTimeout(() => connection.client.destroy(), 300000);
    timer.unref();
    try { return await work(connection.sftp, key); }
    finally { clearTimeout(timer); connection.sftp.end(); connection.client.end(); }
  }
  router.get("/modrinth/installed", route(async (_req, server) => withJarConnection(server, async sftp => {
    const jars: Array<{ directory: string; filename: string; size: number; modified: number }> = [];
    for (const directory of ["plugins", "mods"]) {
      const stats = await safePath(sftp, `/${directory}`, true);
      if (!stats) continue;
      if (!stats.isDirectory()) throw new HttpError(409, `The ${directory} path is not a folder.`);
      const handle = await call<Buffer>(callback => sftp.opendir(`/${directory}`, callback));
      try {
        let count = 0;
        while (true) {
          const entries = await readDirectoryChunk(sftp, handle);
          if (!entries) break;
          for (const entry of entries) {
            if (++count > 1000) throw new HttpError(413, `The ${directory} folder exceeds the 1000-entry limit.`);
            if (entry.attrs.isFile() && /\.jar$/i.test(entry.filename) && !entry.filename.startsWith(".blockhost-upload-")) {
              jars.push({ directory, filename: entry.filename, size: entry.attrs.size, modified: entry.attrs.mtime });
            }
          }
        }
      } finally { await action(callback => sftp.close(handle, callback)); }
    }
    jars.sort((a, b) => a.filename.localeCompare(b.filename));
    return { jars };
  })));
  router.post("/modrinth/check", guard, route(async (req, server) => {
    const jar = installedJar(req.body);
    return withJarConnection(server, async sftp => {
      const hash = await installedJarHash(sftp, jar);
      const result = await modrinthUpdate(hash, server.software, server.version);
      return result.matched ? { matched: true, hash, installedVersion: result.installedVersion,
        updateVersion: result.update?.version ?? null, updateHash: result.update?.sha512 ?? null } : { matched: false, hash };
    });
  }));
  router.post("/modrinth/manage", guard, route(async (req, server) => {
    const jar = installedJar(req.body);
    const operation = req.body?.operation;
    if (!["update", "remove"].includes(operation) || (operation === "update" &&
        (typeof req.body.hash !== "string" || !/^[a-f0-9]{128}$/.test(req.body.hash) ||
         typeof req.body.updateHash !== "string" || !/^[a-f0-9]{128}$/.test(req.body.updateHash)))) {
      throw new HttpError(400, "Invalid JAR operation.");
    }
    return withHostedMutation(server.id, async client => {
      await requireNoPendingModrinthRestart(client, server.id);
      if ((await client.query("SELECT 1 FROM server_deletions WHERE server_id=$1", [server.id])).rows.length) {
        throw new HttpError(409, "This server is being deleted.");
      }
      return withJarConnection(server, async (sftp, key) => {
        const execute = modrinthServices?.execute ?? executeConsole;
        const temporary = `/${jar.directory}/.blockhost-upload-${randomUUID()}`;
        let staged = false, committed = false, restartRecorded = false, originalHash = "";
        let updateVersion = "";
        const result = await installModrinthJar({
          async stage() {
            originalHash = await installedJarHash(sftp, jar);
            if (operation === "update") {
              if (originalHash !== req.body.hash) throw new HttpError(409, "The JAR changed. Check for updates again.");
              const found = await modrinthUpdate(originalHash, server.software, server.version);
              if (!found.matched || !found.update) throw new HttpError(409, "No newer compatible update is available. Check again.");
              if (found.update.sha512 !== req.body.updateHash) throw new HttpError(409, "The available update changed. Check again before updating.");
              updateVersion = found.update.version;
              const download = await downloadModrinth(found.update);
              if (!download.body) throw new HttpError(502, "The Modrinth download was empty.");
              const body = download.body;
              const chunks = async function* () { for await (const chunk of body) yield Buffer.from(chunk); };
              const target = sftp.createWriteStream(temporary, { flags: "wx", mode: 0o660 });
              target.once("open", () => { staged = true; });
              await pipeline(Readable.from(chunks()), verifyModrinthFile(found.update), target);
            }
          },
          async state() { return (await execute(server, key, "status")).trim(); },
          async stop() {
            await client.query("INSERT INTO modrinth_restart_pending(server_id) VALUES($1)", [server.id]);
            restartRecorded = true;
            await execute(server, key, "stop");
          },
          async commit() {
            if (await installedJarHash(sftp, jar) !== originalHash) throw new HttpError(409, "The JAR changed during the operation. Refresh and retry.");
            if (operation === "update") await action(callback => sftp.rename(temporary, jar.path, callback));
            else await action(callback => sftp.unlink(jar.path, callback));
            committed = true;
          },
          async cleanup() {
            if (staged && !committed && await exists(sftp, temporary)) await action(callback => sftp.unlink(temporary, callback));
          },
          async start() {
            if (!restartRecorded) return;
            await execute(server, key, "start");
            await client.query("DELETE FROM modrinth_restart_pending WHERE server_id=$1", [server.id]);
          },
        }, operation === "update" ? "The JAR was updated" : "The JAR was removed");
        console.info("Installed JAR managed:", { serverId: server.id, actorId: req.user!.id, operation, directory: jar.directory });
        return { operation, version: updateVersion || null, ...result };
      });
    }, database);
  }));
  router.post("/modrinth/install", guard, route(async (req, server) => {
    if (typeof req.body?.projectId !== "string") throw new HttpError(400, "Select a Modrinth project.");
    return withHostedMutation(server.id, async (client) => {
      await requireNoPendingModrinthRestart(client, server.id);
      if ((await client.query("SELECT 1 FROM server_deletions WHERE server_id=$1", [server.id])).rows.length) {
        throw new HttpError(409, "This server is being deleted.");
      }
      const file = await modrinthFile(req.body.projectId, server.software, server.version);
      const directory = modrinthLoaders(server.software).some((loader) => ["paper", "spigot", "bukkit"].includes(loader)) ? "/plugins" : "/mods";
      const filename = path.posix.join(directory, file.filename);
      const temporary = path.posix.join(directory, ".blockhost-upload-" + randomUUID());
      const key = decrypt(server.encrypted_ssh_key);
      const connection = await (modrinthServices ? modrinthServices.open(server, key) : requireGateway().open(server, key));
      const execute = modrinthServices?.execute ?? executeConsole;
      const timer = setTimeout(() => {
        console.error("Modrinth file transfer exceeded its deadline:", server.id);
        connection.client.destroy();
      }, 300000);
      timer.unref();
      let staged = false;
      let committed = false;
      let restartRecorded = false;
      const result = await installModrinthJar({
        async stage() {
          const stats = await safePath(connection.sftp, directory, true);
          if (!stats) await action((callback) => connection.sftp.mkdir(directory, { mode: 0o770 }, callback));
          else if (!stats.isDirectory()) throw new HttpError(409, "The plugin or mod directory is not a folder.");
          if (await safePath(connection.sftp, filename, true)) throw new HttpError(409, "That JAR already exists. Remove it manually before installing.");
          const download = await downloadModrinth(file);
          if (!download.body) throw new HttpError(502, "The Modrinth download was empty.");
          const body = download.body;
          const chunks = async function* () { for await (const chunk of body) yield Buffer.from(chunk); };
          const target = connection.sftp.createWriteStream(temporary, { flags: "wx", mode: 0o660 });
          target.once("open", () => { staged = true; });
          await pipeline(Readable.from(chunks()), verifyModrinthFile(file), target);
        },
        async state() { return (await execute(server, key, "status")).trim(); },
        async stop() {
          await client.query("INSERT INTO modrinth_restart_pending(server_id) VALUES($1)", [server.id]);
          restartRecorded = true;
          await execute(server, key, "stop");
        },
        async commit() {
          if (await safePath(connection.sftp, filename, true)) throw new HttpError(409, "That JAR appeared during installation; it was not overwritten.");
          await action((callback) => connection.sftp.rename(temporary, filename, callback));
          committed = true;
        },
        async cleanup() {
          try {
            if (staged && !committed && await exists(connection.sftp, temporary)) await action((callback) => connection.sftp.unlink(temporary, callback));
          } finally { clearTimeout(timer); connection.sftp.end(); connection.client.end(); }
        },
        async start() {
          if (!restartRecorded) return;
          await execute(server, key, "start");
          await client.query("DELETE FROM modrinth_restart_pending WHERE server_id=$1", [server.id]);
        },
      });
      console.info("Modrinth JAR installed:", { serverId: server.id, actorId: req.user!.id, projectId: req.body.projectId });
      return { installed: true, filename: file.filename, version: file.version, ...result };
    }, database);
  }));
  router.get("/metrics", route(async (_req, server) => {
    const metrics: unknown = JSON.parse(await executeConsole(server, decrypt(server.encrypted_ssh_key), "metrics"));
    if (!object(metrics) || typeof metrics.invocation !== "string" || typeof metrics.sampledAtMs !== "number" ||
        typeof metrics.cpuUsageNs !== "string" || !/^\d+$/.test(metrics.cpuUsageNs) ||
        typeof metrics.memoryBytes !== "number" || typeof metrics.uptimeSeconds !== "number" || !object(metrics.disk) ||
        !["totalBytes", "usedBytes", "availableBytes"].every((key) => typeof (metrics.disk as JsonObject)[key] === "number")) throw new Error("Invalid server telemetry response.");
    const previous = samples.get(server.id);
    const cpu = BigInt(metrics.cpuUsageNs);
    let cpuPercent: number | null = metrics.state === "active" ? null : 0;
    if (previous && previous.invocation === metrics.invocation && metrics.sampledAtMs > previous.time && cpu >= previous.cpu) {
      cpuPercent = Math.min(100, Math.max(0, Number(cpu - previous.cpu) / ((metrics.sampledAtMs - previous.time) * 1000000) / server.vcpus * 100));
    }
    samples.set(server.id, { invocation: metrics.invocation, time: metrics.sampledAtMs, cpu });
    let players: { online: number; max: number } | null = null;
    let playersError: string | null = null;
    if (metrics.state === "active") {
      try {
        const target = playerStatusTarget(server);
        players = await minecraftStatus(target.host, target.port, server.address);
      }
      catch (error) {
        console.error("Minecraft player status failed:", server.id, error instanceof Error ? error.message : "Unknown error");
        playersError = error instanceof Error && error.message === "Velocity status connection is not configured." ?
          error.message : "Player status is temporarily unavailable.";
      }
    }
    return { ...metrics, cpuUsageNs: undefined, sampledAtMs: undefined, invocation: undefined, cpuPercent, players, playersError };
  }));
  router.get("/settings", route(async (_req, server) => JSON.parse(await executeConsole(server, decrypt(server.encrypted_ssh_key), "settings-get"))));
  router.post("/settings", guard, route(async (req, server) => {
    if (!object(req.body) || !object(req.body.settings) || typeof req.body.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(req.body.expectedSha256)) throw new HttpError(400, "Supply settings and their current revision.");
    const current: unknown = JSON.parse(await executeConsole(server, decrypt(server.encrypted_ssh_key), "settings-get"));
    if (!object(current) || !["inactive", "failed"].includes(String(current.state))) throw new HttpError(409, "Stop Minecraft before saving settings.");
    if (current.sha256 !== req.body.expectedSha256) throw new HttpError(409, "Settings changed. Reload before saving.");
    const result: unknown = JSON.parse(await executeConsole(server, decrypt(server.encrypted_ssh_key), "settings-set", JSON.stringify(req.body)));
    console.info("Hosted settings updated:", { serverId: server.id, actorId: req.user!.id });
    return result;
  }));
  router.get("/sftp", route(async (req, server) => {
    const target = requireGateway();
    const token = await target.token();
    const user = await target.user(server, token);
    const grant = (await database.query<Grant>("SELECT server_id, ip, expires_at FROM sftp_access_grants WHERE server_id=$1 AND session_hash=$2 AND expires_at>NOW()", [server.id, sessionHash(req.sessionID)])).rows[0];
    const ip = clientIp(req);
    return { host: target.publicHost, port: target.port, hostKeyFingerprint: "SHA256:" + process.env.SFTP_GATEWAY_FINGERPRINT,
      username: server.id, publicKeys: user.additional_info === server.owner_discord_id ? publicKeys(user.public_keys) : [], ip,
      expiresAt: grant?.ip === ip ? grant.expires_at.toISOString() : null };
  }));
  router.post("/sftp/keys", guard, route(async (req, server) => {
    const keys = publicKeys(req.body?.publicKeys);
    await accessTransaction(async (client) => {
      const target = requireGateway();
      const token = await target.token();
      const user = await target.user(server, token);
      const rows = (await client.query<Grant>("SELECT server_id,ip,expires_at FROM sftp_access_grants WHERE server_id=$1 AND expires_at>NOW()", [server.id])).rows;
      await target.updateUser(server, user, [...new Set(rows.map((grant) => grant.ip))], keys, token, true);
    });
    console.info("Hosted SFTP keys updated:", { serverId: server.id, actorId: req.user!.id, count: keys.length });
    return { updated: true };
  }));
  router.post("/sftp/access", guard, route(async (req, server) => {
    if (req.body?.enabled !== true && req.body?.enabled !== false) throw new HttpError(400, "Specify whether SFTP access is enabled.");
    const ip = clientIp(req);
    const expiresAt = new Date(Date.now() + 3600000);
    let renewalMissing = false;
    await accessTransaction(async (client) => {
      if (req.body.enabled && req.body.renew === true) {
        const result = await client.query(`UPDATE sftp_access_grants SET expires_at=$1
          WHERE server_id=$2 AND session_hash=$3 AND ip=$4 AND expires_at>NOW() RETURNING server_id`,
        [expiresAt, server.id, sessionHash(req.sessionID), ip]);
        renewalMissing = result.rows.length === 0;
      } else if (req.body.enabled) {
        await client.query(`INSERT INTO sftp_access_grants (server_id,session_hash,owner_discord_id,ip,expires_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (server_id,session_hash)
          DO UPDATE SET ip=EXCLUDED.ip,expires_at=EXCLUDED.expires_at`, [server.id, sessionHash(req.sessionID), req.user!.id, ip, expiresAt]);
      } else await client.query("DELETE FROM sftp_access_grants WHERE server_id=$1 AND session_hash=$2", [server.id, sessionHash(req.sessionID)]);
    });
    if (renewalMissing) throw new HttpError(409, "SFTP access expired, was revoked, or your IP changed. Enable access again.");
    console.info("Hosted SFTP access changed:", { serverId: server.id, actorId: req.user!.id, enabled: req.body.enabled });
    return { ip, expiresAt: req.body.enabled ? expiresAt.toISOString() : null };
  }));

  interface ZipUpload {
    id: string; server_id: string; owner_id: string; session_hash: string; destination: string;
    size: string; offset_bytes: string; overwrite_existing: boolean;
  }
  const zipId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const zipStage = (upload: ZipUpload) => path.posix.join(path.posix.dirname(upload.destination), ".blockhost-upload-" + upload.id);
  const stagedStats = async (sftp: SFTPWrapper, filename: string) => {
    try { return await safePath(sftp, filename, true); }
    catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw error;
    }
  };

  router.post("/files/uploads", guard, route(async (req, server) => {
    const destination = filePath(req.body?.path);
    const size: unknown = req.body?.size;
    if (destination === "/" || !/\.zip$/i.test(destination) || typeof req.body?.requestId !== "string" ||
        !zipId.test(req.body.requestId) || !Number.isSafeInteger(size) ||
        Number(size) < 1 || Number(size) > zipUploadLimit || typeof req.body?.overwrite !== "boolean") {
      throw new HttpError(400, "Provide a ZIP file of at most 1 GiB and an overwrite choice.");
    }
    const client = await database.connect();
    let connection: { client: Client; sftp: SFTPWrapper } | undefined;
    const timer = setTimeout(() => connection?.client.destroy(), 120000);
    timer.unref();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["hosted-zip-upload-budget"]);
      const existing = (await client.query<ZipUpload>("SELECT * FROM hosted_zip_uploads WHERE request_id=$1", [req.body.requestId])).rows[0];
      if (existing) {
        if (existing.server_id !== server.id || existing.owner_id !== req.user!.id || existing.session_hash !== sessionHash(req.sessionID) ||
            existing.destination !== destination || Number(existing.size) !== Number(size) || (existing.overwrite_existing && !req.body.overwrite)) {
          throw new HttpError(409, "ZIP upload request ID is already in use.");
        }
        await client.query("COMMIT");
        return { id: existing.id, offset: Number(existing.offset_bytes) };
      }
      const used = Number((await client.query<{ bytes: string }>("SELECT COALESCE(SUM(size),0)::text AS bytes FROM hosted_zip_uploads")).rows[0].bytes);
      if (!Number.isSafeInteger(used) || used + Number(size) > zipUploadBudget) throw new HttpError(503, "ZIP upload staging is full. Try again later.");
      if ((await client.query("SELECT 1 FROM hosted_zip_uploads WHERE server_id=$1 AND destination=$2", [server.id, destination])).rows.length) {
        throw new HttpError(409, "An upload to this path is already in progress.");
      }
      connection = await requireGateway().open(server, decrypt(server.encrypted_ssh_key));
      const current = await safePath(connection.sftp, destination, true);
      if (current && !current.isFile()) throw new HttpError(400, "Cannot overwrite a folder or special file.");
      if (current && !req.body.overwrite) throw new HttpError(409, "The file already exists. Confirm overwrite first.");
      const id = randomUUID();
      await client.query(`INSERT INTO hosted_zip_uploads
        (id,request_id,server_id,owner_id,session_hash,destination,size,overwrite_existing) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, req.body.requestId, server.id, req.user!.id, sessionHash(req.sessionID), destination, size, Boolean(current)]);
      await client.query("COMMIT");
      return { id, offset: 0 };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("ZIP upload reservation rollback failed:", rollbackError); }
      throw error;
    } finally { clearTimeout(timer); connection?.sftp.end(); connection?.client.end(); client.release(); }
  }));

  router.put("/files/uploads/:uploadId", guard, route(async (req, server) => {
    const id = req.params.uploadId, offsetText = req.query.offset, lengthText = req.get("Content-Length");
    if (!zipId.test(id) || typeof offsetText !== "string" || !/^(?:0|[1-9]\d*)$/.test(offsetText) ||
        !lengthText || !/^[1-9]\d*$/.test(lengthText)) throw new HttpError(400, "Provide a valid ZIP chunk and offset.");
    const offset = Number(offsetText), length = Number(lengthText);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length > zipChunkLimit) throw new HttpError(400, "Invalid ZIP chunk size.");
    const client = await database.connect();
    let connection: { client: Client; sftp: SFTPWrapper } | undefined;
    const timer = setTimeout(() => connection?.client.destroy(), 120000);
    timer.unref();
    try {
      await client.query("BEGIN");
      const upload = (await client.query<ZipUpload>(`SELECT * FROM hosted_zip_uploads
        WHERE id=$1 AND server_id=$2 AND owner_id=$3 AND session_hash=$4 FOR UPDATE`,
      [id, server.id, req.user!.id, sessionHash(req.sessionID)])).rows[0];
      if (!upload) throw new HttpError(404, "ZIP upload not found. Check the destination before retrying.");
      if (Number(upload.offset_bytes) !== offset || offset + length > Number(upload.size)) throw new HttpError(409, "ZIP upload position changed. Check the destination before retrying.");
      connection = await requireGateway().open(server, decrypt(server.encrypted_ssh_key));
      const sftp = connection.sftp, staged = zipStage(upload);
      const stagedStats = await safePath(sftp, staged, true);
      if (stagedStats && (!stagedStats.isFile() || stagedStats.size < offset)) throw new HttpError(409, "The staged ZIP file changed.");
      if (!stagedStats && offset !== 0) throw new HttpError(409, "The staged ZIP file is missing. Check the destination before retrying.");
      if (stagedStats && stagedStats.size !== offset) await action(callback => sftp.setstat(staged, { size: offset }, callback));
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          callback(bytes > length ? new HttpError(413, "ZIP chunk exceeds its declared size.") : null, chunk);
        },
        flush(callback) { callback(bytes === length ? undefined : new HttpError(400, "ZIP chunk was truncated.")); },
      });
      await pipeline(req, counter, sftp.createWriteStream(staged, { flags: stagedStats ? "r+" : "wx", start: offset, mode: 0o660 }));
      const nextOffset = offset + length;
      if (nextOffset === Number(upload.size)) {
        const current = await safePath(sftp, upload.destination, true);
        if (current && !current.isFile()) throw new HttpError(409, "The destination is no longer a regular file.");
        if (current && !upload.overwrite_existing) throw new HttpError(409, "A file appeared at the destination. Check it before retrying.");
        await action(callback => sftp.rename(staged, upload.destination, callback));
        await client.query("DELETE FROM hosted_zip_uploads WHERE id=$1", [id]);
      } else {
        await client.query("UPDATE hosted_zip_uploads SET offset_bytes=$2,updated_at=NOW() WHERE id=$1", [id, nextOffset]);
      }
      await client.query("COMMIT");
      if (nextOffset === Number(upload.size)) console.info("Hosted ZIP uploaded:", { serverId: server.id, actorId: req.user!.id });
      return { id, offset: nextOffset, complete: nextOffset === Number(upload.size) };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("ZIP upload chunk rollback failed:", rollbackError); }
      throw error;
    } finally { clearTimeout(timer); connection?.sftp.end(); connection?.client.end(); client.release(); }
  }));

  router.delete("/files/uploads/:uploadId", guard, route(async (req, server) => {
    if (!zipId.test(req.params.uploadId)) throw new HttpError(400, "Invalid ZIP upload ID.");
    const client = await database.connect();
    let connection: { client: Client; sftp: SFTPWrapper } | undefined;
    const timer = setTimeout(() => connection?.client.destroy(), 120000);
    timer.unref();
    try {
      await client.query("BEGIN");
      const upload = (await client.query<ZipUpload>(`SELECT * FROM hosted_zip_uploads
        WHERE id=$1 AND server_id=$2 AND owner_id=$3 AND session_hash=$4 FOR UPDATE`,
      [req.params.uploadId, server.id, req.user!.id, sessionHash(req.sessionID)])).rows[0];
      if (!upload) throw new HttpError(404, "ZIP upload not found. Check the destination before retrying.");
      connection = await requireGateway().open(server, decrypt(server.encrypted_ssh_key));
      const staged = zipStage(upload);
      const stats = await stagedStats(connection.sftp, staged);
      if (stats && !stats.isFile()) throw new HttpError(409, "The staged ZIP path is not a regular file.");
      if (stats) await action(callback => connection!.sftp.unlink(staged, callback));
      await client.query("DELETE FROM hosted_zip_uploads WHERE id=$1", [upload.id]);
      await client.query("COMMIT");
      return { cancelled: true };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("ZIP upload cancellation rollback failed:", rollbackError); }
      throw error;
    } finally { clearTimeout(timer); connection?.sftp.end(); connection?.client.end(); client.release(); }
  }));

  async function cleanupZipUploads(): Promise<void> {
    for (let count = 0; count < 10; count++) {
      const client = await database.connect();
      let connection: { client: Client; sftp: SFTPWrapper } | undefined;
      const timer = setTimeout(() => connection?.client.destroy(), 120000);
      timer.unref();
      try {
        await client.query("BEGIN");
        const upload = (await client.query<ZipUpload>(`SELECT * FROM hosted_zip_uploads
          WHERE updated_at < NOW() - INTERVAL '24 hours' ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
        if (!upload) { await client.query("COMMIT"); return; }
        const server = (await client.query<HostedServer>("SELECT * FROM hosted_servers WHERE id=$1", [upload.server_id])).rows[0];
        if (server) {
          if (!allowedHosts.has(server.ssh_host)) throw new Error("Cannot clean up a ZIP upload for an unapproved host.");
          connection = await requireGateway().open(server, decrypt(server.encrypted_ssh_key));
          const staged = zipStage(upload), stats = await stagedStats(connection.sftp, staged);
          if (stats && !stats.isFile()) throw new Error("Staged ZIP path is not a regular file.");
          if (stats) await action(callback => connection!.sftp.unlink(staged, callback));
        }
        await client.query("DELETE FROM hosted_zip_uploads WHERE id=$1", [upload.id]);
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("ZIP upload cleanup rollback failed:", rollbackError); }
        throw error;
      } finally { clearTimeout(timer); connection?.sftp.end(); connection?.client.end(); client.release(); }
    }
  }

  const files: RequestHandler = async (req, res, next) => {
    let connection: { client: Client; sftp: SFTPWrapper } | undefined;
    const extracting = req.method === "POST" && req.body?.operation === "unzip";
    let extractingServer: string | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      if (extracting && res.headersSent && !res.writableEnded) res.end(JSON.stringify({
        operationError: "ZIP extraction timed out. Server files may be incomplete; check them before retrying.", status: 504,
      }));
      else if (!res.headersSent) res.status(504).json({ error: extracting ?
        "ZIP extraction timed out. Server files may be incomplete; check them before retrying." :
        "File operation timed out. Use SFTP for longer transfers." });
      else res.destroy(new Error("File transfer timed out."));
      connection?.client.destroy();
    }, extracting ? 30 * 60 * 1000 : 120000);
    timer.unref();
    try {
      const server: HostedServer = res.locals.hostedServer;
      connection = await requireGateway().open(server, decrypt(server.encrypted_ssh_key));
      const { sftp } = connection;
      const filename = filePath(req.query.path);
      if (req.method === "GET" && req.path === "/files") {
        const stats = await safePath(sftp, filename);
        if (!stats?.isDirectory()) throw new HttpError(400, "Select a folder.");
        const handle = await call<Buffer>((callback) => sftp.opendir(filename, callback));
        const entries: Array<{ name: string; type: string; size: number; modified: number }> = [];
        try {
          while (true) {
            const chunk = await readDirectoryChunk(sftp, handle);
            if (!chunk) break;
            for (const item of chunk) {
              if (item.filename === "." || item.filename === ".." || item.filename.startsWith(".blockhost-upload-")) continue;
              if (entries.length >= 1000) throw new HttpError(413, "This folder exceeds the file manager's 1000-entry limit. Use SFTP.");
              entries.push({ name: item.filename, type: item.attrs.isSymbolicLink() ? "link" : item.attrs.isDirectory() ? "directory" : item.attrs.isFile() ? "file" : "special",
                size: item.attrs.size, modified: item.attrs.mtime * 1000 });
            }
          }
        } finally { await action((callback) => sftp.close(handle, callback)); }
        entries.sort((a, b) => Number(b.type === "directory") - Number(a.type === "directory") || a.name.localeCompare(b.name));
        res.json({ path: filename, entries });
      } else if (req.method === "GET") {
        const stats = await safePath(sftp, filename);
        if (!stats?.isFile()) throw new HttpError(400, "Select a regular file.");
        if (req.query.edit === "1") {
          const content = await readSmallFile(sftp, filename);
          if (content.includes(0)) throw new HttpError(415, "This file is binary. Download it instead.");
          const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
          res.setHeader("ETag", revision(content));
          res.json({ content: text });
        } else {
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(filename))}`);
          await pipeline(sftp.createReadStream(filename), res);
        }
      } else if (req.method === "PUT") {
        if (filename === "/") throw new HttpError(400, "Select a file name.");
        const editing = req.query.edit === "1";
        const limit = editing ? editLimit : uploadLimit;
        const length = req.get("Content-Length");
        if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new HttpError(413, `Upload exceeds the ${editing ? "256 KiB editor" : "90 MiB browser"} limit.`);
        const stats = await safePath(sftp, filename, true);
        if (stats && !stats.isFile()) throw new HttpError(400, "Cannot overwrite a folder or special file.");
        if (editing) {
          if (req.get("If-Match") !== revision(await readSmallFile(sftp, filename))) throw new HttpError(409, "The file changed since it was opened. Reload before saving.");
        } else if (stats && req.get("X-Blockhost-Overwrite") !== "true") throw new HttpError(409, "The file already exists. Confirm overwrite first.");
        const temporary = path.posix.join(path.posix.dirname(filename), ".blockhost-upload-" + randomUUID());
        const counter = uploadCounter(editing);
        let committed = false;
        try {
          await pipeline(req, counter, sftp.createWriteStream(temporary, { flags: "wx", mode: 0o660 }));
          if (editing && req.get("If-Match") !== revision(await readSmallFile(sftp, filename))) throw new HttpError(409, "The file changed while saving. Reload before saving.");
          if (!stats && await exists(sftp, filename)) throw new HttpError(409, "A file appeared at this path while uploading. Confirm overwrite before retrying.");
          // Pinned SFTPGo uses backend POSIX rename for standard requests, without advertising that extension.
          await action((callback) => sftp.rename(temporary, filename, callback));
          committed = true;
        } finally {
          if (!committed) {
            try { if (await exists(sftp, temporary)) await action((callback) => sftp.unlink(temporary, callback)); }
            catch (cleanupError) { console.error("Could not remove interrupted upload:", cleanupError instanceof Error ? cleanupError.message : "Unknown error"); }
          }
        }
        console.info("Hosted file uploaded:", { serverId: server.id, actorId: req.user!.id });
        res.json({ saved: true });
      } else {
        const value: unknown = req.body;
        if (!object(value)) throw new HttpError(400, "Provide a file operation.");
        const source = filePath(value.path);
        if (source === "/") throw new HttpError(400, "The server root cannot be modified.");
        const stats = await safePath(sftp, source, value.operation === "mkdir");
        if (value.operation === "mkdir") {
          if (stats) throw new HttpError(409, "That path already exists.");
          await action((callback) => sftp.mkdir(source, { mode: 0o770 }, callback));
        } else if (value.operation === "delete") {
          if (stats?.isDirectory()) await action((callback) => sftp.rmdir(source, callback));
          else if (stats?.isFile()) await action((callback) => sftp.unlink(source, callback));
          else throw new HttpError(400, "Only regular files and empty folders can be deleted.");
        } else if (value.operation === "rename") {
          const destination = filePath(value.destination);
          if (destination === "/" || await safePath(sftp, destination, true)) throw new HttpError(409, "The destination already exists.");
          await action((callback) => sftp.rename(source, destination, callback));
        } else if (value.operation === "unzip") {
          if (activeZipExtractions.has(server.id) || activeZipExtractions.size >= 4) {
            throw new HttpError(409, "ZIP extraction is already running or the extraction limit is reached. Try again later.");
          }
          activeZipExtractions.add(server.id);
          extractingServer = server.id;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store, no-transform");
          res.write(" \n");
          heartbeat = setInterval(() => { if (!res.writableEnded) res.write(" \n"); }, 15000);
          heartbeat.unref();
          res.once("close", () => { if (!res.writableEnded) connection?.client.destroy(); });
          await extractZip(sftp, source, value.conflict);
        } else throw new HttpError(400, "Choose mkdir, rename, delete, or unzip.");
        console.info("Hosted file operation:", { serverId: server.id, actorId: req.user!.id, operation: value.operation });
        if (extracting) res.end(JSON.stringify({ updated: true }));
        else res.json({ updated: true });
      }
    } catch (error) {
      if (res.writableEnded) return;
      if (res.headersSent) {
        if (extracting && !res.destroyed) {
          if (!(error instanceof HttpError)) console.error("ZIP extraction failed:", error instanceof Error ? error.message : "Unknown error");
          res.end(JSON.stringify({ operationError: error instanceof HttpError ? error.message : "ZIP extraction failed. Check the connection and permissions.", status: error instanceof HttpError ? error.status : 502 }));
        } else res.destroy(error instanceof Error ? error : undefined);
        return;
      }
      if (error instanceof HttpError) res.status(error.status).json({ error: error.message });
      else {
        console.error("Hosted file operation failed:", error instanceof Error ? error.message : "Unknown error");
        res.status(502).json({ error: "File operation failed. Check the connection, permissions, and whether the folder is empty." });
      }
    } finally {
      clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      if (extractingServer) activeZipExtractions.delete(extractingServer);
      connection?.sftp.end(); connection?.client.end();
    }
  };
  router.get("/files", files);
  router.get("/files/content", files);
  router.put("/files/content", guard, files);
  router.post("/files", guard, files);
  let timer: NodeJS.Timeout | undefined;
  let zipCleaning = false;
  return {
    router,
    start() {
      if (timer) return;
      const sync = () => {
        if (gateway) void accessTransaction().catch((error: unknown) => console.error("SFTP access synchronization failed:", error instanceof Error ? error.message : "Unknown error"));
        if (gateway && !zipCleaning) {
          zipCleaning = true;
          void cleanupZipUploads().catch((error: unknown) => console.error("ZIP upload cleanup failed:", error instanceof Error ? error.message : "Unknown error"))
            .finally(() => { zipCleaning = false; });
        }
        void recoverModrinthRestarts(database, decrypt, allowedHosts, modrinthServices?.execute)
          .catch((error: unknown) => console.error("Modrinth restart recovery failed:", error instanceof Error ? error.message : "Unknown error"));
      };
      void sync();
      timer = setInterval(sync, 30000);
      timer.unref();
    },
    async revokeSession(id: string) {
      if (!gateway) return;
      await accessTransaction(async (client) => { await client.query("DELETE FROM sftp_access_grants WHERE session_hash=$1", [sessionHash(id)]); });
    },
  };
}

export function gatewayUser(server: HostedServer, privateKey: string, keys: string[], web: boolean): JsonObject {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(server.id)) throw new Error("The server ID cannot be used as an SFTP login.");
  return {
    username: (web ? "web-" : "") + server.id, additional_info: server.owner_discord_id, status: web ? 1 : 0,
    password: randomBytes(32).toString("hex"), public_keys: keys,
    home_dir: `/var/lib/sftpgo/users/${web ? "web-" : ""}${server.id}`,
    permissions: { "/": ["list", "download", "upload", "overwrite", "delete", "rename", "create_dirs"] },
    filters: {
      allowed_ip: [web ? "10.0.0.65/32" : "127.0.0.1/32"],
      denied_protocols: ["FTP", "DAV", "HTTP"],
      denied_login_methods: ["password", "password-over-SSH", "keyboard-interactive", "publickey+password", "publickey+keyboard-interactive"],
    },
    filesystem: { provider: 5, sftpconfig: {
      endpoint: server.ssh_host + ":22", username: "minecraft", prefix: "/files",
      fingerprints: ["SHA256:" + server.ssh_host_fingerprint.replace(/^SHA256:/, "")],
      private_key: { status: "Plain", payload: privateKey },
    } },
  };
}
