import "dotenv/config";
import { createCipheriv, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { utils } from "ssh2";
import { HostedServer } from "./hosted-servers";
import { gatewayUser, SftpGateway } from "./hosting-management";
import { minecraftStatus } from "./minecraft-status";
import { addressPool, creationInput, enforcePlan, Plan, ProvisioningJob, ServerSoftware, usesDirectGateway } from "./provisioning";
import { Cloudflare, delay, installCustom, installCustomZip, installForge, installPurpur, installSpigot, installVanilla, prepareProvisionedGuest, Proxmox, provisionSsh, record, required, selectNode, velocityRoute } from "./provisioning-provider";
import { availableTcpPort, readTcpGatewayConfig, tcpGatewayRoute, tcpRoutes } from "./tcp-gateway";
import { DeletionJob } from "./deletions";
import { assertDeletionIdentity, deleteServerResources, DeletionTarget, isDeletionTarget, protectedInfrastructureVmids } from "./deletion-worker";
import { captureProvisioningDiagnostics } from "./provisioning-diagnostics";

interface Journal {
  id: string; ip: string; vmid: number; node: string; maintenance: utils.KeyPairReturn; console: utils.KeyPairReturn;
  fingerprint?: string; route?: boolean; dns?: boolean; sftp?: boolean; completed?: boolean; cleaned?: boolean;
  directPort?: number;
}
const database = new Pool({ connectionString: required("DATABASE_URL"), max: 4 });
const pve = new Proxmox();
const dns = new Cloudflare();
const gateway = new SftpGateway();
const addresses = addressPool(required("HOSTING_IP_START"), required("HOSTING_IP_END"));
const stateDirectory = required("HOSTING_STATE_DIR");
const domain = required("HOSTING_DOMAIN");
const velocityId = Number(required("HOSTING_VELOCITY_VMID"));
if (!Number.isInteger(velocityId) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ||
    !/^[a-f0-9]{64}$/i.test(required("SERVER_CREDENTIALS_KEY")) ||
    !/^[a-f0-9]{64}$/i.test(required("HOSTING_FORWARDING_SECRET"))) throw new Error("Invalid provisioner credentials/domain.");
mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
function journalPath(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid job identity.");
  return path.join(stateDirectory, id + ".json");
}
function save(state: Journal) {
  savePrivate(journalPath(state.id), state);
}
function savePrivate(filename: string, value: unknown) {
  const descriptor = openSync(filename + ".next", "w", 0o600);
  try { writeFileSync(descriptor, JSON.stringify(value)); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
  renameSync(filename + ".next", filename);
  const directory = openSync(stateDirectory, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
function isJournal(value: unknown): value is Journal {
  if (!record(value) || typeof value.id !== "string" || !Number.isInteger(value.vmid) || typeof value.ip !== "string" ||
      typeof value.node !== "string" || !pve.nodes.includes(value.node)) return false;
  for (const key of ["maintenance", "console"]) {
    const pair = value[key];
    if (!record(pair) || typeof pair.private !== "string" || typeof pair.public !== "string") return false;
  }
  return (value.fingerprint === undefined || typeof value.fingerprint === "string") &&
    (value.directPort === undefined || (Number.isInteger(value.directPort) && Number(value.directPort) >= 60000 && Number(value.directPort) <= 61000)) &&
    ["route", "dns", "sftp", "completed", "cleaned"].every((key) => value[key] === undefined || typeof value[key] === "boolean");
}
function load(id: string): Journal | undefined {
  const filename = journalPath(id);
  if (!existsSync(filename)) return undefined;
  const result: unknown = JSON.parse(readFileSync(filename, "utf8"));
  if (!isJournal(result) || result.id !== id || !addresses.includes(result.ip)) throw new Error("Invalid private provisioning journal.");
  return result;
}
function encrypt(key: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(required("SERVER_CREDENTIALS_KEY"), "hex"), iv);
  const body = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${body.toString("base64url")}`;
}
function hosted(job: ProvisioningJob, state: Journal, software: ServerSoftware): HostedServer {
  if (!state.fingerprint) throw new Error("Backend identity is not verified.");
  return { id: job.id, owner_discord_id: job.owner_discord_id, name: job.name, software, version: software === "Custom" || software === "CustomZip" ? "Unknown" : "26.3",
    address: job.hostname, vmid: state.vmid, vcpus: job.vcpus, ram_mb: job.ram_mb, disk_gb: job.disk_gb,
    direct_port: state.directPort ?? null, ssh_host: state.ip, ssh_host_fingerprint: state.fingerprint, encrypted_ssh_key: encrypt(state.console.private) };
}
async function stage(job: ProvisioningJob, text: string) {
  await database.query("UPDATE provisioning_jobs SET stage=$2,updated_at=NOW() WHERE id=$1 AND status='running'", [job.id, text]);
  console.info("Provisioning stage:", { jobId: job.id, stage: text });
}
async function ownedVm(state: Journal): Promise<boolean> {
  const config = await pve.config(state.vmid, state.node);
  if (config.name !== "bh-" + state.id || config.description !== "Blockhost job " + state.id || config.template) throw new Error("VM ownership did not match the private journal.");
  return true;
}
async function removeGatewayUser(username: string, token: string) {
  try { await gateway.request("DELETE", "/users/" + encodeURIComponent(username), undefined, token); }
  catch (error) {
    if (!(error instanceof Error) || !error.message.includes("HTTP 404")) throw error;
  }
}
async function cleanup(job: ProvisioningJob, state: Journal | undefined): Promise<boolean> {
  const errors: string[] = [];
  const attempt = async (label: string, action: () => Promise<unknown>) => {
    try { await action(); } catch { errors.push(label); console.error("Provisioning cleanup needs attention:", { jobId: job.id, component: label }); }
  };
  if (state) {
    if (state.dns) await attempt("DNS", () => dns.remove(job.hostname, job.id));
    if (state.route) await attempt(state.directPort ? "TCP gateway route" : "Velocity route", () => {
      if (usesDirectGateway(job.software) && state.directPort === undefined) throw new Error("Missing direct gateway route identity.");
      return state.directPort ? tcpGatewayRoute(pve, 128, { id: state.id, ip: state.ip, port: state.directPort }, true) :
        velocityRoute(pve, "bh-" + job.id, job.hostname, state.ip, true);
    });
    if (state.sftp) await attempt("SFTP accounts", async () => {
      const token = await gateway.token();
      await removeGatewayUser(job.id, token);
      await removeGatewayUser("web-" + job.id, token);
    });
    await attempt("VM", async () => {
      if (!(await pve.vmExists(state.vmid, state.node))) return;
      const config = await pve.config(state.vmid, state.node);
      // A clone may still be locked/copying after an uncertain API response. Never force-unlock it.
      if (config.lock || !(await ownedVm(state))) throw new Error("VM cannot safely be removed yet.");
      const current = await pve.call("GET", pve.path(state.vmid, state.node) + "/status/current");
      if (!record(current)) throw new Error("Unknown VM state.");
      if (current.status !== "stopped") await pve.task(await pve.call("POST", pve.path(state.vmid, state.node) + "/status/stop"));
      await pve.task(await pve.call("DELETE", pve.path(state.vmid, state.node), { purge: 1, "destroy-unreferenced-disks": 1 }));
    });
    if (!errors.length) { state.cleaned = true; save(state); }
  }
  return errors.length === 0;
}
async function fail(job: ProvisioningJob, state: Journal | undefined, interrupted: boolean) {
  // Resolve an uncertain final COMMIT before any destructive cleanup.
  const current = (await database.query<ProvisioningJob>("SELECT * FROM provisioning_jobs WHERE id=$1", [job.id])).rows[0];
  if (!current) throw new Error("Provisioning job disappeared; resources retained for operator recovery.");
  if (current?.status === "completed" || (await database.query("SELECT 1 FROM hosted_servers WHERE id=$1", [job.id])).rows.length) {
    await database.query("UPDATE provisioning_jobs SET status='completed',stage='Ready',updated_at=NOW() WHERE id=$1", [job.id]);
    if (state) { state.completed = true; save(state); }
    return;
  }
  const cleaned = await cleanup(job, state);
  const message = current.status === "failed" && current.error ? current.error.replace(/ Resources remain reserved for operator recovery\.$/, "") :
    interrupted ? "Provisioner restarted before completion." : "Creation failed during " + current.stage + ".";
  await database.query(`UPDATE provisioning_jobs SET status='failed',stage=$2,error=$3,cleanup_complete=$4,updated_at=NOW() WHERE id=$1`,
    [job.id, cleaned ? "Failed; allocated resources cleaned up" : "Failed; operator cleanup required",
      message + (cleaned ? " No server was registered." : " Resources remain reserved for operator recovery."), cleaned]);
}
async function allocate(job: ProvisioningJob, node: string, software: ServerSoftware): Promise<Journal> {
  const registered = (await database.query<{ ssh_host: string }>(
    "SELECT ssh_host FROM hosted_servers WHERE ssh_host=ANY($1::text[])", [addresses])).rows;
  const occupied = new Set(registered.map((server) => server.ssh_host));
  const ports = new Set<number>();
  for (const filename of readdirSync(stateDirectory)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(filename)) continue;
    const state = load(filename.slice(0, -5));
    if (state && !state.cleaned) {
      occupied.add(state.ip);
      if (state.directPort !== undefined) ports.add(state.directPort);
    }
  }
  const ip = addresses.find((value) => !occupied.has(value));
  if (!ip) throw new Error("The reserved backend address pool is full.");
  let directPort: number | undefined;
  if (usesDirectGateway(software)) {
    const config = await readTcpGatewayConfig(pve, 128);
    for (const route of tcpRoutes(config.source)) ports.add(route.port);
    directPort = availableTcpPort(ports);
  }
  const id = Number(await pve.call("GET", "/cluster/nextid"));
  if (!Number.isInteger(id) || id < 100 || [pve.template, velocityId, 9000].includes(id)) throw new Error("Invalid new VM ID.");
  const state: Journal = { id: job.id, vmid: id, ip, node, ...(directPort === undefined ? {} : { directPort }),
    maintenance: utils.generateKeyPairSync("ed25519", { comment: "blockhost-maintenance-" + job.id }),
    console: utils.generateKeyPairSync("ed25519", { comment: "blockhost-console-" + job.id }),
  };
  save(state);
  return state;
}
async function run(job: ProvisioningJob) {
  let state: Journal | undefined;
  try {
    await stage(job, "Validating plan, capacity and hostname");
    if (!(job.eula_accepted_at instanceof Date) || !Number.isFinite(job.eula_accepted_at.getTime())) throw new Error("Missing recorded EULA acceptance.");
    const input = creationInput({ requestId: job.request_id, name: job.name, slug: job.hostname.slice(0, -(domain.length + 1)),
      vcpus: job.vcpus, ramMb: job.ram_mb, diskGb: job.disk_gb, software: job.software, eulaAccepted: true });
    let customUpload: { id: string; size: number; sha256: string } | undefined;
    if (input.software === "Custom" || input.software === "CustomZip") {
      if (!job.custom_upload_id) throw new Error("Custom JAR ownership record is missing.");
      const upload = (await database.query<{ id: string; size: number; sha256: string | null; uploaded_bytes: number; kind: string }>(
        `SELECT id,size::int,sha256,uploaded_bytes::int,kind FROM custom_jar_uploads
         WHERE id=$1 AND job_id=$2 AND owner_discord_id=$3 AND request_id=$4`,
        [job.custom_upload_id, job.id, job.owner_discord_id, job.request_id])).rows[0];
      if (!upload || !upload.sha256 || !/^[a-f0-9]{64}$/.test(upload.sha256) || upload.size !== upload.uploaded_bytes ||
          upload.kind !== (input.software === "CustomZip" ? "zip" : "jar") ||
          (input.software === "CustomZip" && !job.custom_jar_entry)) {
        throw new Error("Custom JAR ownership or integrity is not verified.");
      }
      customUpload = { id: upload.id, size: upload.size, sha256: upload.sha256 };
    } else if (job.custom_upload_id) throw new Error("Unexpected custom JAR ownership record.");
    if (job.hostname !== input.slug + "." + domain) throw new Error("Job hostname is outside the configured domain.");
    const plan = (await database.query<Plan>("SELECT p.* FROM discord_accounts a JOIN service_plans p ON p.id=a.plan_id WHERE a.discord_id=$1", [job.owner_discord_id])).rows[0];
    const used = (await database.query<{ count: number }>(`SELECT
      ((SELECT COUNT(*) FROM hosted_servers WHERE owner_discord_id=$1) +
       (SELECT COUNT(*) FROM provisioning_jobs WHERE owner_discord_id=$1 AND id<>$2 AND
        (status IN ('queued','running') OR (status='failed' AND NOT cleanup_complete))))::int AS count`, [job.owner_discord_id, job.id])).rows[0].count;
    enforcePlan(input, plan, used);
    const placement = selectNode(await pve.capacities(), job.vcpus, job.ram_mb, job.disk_gb);
    if ((await dns.records(job.hostname)).length || (await dns.records("_minecraft._tcp." + job.hostname)).length) throw new Error("Hostname already exists in DNS.");
    const templateNode = await pve.vmNode(pve.template);
    const template = await pve.config(pve.template, templateNode);
    if (template.template !== 1 || template.name !== "blockhost-paper-template-v1") throw new Error("The prepared Paper template is not available.");
    state = await allocate(job, placement.node, input.software);
    if (usesDirectGateway(input.software) && state.directPort === undefined) throw new Error("Missing reserved direct gateway port.");
    await stage(job, "Cloning a private Minecraft VM on " + state.node);
    await pve.task(await pve.call("POST", pve.path(pve.template, templateNode) + "/clone", { newid: state.vmid, name: "bh-" + job.id,
      description: "Blockhost job " + job.id, full: 1, storage: pve.storage, pool: pve.pool, target: state.node }));
    await ownedVm(state);
    await stage(job, "Waiting for cloned disks on " + state.node);
    await pve.waitForCloneDisks(state.vmid, state.node);
    await stage(job, "Configuring resources and starting the private Minecraft VM on " + state.node);
    await pve.call("PUT", pve.path(state.vmid, state.node) + "/config", {
      cores: job.vcpus, memory: job.ram_mb, balloon: 0, onboot: 1, ciuser: "mcdeploy",
      sshkeys: encodeURIComponent(state.maintenance.public), ipconfig0: `ip=${state.ip}/24,gw=${required("HOSTING_GATEWAY_IP")}`,
      nameserver: "1.1.1.1 1.0.0.1",
    });
    if (job.disk_gb > 32) await pve.call("PUT", pve.path(state.vmid, state.node) + "/resize", { disk: "ide0", size: `+${job.disk_gb - 32}G` });
    await pve.task(await pve.call("POST", pve.path(state.vmid, state.node) + "/status/start"));
    await stage(job, "Waiting for Cloud-Init and verified SSH identity");
    state.fingerprint = await prepareProvisionedGuest(pve, state.vmid, state.node,
      () => stage(job, "Rebooting VM after Cloud-Init kernel update"));
    save(state);
    await stage(job, "Configuring Paper, private SFTP and restricted console");
    await provisionSsh(state.ip, state.fingerprint, state.maintenance.private, {
      jobId: job.id, eulaAccepted: true, eulaAcceptedAt: job.eula_accepted_at.toISOString(),
      hostname: job.hostname, ramMb: job.ram_mb, diskGb: job.disk_gb, publicKey: state.console.public,
      websiteIp: required("HOSTING_WEBSITE_IP"), sftpIp: required("SFTP_GATEWAY_HOST"), velocityIp: required("VELOCITY_STATUS_HOST"),
      forwardingSecret: required("HOSTING_FORWARDING_SECRET"),
    });
    if (input.software === "Purpur") {
      await stage(job, "Installing and verifying Purpur 26.3");
      await installPurpur(pve, state.vmid, state.node);
    }
    if (input.software === "Vanilla") {
      await stage(job, "Installing and verifying Vanilla 26.3");
      await installVanilla(pve, state.vmid, state.node, required("VELOCITY_STATUS_HOST"));
    }
    if (input.software === "Forge") {
      await stage(job, "Installing and verifying Forge 26.3");
      await installForge(pve, state.vmid, state.node, required("VELOCITY_STATUS_HOST"));
    }
    if (input.software === "Spigot") {
      await stage(job, "Building and verifying Spigot 26.3");
      await installSpigot(pve, state.vmid, state.node, required("VELOCITY_STATUS_HOST"));
    }
    if (input.software === "Custom") {
      if (!customUpload || !state.fingerprint) throw new Error("Custom JAR or backend identity is missing.");
      await stage(job, "Installing and verifying your custom JAR");
      await installCustom(pve, state.vmid, state.node, required("VELOCITY_STATUS_HOST"),
        required("HOSTING_CUSTOM_JAR_DIR"), customUpload,
        { id: state.id, ip: state.ip, fingerprint: state.fingerprint, key: state.maintenance.private });
    }
    if (input.software === "CustomZip") {
      if (!customUpload || !state.fingerprint || !job.custom_jar_entry) throw new Error("Custom ZIP or backend identity is missing.");
      await stage(job, "Installing and verifying your custom ZIP server");
      await installCustomZip(pve, state.vmid, state.node, required("VELOCITY_STATUS_HOST"),
        required("HOSTING_CUSTOM_JAR_DIR"), customUpload, job.custom_jar_entry,
        { id: state.id, ip: state.ip, fingerprint: state.fingerprint, key: state.maintenance.private });
    }
    const server = hosted(job, state, input.software);
    await stage(job, "Creating isolated file gateway accounts");
    state.sftp = true; save(state);
    const token = await gateway.token();
    await gateway.request("POST", "/users", gatewayUser(server, state.console.private, [state.console.public], true), token);
    await gateway.request("POST", "/users", gatewayUser(server, state.console.private, [], false), token);
    await stage(job, state.directPort ? "Adding direct TCP route" : "Adding Velocity route without restarting existing servers");
    state.route = true; save(state);
    if (state.directPort) await tcpGatewayRoute(pve, 128, { id: state.id, ip: state.ip, port: state.directPort });
    else await velocityRoute(pve, "bh-" + job.id, job.hostname, state.ip);
    await stage(job, `Verifying the routed ${input.software} server`);
    for (let attempt = 0; attempt < 90; attempt++) {
      try { await minecraftStatus(state.directPort ? "10.0.0.17" : required("VELOCITY_STATUS_HOST"),
        state.directPort ?? Number(required("VELOCITY_STATUS_PORT")), job.hostname, job.hostname); break; }
      catch (error) {
        if (attempt === 89) throw new Error("Routed Minecraft readiness check failed.", { cause: error });
        await delay(2000);
      }
    }
    await stage(job, "Publishing DNS and registering your server");
    state.dns = true; save(state);
    await dns.create("A", job.hostname, job.id);
    await dns.create("SRV", job.hostname, job.id, state.directPort);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO hosted_servers
        (id,owner_discord_id,name,software,version,address,vmid,vcpus,ram_mb,disk_gb,ssh_host,ssh_host_fingerprint,encrypted_ssh_key,direct_port)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [
        server.id, server.owner_discord_id, server.name, server.software, server.version, server.address,
        server.vmid, server.vcpus, server.ram_mb, server.disk_gb, server.ssh_host, server.ssh_host_fingerprint, server.encrypted_ssh_key, server.direct_port,
      ]);
      await client.query("UPDATE provisioning_jobs SET status='completed',stage='Ready',updated_at=NOW() WHERE id=$1", [job.id]);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { console.error("Final registration rollback failed:", job.id); }
      throw error;
    } finally { client.release(); }
    state.completed = true; save(state);
    console.info("Minecraft server provisioned:", { jobId: job.id, vmid: state.vmid, node: state.node });
  } catch (error) {
    console.error("Provisioning failed:", { jobId: job.id, reason: error instanceof Error ? error.message : "Unknown error",
      ...(error instanceof Error && error.cause instanceof Error ? { cause: error.cause.message } : {}) });
    if (state) {
      try {
        await captureProvisioningDiagnostics(pve, stateDirectory, state);
        console.info("Private provisioning diagnostics saved:", { jobId: job.id });
      } catch (diagnosticError) {
        console.error("Provisioning diagnostics unavailable:", { jobId: job.id,
          reason: diagnosticError instanceof Error ? diagnosticError.message : "Unknown error" });
      }
    }
    await fail(job, state, false);
  }
}
async function deletionTarget(server: HostedServer): Promise<DeletionTarget> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(server.id)) throw new Error("Invalid deletion server ID.");
  const filename = path.join(stateDirectory, "deletion-" + server.id + ".json");
  if (existsSync(filename)) {
    const target: unknown = JSON.parse(readFileSync(filename, "utf8"));
    if (!isDeletionTarget(target)) throw new Error("Invalid private deletion record.");
    return target;
  }
  let target: DeletionTarget | undefined;
  if (/^[a-f0-9-]{36}$/.test(server.id)) {
    const state = load(server.id);
    if (state?.completed && state.vmid === server.vmid && state.ip === server.ssh_host) {
      if (!state.fingerprint) throw new Error("Private backend identity is missing.");
      const original = (await database.query<ProvisioningJob>("SELECT * FROM provisioning_jobs WHERE id=$1", [server.id])).rows[0];
      if (!original || original.status !== "completed" || original.owner_discord_id !== server.owner_discord_id ||
          original.hostname !== server.address || original.software !== server.software ||
          usesDirectGateway(original.software) !== (state.directPort !== undefined) ||
          (server.direct_port ?? undefined) !== state.directPort) throw new Error("Original provisioning ownership is not verified.");
      const records: DeletionTarget["dnsRecords"] = [];
      for (const name of [server.address, "_minecraft._tcp." + server.address]) {
        for (const entry of await dns.records(name)) {
          if (entry.comment !== "Blockhost job " + server.id) throw new Error("DNS is not owned by the original provisioning job.");
          records.push(entry);
        }
      }
      target = { id: server.id, owner: server.owner_discord_id, hostname: server.address, ip: server.ssh_host,
        fingerprint: state.fingerprint, vmid: state.vmid, node: state.node,
        vmName: "bh-" + server.id, vmDescription: "Blockhost job " + server.id, routeKey: "bh-" + server.id, dnsRecords: records,
        ...(state.directPort === undefined ? {} : { directPort: state.directPort }) };
    }
  }
  if (!target) {
    const adoptedFile = "/etc/blockhost-provisioner/adopted-servers.json";
    if (!existsSync(adoptedFile)) throw new Error("Operator-managed server needs a verified private deletion record.");
    const adopted: unknown = JSON.parse(readFileSync(adoptedFile, "utf8"));
    if (!Array.isArray(adopted) || !adopted.every(isDeletionTarget)) throw new Error("Invalid operator adoption records.");
    target = adopted.find(entry => entry.id === server.id);
  }
  if (!target) throw new Error("No private ownership record exists; no resources were deleted.");
  assertDeletionIdentity(target, server, [...protectedInfrastructureVmids, pve.template, velocityId]);
  savePrivate(filename, target);
  return target;
}
async function runDeletion(job: DeletionJob) {
  const updateStage = async (text: string) => {
    await database.query("UPDATE server_deletions SET stage=$2,updated_at=NOW() WHERE server_id=$1 AND status='running'", [job.server_id, text]);
    console.info("Server deletion stage:", { serverId: job.server_id, stage: text });
  };
  try {
    const server = (await database.query<HostedServer>("SELECT * FROM hosted_servers WHERE id=$1", [job.server_id])).rows[0];
    if (!server || server.owner_discord_id !== job.owner_discord_id || server.address !== job.hostname) throw new Error("Registered server ownership changed.");
    const target = await deletionTarget(server);
    await deleteServerResources(server, target, { pve, dns, gateway, velocityId,
      protectedVmids: [...protectedInfrastructureVmids, pve.template, velocityId],
      stage: updateStage, route: target => target.directPort ?
        tcpGatewayRoute(pve, 128, { id: target.id, ip: target.ip, port: target.directPort }, true) :
        velocityRoute(pve, target.routeKey, target.hostname, target.ip, true) });
    await updateStage("Removing registration and releasing resources");
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["hosting:" + server.owner_discord_id]);
      const removed = await client.query(`DELETE FROM hosted_servers
        WHERE id=$1 AND owner_discord_id=$2 AND vmid=$3 AND ssh_host=$4 RETURNING id`,
      [server.id, server.owner_discord_id, server.vmid, server.ssh_host]);
      if (removed.rowCount !== 1) throw new Error("Server registration changed during deletion.");
      await client.query("UPDATE provisioning_jobs SET status='deleted',stage='Server permanently deleted',cleanup_complete=true,updated_at=NOW() WHERE id=$1", [server.id]);
      await client.query("UPDATE server_deletions SET status='completed',stage='Server permanently deleted',error=NULL,updated_at=NOW() WHERE server_id=$1", [server.id]);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { console.error("Deletion registration rollback failed:", job.server_id); }
      throw error;
    } finally { client.release(); }
    releaseDeletedJournal(server.id);
    console.info("Server permanently deleted:", { serverId: job.server_id, actorId: job.actor_discord_id });
  } catch (error) {
    console.error("Server deletion failed:", { serverId: job.server_id, reason: error instanceof Error ? error.message : "Unknown error" });
    const current = (await database.query<DeletionJob>("SELECT * FROM server_deletions WHERE server_id=$1", [job.server_id])).rows[0];
    if (current?.status === "completed") {
      releaseDeletedJournal(job.server_id);
      return;
    }
    await database.query("UPDATE server_deletions SET status='failed',stage='Deletion paused; retry or contact an administrator',error=$2,updated_at=NOW() WHERE server_id=$1",
      [job.server_id, "Deletion failed during " + (current?.stage ?? job.stage) + ". Some resources may already be removed; remaining resources are reserved."]);
  }
}
function releaseDeletedJournal(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  const state = load(id);
  if (state && !state.cleaned) { state.cleaned = true; save(state); }
}
async function main() {
  const lock = await database.connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    const acquired = (await lock.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(41928) AS acquired")).rows[0].acquired;
    if (!acquired) throw new Error("Another provisioner is already running.");
    await pve.capacities();
    const heartbeat = async () => { await database.query("INSERT INTO provisioning_worker(id) VALUES(1) ON CONFLICT(id) DO UPDATE SET updated_at=NOW()"); };
    timer = setInterval(() => { void heartbeat().catch(() => { console.error("Provisioner heartbeat failed."); }); }, 5000);
    const interrupted = (await database.query<ProvisioningJob>(
      "SELECT * FROM provisioning_jobs WHERE status='running' OR (status='failed' AND NOT cleanup_complete) ORDER BY created_at")).rows;
    for (const job of interrupted) await fail(job, load(job.id), job.status === "running");
    const interruptedDeletions = (await database.query<DeletionJob>("SELECT * FROM server_deletions WHERE status='running' ORDER BY created_at")).rows;
    for (const job of interruptedDeletions) await runDeletion(job);
    const completedDeletions = (await database.query<Pick<DeletionJob, "server_id">>("SELECT server_id FROM server_deletions WHERE status='completed'")).rows;
    for (const job of completedDeletions) releaseDeletedJournal(job.server_id);
    await heartbeat();
    for (;;) {
      const deletion = (await database.query<DeletionJob>(`UPDATE server_deletions SET status='running',stage='Starting deletion',updated_at=NOW()
        WHERE server_id=(SELECT server_id FROM server_deletions WHERE status='queued' ORDER BY created_at LIMIT 1) RETURNING *`)).rows[0];
      if (deletion) { await runDeletion(deletion); continue; }
      const job = (await database.query<ProvisioningJob>(`UPDATE provisioning_jobs SET status='running',stage='Starting',updated_at=NOW()
        WHERE id=(SELECT id FROM provisioning_jobs WHERE status='queued' ORDER BY created_at LIMIT 1) RETURNING *`)).rows[0];
      if (job) await run(job); else await delay(2000);
    }
  } finally { clearInterval(timer); lock.release(); await database.end(); }
}
main().catch((error: unknown) => { console.error("Provisioner stopped:", error instanceof Error ? error.message : "Unknown error"); process.exitCode = 1; });
