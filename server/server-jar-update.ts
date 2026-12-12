import { PoolClient } from "pg";

export type JarUpdatePhase = "preparing" | "stopping" | "installing" | "starting";
export interface JarUpdateJob {
  id: string;
  server_id: string;
  owner_discord_id: string;
  actor_discord_id: string;
  vmid: number;
  ssh_host: string;
  ssh_host_fingerprint: string;
  software: "Paper" | "Purpur" | "Vanilla" | "Spigot" | "Custom";
  from_version: string;
  to_version: string;
  status: "queued" | "running" | "failed" | "completed";
  phase: JarUpdatePhase;
  was_running: boolean | null;
  original_sha256: string | null;
  target_sha256: string | null;
}

export const jarUpdateSchema = `
  CREATE TABLE IF NOT EXISTS server_jar_updates (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL,
    owner_discord_id TEXT NOT NULL,
    actor_discord_id TEXT NOT NULL,
    vmid INTEGER NOT NULL,
    ssh_host TEXT NOT NULL,
    ssh_host_fingerprint TEXT NOT NULL,
    software TEXT NOT NULL CHECK(software IN ('Paper','Purpur','Vanilla','Spigot','Custom')),
    from_version TEXT NOT NULL,
    to_version TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','failed','completed')),
    phase TEXT NOT NULL DEFAULT 'preparing' CHECK(phase IN ('preparing','stopping','installing','starting')),
    was_running BOOLEAN,
    original_sha256 TEXT,
    target_sha256 TEXT,
    stage TEXT NOT NULL DEFAULT 'Waiting for update worker',
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((phase = 'preparing' AND was_running IS NULL AND original_sha256 IS NULL AND target_sha256 IS NULL)
      OR (phase <> 'preparing' AND was_running IS NOT NULL AND original_sha256 IS NOT NULL AND target_sha256 IS NOT NULL
        AND original_sha256 ~ '^[a-f0-9]{64}$' AND target_sha256 ~ '^[a-f0-9]{64}$'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS server_jar_updates_pending
    ON server_jar_updates(server_id) WHERE status IN ('queued','running','failed');
`;

interface PreparedJar {
  wasRunning: boolean;
  originalSha256: string;
  targetSha256: string;
}

export interface JarUpdateOperations {
  // Preparation must not alter the live server and must leave the verified artifact durable.
  prepare(job: JarUpdateJob): Promise<PreparedJar>;
  // These operations must be safe to repeat after an uncertain response.
  stop(job: JarUpdateJob): Promise<void>;
  // Accept only the recorded original or target hash, and atomically install the verified target.
  install(job: JarUpdateJob): Promise<void>;
  start(job: JarUpdateJob): Promise<void>;
}

function assertPrepared(job: JarUpdateJob): void {
  if (typeof job.was_running !== "boolean" ||
      typeof job.original_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(job.original_sha256) ||
      typeof job.target_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(job.target_sha256)) {
    throw new Error("The update journal does not contain a verified cutover state.");
  }
}

async function assertIdentity(client: PoolClient, job: JarUpdateJob): Promise<void> {
  const result = await client.query(`SELECT j.id FROM server_jar_updates j
    JOIN hosted_servers h ON h.id=j.server_id
    WHERE j.id=$1 AND j.status='running' AND j.phase=$2 AND j.server_id=$3 AND j.owner_discord_id=$4
      AND j.vmid=$5 AND j.ssh_host=$6 AND j.ssh_host_fingerprint=$7 AND j.software=$8
      AND j.from_version=$9 AND j.to_version=$10
      AND j.was_running IS NOT DISTINCT FROM $11
      AND j.original_sha256 IS NOT DISTINCT FROM $12 AND j.target_sha256 IS NOT DISTINCT FROM $13
      AND h.owner_discord_id=j.owner_discord_id AND h.vmid=j.vmid AND h.ssh_host=j.ssh_host
      AND h.ssh_host_fingerprint=j.ssh_host_fingerprint AND h.software=j.software AND h.version=j.from_version`,
  [job.id, job.phase, job.server_id, job.owner_discord_id, job.vmid, job.ssh_host, job.ssh_host_fingerprint,
    job.software, job.from_version, job.to_version, job.was_running, job.original_sha256, job.target_sha256]);
  if (result.rows.length !== 1) throw new Error("Server identity, version or update journal changed.");
}

async function advance(client: PoolClient, job: JarUpdateJob, next: JarUpdatePhase, stage: string, prepared?: PreparedJar): Promise<JarUpdateJob> {
  const result = await client.query<JarUpdateJob>(`UPDATE server_jar_updates
    SET phase=$3,stage=$4,was_running=COALESCE($5,was_running),
      original_sha256=COALESCE($6,original_sha256),target_sha256=COALESCE($7,target_sha256),updated_at=NOW()
    WHERE id=$1 AND phase=$2 AND status='running' RETURNING *`,
  [job.id, job.phase, next, stage, prepared?.wasRunning ?? null, prepared?.originalSha256 ?? null, prepared?.targetSha256 ?? null]);
  if (result.rows.length !== 1) throw new Error("The update journal changed unexpectedly.");
  return result.rows[0];
}

async function complete(client: PoolClient, job: JarUpdateJob): Promise<void> {
  await client.query("BEGIN");
  try {
    const updated = await client.query(`UPDATE hosted_servers SET version=$1
      WHERE id=$2 AND owner_discord_id=$3 AND vmid=$4 AND ssh_host=$5 AND ssh_host_fingerprint=$6
        AND software=$7 AND version=$8 RETURNING id`,
    [job.to_version, job.server_id, job.owner_discord_id, job.vmid, job.ssh_host, job.ssh_host_fingerprint, job.software, job.from_version]);
    if (updated.rowCount !== 1) throw new Error("Server identity or version changed during the update.");
    const completed = await client.query(`UPDATE server_jar_updates SET status='completed',stage='Update complete',error=NULL,updated_at=NOW()
      WHERE id=$1 AND phase='starting' AND status='running' RETURNING id`, [job.id]);
    if (completed.rowCount !== 1) throw new Error("The update journal changed unexpectedly.");
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch (rollbackError) {
      console.error("Could not roll back server update registration:", rollbackError instanceof Error ? rollbackError.message : "Unknown error");
    }
    throw error;
  }
}

// The caller must hold the hosted-server advisory lock for the entire operation.
export async function runJarUpdate(client: PoolClient, job: JarUpdateJob, operations: JarUpdateOperations): Promise<void> {
  if (job.status !== "running") throw new Error("Only a running update can be processed.");
  await assertIdentity(client, job);
  if (job.phase === "preparing") {
    const prepared = await operations.prepare(job);
    const checked = { ...job, was_running: prepared.wasRunning,
      original_sha256: prepared.originalSha256, target_sha256: prepared.targetSha256 };
    assertPrepared(checked);
    job = await advance(client, job, "stopping", "Stopping the server", prepared);
  }
  assertPrepared(job);
  if (job.phase === "stopping") {
    await assertIdentity(client, job);
    await operations.stop(job);
    job = await advance(client, job, "installing", "Installing the verified server JAR");
  }
  if (job.phase === "installing") {
    await assertIdentity(client, job);
    await operations.install(job);
    job = await advance(client, job, "starting", job.was_running ? "Starting the server" : "Finalizing the update");
  }
  if (job.phase !== "starting") throw new Error("Unknown server update phase.");
  await assertIdentity(client, job);
  if (job.was_running) await operations.start(job);
  else await operations.stop(job);
  await complete(client, job);
}
