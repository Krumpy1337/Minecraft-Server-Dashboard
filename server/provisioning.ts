import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { RequestHandler, Router } from "express";
import { Pool } from "pg";
import { appendCustomJarChunk, customJarBudget, customJarLimit, customZipJars, CustomZipError } from "./custom-jar";
import { zipArchiveLimit } from "./zip";

export class ProvisioningError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export type ServerSoftware = "Paper" | "Purpur" | "Vanilla" | "Forge" | "Spigot" | "Custom" | "CustomZip";
export function usesDirectGateway(software: ServerSoftware): boolean {
  return software === "Vanilla" || software === "Forge" || software === "Spigot" || software === "Custom" || software === "CustomZip";
}
export interface CreationInput {
  requestId: string; name: string; slug: string; vcpus: number; ramMb: number; diskGb: number; software: ServerSoftware;
}
export interface Plan {
  max_servers: number | null; max_vcpus_per_server: number; max_ram_mb_per_server: number; max_disk_gb_per_server: number;
}
export interface ProvisioningJob {
  id: string; owner_discord_id: string; request_id: string; name: string; hostname: string;
  vcpus: number; ram_mb: number; disk_gb: number; status: "queued" | "running" | "completed" | "failed" | "deleted";
  stage: string; error: string | null; cleanup_complete: boolean; created_at: Date; updated_at: Date;
  eula_accepted_at: Date;
  software: ServerSoftware;
  custom_upload_id?: string | null;
  custom_jar_entry?: string | null;
  notice_cleared?: boolean; notice_version?: string;
}
export function addressPool(start: string, end: string): string[] {
  if (isIP(start) !== 4 || isIP(end) !== 4) throw new Error("Configure an IPv4 provisioning address range.");
  const first = start.split("."), last = end.split(".");
  const a = Number(first.pop()), b = Number(last.pop());
  if (first.join(".") !== last.join(".") || a < 2 || b > 254 || b < a || b - a >= 100) throw new Error("Provisioning addresses must share a /24 and contain at most 100 usable addresses.");
  return Array.from({ length: b - a + 1 }, (_, index) => first.join(".") + "." + (a + index));
}
export function creationInput(value: unknown): CreationInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProvisioningError(400, "Provide server details.");
  const input = value as Record<string, unknown>;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (input.eulaAccepted !== true) throw new ProvisioningError(400, "Explicit Minecraft EULA acceptance is required.");
  if (typeof input.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.requestId)) throw new ProvisioningError(400, "A valid creation request ID is required.");
  if (!name || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) throw new ProvisioningError(400, "Use a server name of 1-48 characters without control characters.");
  if (!/^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(slug) || /^(www|api|sftp|blockhost|mail|test|mcdev|pve\d+)$/.test(slug)) throw new ProvisioningError(400, "Choose an available subdomain of 3-32 letters, numbers, or hyphens.");
  if ((input.software !== undefined && input.software !== "Paper" && input.software !== "Purpur" && input.software !== "Vanilla" && input.software !== "Forge" && input.software !== "Spigot" && input.software !== "Custom" && input.software !== "CustomZip") ||
      (input.version !== undefined && input.version !== "26.3")) throw new ProvisioningError(400, "Choose a supported server JAR for Minecraft 26.3.");
  const software = input.software === "Purpur" || input.software === "Vanilla" || input.software === "Forge" || input.software === "Spigot" || input.software === "Custom" || input.software === "CustomZip" ? input.software : "Paper";
  const vcpus = input.vcpus, ramMb = input.ramMb, diskGb = input.diskGb;
  if (typeof vcpus !== "number" || !Number.isInteger(vcpus) || vcpus < 1 || vcpus > 8 ||
      typeof ramMb !== "number" || !Number.isInteger(ramMb) || ramMb < 2048 || ramMb > 8192 || ramMb % 256 ||
      typeof diskGb !== "number" || !Number.isInteger(diskGb) || diskGb < 32 || diskGb > 64) throw new ProvisioningError(400, "Use 1-8 vCPU, 2048-8192 MiB RAM (256 MiB increments), and 32-64 GiB disk, within your plan.");
  return { requestId: input.requestId.toLowerCase(), name, slug, vcpus, ramMb, diskGb, software };
}
export function enforcePlan(input: CreationInput, plan: Plan | undefined, used: number): void {
  if (!plan) throw new ProvisioningError(403, "An assigned hosting plan is required.");
  if (plan.max_servers !== null && used >= plan.max_servers) throw new ProvisioningError(409, "Your plan's server limit is reached, including pending creations.");
  if (input.vcpus > plan.max_vcpus_per_server || input.ramMb > plan.max_ram_mb_per_server || input.diskGb > plan.max_disk_gb_per_server) throw new ProvisioningError(403, "Requested resources exceed your hosting plan.");
}
export const provisioningSchema = `
  CREATE TABLE IF NOT EXISTS provisioning_jobs (
    id TEXT PRIMARY KEY, owner_discord_id TEXT NOT NULL REFERENCES discord_accounts(discord_id),
    request_id TEXT NOT NULL, name TEXT NOT NULL, hostname TEXT NOT NULL,
    vcpus INTEGER NOT NULL, ram_mb INTEGER NOT NULL, disk_gb INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','failed','deleted')),
    stage TEXT NOT NULL DEFAULT 'Waiting for provisioner', error TEXT,
    cleanup_complete BOOLEAN NOT NULL DEFAULT false,
    eula_accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    eula_url TEXT NOT NULL DEFAULT 'https://www.minecraft.net/en-us/eula',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(owner_discord_id,request_id)
  );
  ALTER TABLE provisioning_jobs ADD COLUMN IF NOT EXISTS software TEXT NOT NULL DEFAULT 'Paper';
  ALTER TABLE provisioning_jobs ADD COLUMN IF NOT EXISTS custom_upload_id TEXT;
  ALTER TABLE provisioning_jobs ADD COLUMN IF NOT EXISTS custom_jar_entry TEXT;
  ALTER TABLE provisioning_jobs DROP CONSTRAINT IF EXISTS provisioning_jobs_status_check;
  ALTER TABLE provisioning_jobs ADD CONSTRAINT provisioning_jobs_status_check
    CHECK(status IN ('queued','running','completed','failed','deleted'));
  DROP INDEX IF EXISTS provisioning_hostname_reserved;
  CREATE UNIQUE INDEX provisioning_hostname_reserved
    ON provisioning_jobs(hostname) WHERE status NOT IN ('failed','deleted') OR NOT cleanup_complete;
  CREATE TABLE IF NOT EXISTS provisioning_worker (
    id INTEGER PRIMARY KEY CHECK(id=1), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS operation_notice_dismissals (
    account_id TEXT NOT NULL REFERENCES discord_accounts(discord_id),
    kind TEXT NOT NULL CHECK(kind IN ('creation','deletion')),
    job_id TEXT NOT NULL, job_version TIMESTAMPTZ NOT NULL,
    PRIMARY KEY(account_id,kind,job_id)
  );
  CREATE TABLE IF NOT EXISTS custom_jar_uploads (
    id TEXT PRIMARY KEY, owner_discord_id TEXT NOT NULL REFERENCES discord_accounts(discord_id),
    request_id TEXT NOT NULL, size BIGINT NOT NULL CHECK(size > 0 AND size <= 512000000),
    uploaded_bytes BIGINT NOT NULL DEFAULT 0 CHECK(uploaded_bytes >= 0 AND uploaded_bytes <= size),
    sha256 TEXT, job_id TEXT UNIQUE REFERENCES provisioning_jobs(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(owner_discord_id,request_id)
  );
  ALTER TABLE custom_jar_uploads ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'jar';
  ALTER TABLE custom_jar_uploads DROP CONSTRAINT IF EXISTS custom_jar_uploads_size_check;
  ALTER TABLE custom_jar_uploads ADD CONSTRAINT custom_jar_uploads_size_check
    CHECK((kind='jar' AND size > 0 AND size <= 512000000) OR (kind='zip' AND size > 0 AND size <= 1073741824));
`;
export function publicJob(row: ProvisioningJob) {
  return { id: row.id, name: row.name, hostname: row.hostname, status: row.status, stage: row.stage,
    error: row.error, cleanupComplete: row.cleanup_complete, createdAt: row.created_at, updatedAt: row.updated_at,
    noticeCleared: row.notice_cleared ?? false, noticeVersion: row.notice_version };
}
export function createProvisioningRouter(database: Pool, authenticate: RequestHandler, adminIds = new Set<string>()) {
  const router = Router();
  router.use(authenticate, (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  const domain = process.env.HOSTING_DOMAIN || "krumpy.xyz";
  if (!/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error("Invalid hosting domain.");
  const enabled = process.env.HOSTING_ENABLED === "true";
  const customJarDirectory = process.env.HOSTING_CUSTOM_JAR_DIR;
  const customZipEnabled = process.env.HOSTING_CUSTOM_ZIP_ENABLED === "true";
  const customGuard: RequestHandler = (req, res, next) => {
    const origin = req.get("Origin");
    if (req.get("X-Blockhost-Request") !== "custom-jar" ||
        (origin && origin !== `${req.protocol}://${req.get("host")}`)) {
      res.status(403).json({ error: "A same-origin custom JAR request is required." }); return;
    }
    if (!enabled || !customJarDirectory) {
      res.status(503).json({ error: "Custom JAR uploads are not available." }); return;
    }
    next();
  };
  router.post("/custom-uploads", customGuard, async (req, res, next) => {
    const kind = req.body?.kind ?? "jar";
    if (!req.is("application/json") || typeof req.body?.requestId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(req.body.requestId) ||
        (kind !== "jar" && kind !== "zip") || !Number.isSafeInteger(req.body?.size) || req.body.size < 1 ||
        req.body.size > (kind === "zip" ? zipArchiveLimit : customJarLimit)) {
      res.status(400).json({ error: "Provide a valid request ID and a JAR up to 512 MB or ZIP up to 1 GiB." }); return;
    }
    if (kind === "zip" && !customZipEnabled) { res.status(503).json({ error: "Custom ZIP uploads are not available." }); return; }
    const client = await database.connect().catch(next);
    if (!client) return;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["hosting:" + req.user!.id]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["custom-jar-budget"]);
      if (!(await client.query(`SELECT 1 FROM discord_accounts a JOIN service_plans p ON p.id=a.plan_id WHERE a.discord_id=$1`, [req.user!.id])).rows.length) {
        throw new ProvisioningError(403, "An assigned hosting plan is required.");
      }
      const requestId = req.body.requestId.toLowerCase();
      const job = (await client.query<Pick<ProvisioningJob, "software" | "custom_upload_id">>(
        "SELECT software,custom_upload_id FROM provisioning_jobs WHERE owner_discord_id=$1 AND request_id=$2", [req.user!.id, requestId])).rows[0];
      if (job) {
        if (job.software !== (kind === "zip" ? "CustomZip" : "Custom") || !job.custom_upload_id) throw new ProvisioningError(409, "This request ID was already used for a different server.");
        await client.query("COMMIT");
        res.json({ id: job.custom_upload_id, offset: req.body.size, ready: true }); return;
      }
      const existing = (await client.query<{ id: string; size: number; uploaded_bytes: number; sha256: string | null; job_id: string | null; kind: string }>(
        "SELECT id,size::int,uploaded_bytes::int,sha256,job_id,kind FROM custom_jar_uploads WHERE owner_discord_id=$1 AND request_id=$2",
        [req.user!.id, requestId])).rows[0];
      if (existing) {
        if (existing.size !== req.body.size || existing.job_id || (existing.kind ?? "jar") !== kind) throw new ProvisioningError(409, "This request ID is already associated with a different or submitted upload.");
        await client.query("COMMIT");
        res.json({ id: existing.id, offset: existing.uploaded_bytes, ready: Boolean(existing.sha256) }); return;
      }
      const used = Number((await client.query<{ bytes: string }>("SELECT COALESCE(SUM(size),0)::text AS bytes FROM custom_jar_uploads")).rows[0].bytes);
      if (!Number.isSafeInteger(used) || used + req.body.size > customJarBudget) throw new ProvisioningError(503, "Custom JAR staging is full. Try again later.");
      const id = randomUUID();
      await client.query("INSERT INTO custom_jar_uploads(id,owner_discord_id,request_id,size,kind) VALUES($1,$2,$3,$4,$5)",
        [id, req.user!.id, requestId, req.body.size, kind]);
      await client.query("COMMIT");
      res.status(201).json({ id, offset: 0, ready: false });
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("Custom JAR reservation rollback failed:", rollbackError); }
      if (error instanceof ProvisioningError) res.status(error.status).json({ error: error.message }); else next(error);
    } finally { client.release(); }
  });
  router.put("/custom-uploads/:id", customGuard, async (req, res, next) => {
    if (!req.is("application/octet-stream") || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(req.params.id) ||
        typeof req.query.offset !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(req.query.offset) ||
        !/^[1-9][0-9]*$/.test(req.get("Content-Length") || "")) {
      res.status(400).json({ error: "Provide a valid JAR chunk and offset." }); return;
    }
    if (!customJarDirectory) { res.status(503).json({ error: "Custom JAR uploads are not available." }); return; }
    const offset = Number(req.query.offset), length = Number(req.get("Content-Length"));
    const client = await database.connect().catch(next);
    if (!client) return;
    try {
      await client.query("BEGIN");
      const upload = (await client.query<{ size: number; uploaded_bytes: number; sha256: string | null; job_id: string | null; kind: "jar" | "zip" }>(
        "SELECT size::int,uploaded_bytes::int,sha256,job_id,kind FROM custom_jar_uploads WHERE id=$1 AND owner_discord_id=$2 FOR UPDATE",
        [req.params.id, req.user!.id])).rows[0];
      if (!upload) throw new ProvisioningError(404, "Custom JAR upload not found.");
      if (upload.job_id || upload.sha256 || offset !== upload.uploaded_bytes) throw new ProvisioningError(409, "The JAR upload position changed. Resume the upload.");
      if (upload.kind === "zip" && !customZipEnabled) throw new ProvisioningError(503, "Custom ZIP uploads are not available.");
      const result = await appendCustomJarChunk(customJarDirectory, req.params.id, upload.size, offset, length, req, upload.kind ?? "jar");
      await client.query("UPDATE custom_jar_uploads SET uploaded_bytes=$2,sha256=$3,updated_at=NOW() WHERE id=$1",
        [req.params.id, result.offset, result.sha256 ?? null]);
      await client.query("COMMIT");
      res.json({ id: req.params.id, offset: result.offset, ready: Boolean(result.sha256) });
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) { console.error("Custom JAR chunk rollback failed:", rollbackError); }
      if (error instanceof ProvisioningError) res.status(error.status).json({ error: error.message });
      else if (error instanceof Error && /Invalid custom JAR size or chunk range/.test(error.message)) res.status(400).json({ error: error.message });
      else next(error);
    } finally { client.release(); }
  });
  router.get("/custom-uploads/:id/jars", customGuard, async (req, res, next) => {
    if (!customZipEnabled || !customJarDirectory) { res.status(503).json({ error: "Custom ZIP uploads are not available." }); return; }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(req.params.id)) {
      res.status(400).json({ error: "Invalid ZIP upload ID." }); return;
    }
    try {
      const upload = (await database.query<{ size: number; uploaded_bytes: number; sha256: string | null; job_id: string | null }>(
        "SELECT size::int,uploaded_bytes::int,sha256,job_id FROM custom_jar_uploads WHERE id=$1 AND owner_discord_id=$2 AND kind='zip'",
        [req.params.id, req.user!.id])).rows[0];
      if (!upload || upload.job_id || !upload.sha256 || upload.size !== upload.uploaded_bytes) {
        throw new ProvisioningError(409, "The ZIP upload is incomplete or unavailable.");
      }
      res.json({ jars: await customZipJars(customJarDirectory, req.params.id, upload.size) });
    } catch (error) {
      if (error instanceof ProvisioningError || error instanceof CustomZipError) res.status(error.status).json({ error: error.message });
      else next(error);
    }
  });
  router.get("/config", async (req, res, next) => {
    try {
      const plan = (await database.query<Plan & { name: string }>(`SELECT p.* FROM discord_accounts a
        JOIN service_plans p ON p.id=a.plan_id WHERE a.discord_id=$1`, [req.user!.id])).rows[0];
      const worker = (await database.query("SELECT 1 FROM provisioning_worker WHERE id=1 AND updated_at>NOW()-INTERVAL '30 seconds'")).rows.length > 0;
      res.json({ enabled: enabled && Boolean(plan), workerReady: enabled && Boolean(plan) && worker, domain, software: "Paper", version: "26.3", softwareOptions: ["Paper", "Purpur", "Vanilla", "Forge", "Spigot", ...(customJarDirectory ? ["Custom"] : []), ...(customJarDirectory && customZipEnabled ? ["CustomZip"] : [])], plan: plan ? {
        name: plan.name, maxServers: plan.max_servers, maxVcpus: Math.min(8, plan.max_vcpus_per_server),
        maxRamMb: Math.min(8192, plan.max_ram_mb_per_server), maxDiskGb: Math.min(64, plan.max_disk_gb_per_server),
      } : null });
    } catch (error) { next(error); }
  });
  router.get("/jobs", async (req, res, next) => {
    try { res.json((await database.query<ProvisioningJob>(`SELECT j.*,
      EXISTS (SELECT 1 FROM operation_notice_dismissals d WHERE d.account_id=$1 AND d.kind='creation'
        AND d.job_id=j.id AND d.job_version=j.updated_at) AS notice_cleared,
      to_char(j.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS notice_version
      FROM provisioning_jobs j WHERE j.owner_discord_id=$1 ORDER BY j.created_at DESC LIMIT 10`, [req.user!.id])).rows.map(publicJob)); }
    catch (error) { next(error); }
  });
  router.post("/notifications/clear", async (req, res, next) => {
    const origin = req.get("Origin");
    if (req.get("X-Blockhost-Request") !== "clear-notifications" || !req.is("application/json") ||
        (origin && origin !== `${req.protocol}://${req.get("host")}`)) {
      res.status(403).json({ error: "A same-origin notification request is required." }); return;
    }
    const items: unknown = req.body?.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 20 || items.some((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return true;
      const value = item as Record<string, unknown>;
      if (!["creation", "deletion"].includes(String(value.kind)) || typeof value.id !== "string" ||
          !value.id || value.id.length > 128 || typeof value.version !== "string" ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value.version)) return true;
      const date = new Date(value.version);
      return !Number.isFinite(date.getTime()) || date.toISOString() !== value.version.slice(0, 23) + "Z";
    })) {
      res.status(400).json({ error: "Provide up to 20 valid operation notifications." }); return;
    }
    try {
      await database.query(`WITH requested AS (
        SELECT DISTINCT kind, id, version::timestamptz AS version
        FROM jsonb_to_recordset($2::jsonb) AS x(kind text,id text,version text)
      ), eligible AS (
        SELECT 'creation' AS kind, j.id, j.updated_at FROM provisioning_jobs j JOIN requested r
          ON r.kind='creation' AND r.id=j.id AND r.version=j.updated_at
          WHERE j.owner_discord_id=$1 AND j.status IN ('completed','failed')
        UNION ALL
        SELECT 'deletion' AS kind, j.server_id AS id, j.updated_at FROM server_deletions j JOIN requested r
          ON r.kind='deletion' AND r.id=j.server_id AND r.version=j.updated_at
          WHERE (j.owner_discord_id=$1 OR $3) AND j.status IN ('completed','failed')
      )
      INSERT INTO operation_notice_dismissals(account_id,kind,job_id,job_version)
      SELECT $1,kind,id,updated_at FROM eligible
      ON CONFLICT(account_id,kind,job_id) DO UPDATE SET job_version=EXCLUDED.job_version`,
      [req.user!.id, JSON.stringify(items), adminIds.has(req.user!.id)]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  router.post("/jobs", async (req, res, next) => {
    const origin = req.get("Origin");
    if (req.get("X-Blockhost-Request") !== "provision" || !req.is("application/json") ||
        (origin && origin !== `${req.protocol}://${req.get("host")}`)) { res.status(403).json({ error: "A same-origin creation request is required." }); return; }
    const client = await database.connect().catch(next);
    if (!client) return;
    try {
      if (!enabled) throw new ProvisioningError(503, "Automated creation is not enabled.");
      const input = creationInput(req.body);
      const uploadId: unknown = req.body?.customUploadId;
      const jarEntry: unknown = req.body?.customJarEntry;
      if (input.software === "Custom" || input.software === "CustomZip") {
        if (!customJarDirectory) throw new ProvisioningError(503, "Custom JAR uploads are not available.");
        if (input.software === "CustomZip" && !customZipEnabled) throw new ProvisioningError(503, "Custom ZIP uploads are not available.");
        if (typeof uploadId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(uploadId)) {
          throw new ProvisioningError(400, "Upload a custom JAR before creating the server.");
        }
      } else if (uploadId !== undefined) throw new ProvisioningError(400, "A custom JAR is only allowed with custom server software.");
      if (input.software === "CustomZip" ? typeof jarEntry !== "string" || !jarEntry : jarEntry !== undefined) {
        throw new ProvisioningError(400, "Choose a server JAR from the uploaded ZIP.");
      }
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["hosting:" + req.user!.id]);
      const existing = (await client.query<ProvisioningJob>("SELECT * FROM provisioning_jobs WHERE owner_discord_id=$1 AND request_id=$2", [req.user!.id, input.requestId])).rows[0];
      if (existing) {
        if (existing.name !== input.name || existing.hostname !== input.slug + "." + domain || existing.vcpus !== input.vcpus || existing.ram_mb !== input.ramMb || existing.disk_gb !== input.diskGb || existing.software !== input.software ||
            (existing.custom_upload_id ?? undefined) !== uploadId || (existing.custom_jar_entry ?? undefined) !== jarEntry) throw new ProvisioningError(409, "This request ID was already used for different server details.");
        await client.query("COMMIT"); res.status(200).json(publicJob(existing)); return;
      }
      if (!(await client.query("SELECT 1 FROM provisioning_worker WHERE id=1 AND updated_at>NOW()-INTERVAL '30 seconds'")).rows.length) throw new ProvisioningError(503, "The provisioning worker is unavailable. Try again when it is online.");
      const account = (await client.query<Plan>(`SELECT p.* FROM discord_accounts a JOIN service_plans p ON p.id=a.plan_id
        WHERE a.discord_id=$1 FOR UPDATE OF a`, [req.user!.id])).rows[0];
      const used = (await client.query<{ count: number }>(`SELECT
        ((SELECT COUNT(*) FROM hosted_servers WHERE owner_discord_id=$1) +
         (SELECT COUNT(*) FROM provisioning_jobs WHERE owner_discord_id=$1 AND
          (status IN ('queued','running') OR (status='failed' AND NOT cleanup_complete))))::int AS count`, [req.user!.id])).rows[0].count;
      enforcePlan(input, account, used);
      const hostname = input.slug + "." + domain;
      if ((await client.query("SELECT 1 FROM hosted_servers WHERE address=$1", [hostname])).rows.length) throw new ProvisioningError(409, "That hostname is already in use.");
      if (input.software === "Custom" || input.software === "CustomZip") {
        const upload = (await client.query<{ sha256: string | null; uploaded_bytes: number; size: number; job_id: string | null; kind: string }>(
          `SELECT sha256,uploaded_bytes::int,size::int,job_id,kind FROM custom_jar_uploads
           WHERE id=$1 AND owner_discord_id=$2 AND request_id=$3 FOR UPDATE`, [uploadId, req.user!.id, input.requestId])).rows[0];
        if (!upload || upload.job_id || !upload.sha256 || !/^[a-f0-9]{64}$/.test(upload.sha256) || upload.uploaded_bytes !== upload.size ||
            (upload.kind ?? "jar") !== (input.software === "CustomZip" ? "zip" : "jar")) {
          throw new ProvisioningError(409, "The custom JAR upload is incomplete or does not belong to this request.");
        }
        if (input.software === "CustomZip" && !((await customZipJars(customJarDirectory!, String(uploadId), upload.size)).includes(String(jarEntry)))) {
          throw new ProvisioningError(400, "Choose a server JAR from the uploaded ZIP.");
        }
      }
      const result = await client.query<ProvisioningJob>(`INSERT INTO provisioning_jobs
        (id,owner_discord_id,request_id,name,hostname,vcpus,ram_mb,disk_gb,software,custom_upload_id,custom_jar_entry)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [randomUUID(), req.user!.id, input.requestId, input.name, hostname, input.vcpus, input.ramMb, input.diskGb, input.software, uploadId ?? null, jarEntry ?? null]);
      if (input.software === "Custom" || input.software === "CustomZip") await client.query("UPDATE custom_jar_uploads SET job_id=$2,updated_at=NOW() WHERE id=$1", [uploadId, result.rows[0].id]);
      await client.query("COMMIT");
      res.status(202).json(publicJob(result.rows[0]));
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch (rollbackError) { console.error("Creation rollback failed:", rollbackError instanceof Error ? rollbackError.message : "Unknown error"); }
      if (error instanceof ProvisioningError || error instanceof CustomZipError) res.status(error.status).json({ error: error.message });
      else if (error && typeof error === "object" && "code" in error && error.code === "23505") res.status(409).json({ error: "That hostname is already reserved." });
      else next(error);
    } finally { client.release(); }
  });
  return router;
}
