import assert from "node:assert/strict";
import test from "node:test";
import { PoolClient } from "pg";
import { JarUpdateJob, JarUpdateOperations, runJarUpdate } from "./server-jar-update";

const original = "a".repeat(64), target = "b".repeat(64);

function fixture(running = true) {
  let job: JarUpdateJob = {
    id: "update", server_id: "server", owner_discord_id: "owner", actor_discord_id: "owner",
    vmid: 118, ssh_host: "10.0.0.102", ssh_host_fingerprint: "fingerprint", software: "Paper",
    from_version: "26.2", to_version: "26.3", status: "running", phase: "preparing",
    was_running: null, original_sha256: null, target_sha256: null,
  };
  let liveHash = original, liveRunning = running, version = job.from_version;
  let snapshot: { job: JarUpdateJob; version: string } | undefined;
  const calls: string[] = [];
  let failAfter: string | undefined;
  const fail = (operation: string) => {
    calls.push(operation);
    if (failAfter === operation) { failAfter = undefined; throw new Error("Lost response after " + operation); }
  };
  const client = {
    async query(sql: string, values: unknown[] = []) {
      if (sql === "BEGIN") { snapshot = { job: { ...job }, version }; return { rows: [], rowCount: null }; }
      if (sql === "ROLLBACK") {
        if (snapshot) { job = snapshot.job; version = snapshot.version; snapshot = undefined; }
        return { rows: [], rowCount: null };
      }
      if (sql === "COMMIT") { snapshot = undefined; return { rows: [], rowCount: null }; }
      if (sql.includes("SELECT j.id FROM server_jar_updates")) {
        const valid = values[0] === job.id && values[1] === job.phase && job.status === "running" &&
          values[3] === job.owner_discord_id && values[4] === job.vmid && values[5] === job.ssh_host &&
          values[6] === job.ssh_host_fingerprint && values[7] === job.software &&
          values[8] === job.from_version && values[9] === job.to_version &&
          values[10] === job.was_running && values[11] === job.original_sha256 && values[12] === job.target_sha256 &&
          version === job.from_version;
        return { rows: valid ? [{ id: job.id }] : [], rowCount: valid ? 1 : 0 };
      }
      if (sql.includes("SET phase=$3")) {
        if (values[0] !== job.id || values[1] !== job.phase || job.status !== "running") return { rows: [], rowCount: 0 };
        job = { ...job, phase: values[2] as JarUpdateJob["phase"],
          was_running: values[4] === null ? job.was_running : values[4] as boolean,
          original_sha256: values[5] === null ? job.original_sha256 : values[5] as string,
          target_sha256: values[6] === null ? job.target_sha256 : values[6] as string };
        fail("advance-" + job.phase);
        return { rows: [{ ...job }], rowCount: 1 };
      }
      if (sql.includes("UPDATE hosted_servers SET version")) {
        if (version !== values[7]) return { rows: [], rowCount: 0 };
        version = values[0] as string;
        return { rows: [{ id: job.server_id }], rowCount: 1 };
      }
      if (sql.includes("SET status='completed'")) {
        if (job.phase !== "starting" || job.status !== "running") return { rows: [], rowCount: 0 };
        job = { ...job, status: "completed" };
        fail("complete");
        return { rows: [{ id: job.id }], rowCount: 1 };
      }
      throw new Error("Unexpected query");
    },
  } as PoolClient;
  const operations: JarUpdateOperations = {
    async prepare() {
      fail("prepare");
      return { wasRunning: liveRunning, originalSha256: liveHash, targetSha256: target };
    },
    async stop() { liveRunning = false; fail("stop"); },
    async install(current) {
      if (liveHash !== current.original_sha256 && liveHash !== current.target_sha256) throw new Error("Unexpected live JAR");
      liveHash = target;
      fail("install");
    },
    async start() { liveRunning = true; fail("start"); },
  };
  return {
    client, operations, calls,
    job: () => ({ ...job }),
    state: () => ({ liveHash, liveRunning, version }),
    failAfter: (phase: string) => { failAfter = phase; },
    setLiveHash: (hash: string) => { liveHash = hash; },
    setRunning: (value: boolean) => { liveRunning = value; },
    setVersion: (value: string) => { version = value; },
  };
}

test("update resumes after uncertain stop, install and start without losing the recorded initial state", async () => {
  const f = fixture();
  for (const phase of ["stop", "install", "start"]) {
    f.failAfter(phase);
    await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Lost response/);
    assert.equal(f.state().version, "26.2");
  }
  await runJarUpdate(f.client, f.job(), f.operations);
  assert.deepEqual(f.state(), { liveHash: target, liveRunning: true, version: "26.3" });
  assert.equal(f.job().status, "completed");
  assert.equal(f.job().was_running, true);
  assert.deepEqual(f.calls.filter(call => ["stop", "install", "start"].includes(call)),
    ["stop", "stop", "install", "install", "start", "start"]);
});

test("journal transitions are durable before side effects and stopped servers stay stopped", async () => {
  const f = fixture(false);
  f.failAfter("advance-stopping");
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Lost response/);
  assert.equal(f.job().phase, "stopping");
  assert.ok(!f.calls.includes("stop"));
  await runJarUpdate(f.client, f.job(), f.operations);
  assert.equal(f.state().liveRunning, false);
  assert.ok(!f.calls.includes("start"));
  assert.equal(f.state().version, "26.3");
});

test("recovery restores the stopped state even if the guest started during an interruption", async () => {
  const f = fixture(false);
  f.failAfter("advance-starting");
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Lost response/);
  f.setRunning(true);
  await runJarUpdate(f.client, f.job(), f.operations);
  assert.equal(f.state().liveRunning, false);
  assert.equal(f.job().status, "completed");
});

test("changed live JAR or registration prevents completion without reporting success", async () => {
  const f = fixture();
  f.failAfter("stop");
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Lost response/);
  f.setLiveHash("c".repeat(64));
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Unexpected live JAR/);
  assert.equal(f.state().version, "26.2");
  assert.equal(f.job().phase, "installing");
  f.setLiveHash(original);
  f.setVersion("changed");
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /identity, version or update journal changed/);
  assert.equal(f.job().status, "running");
  assert.equal(f.state().version, "changed");
  assert.equal(f.state().liveHash, original);
});

test("registration and completion roll back together when recording completion fails", async () => {
  const f = fixture();
  f.failAfter("complete");
  await assert.rejects(runJarUpdate(f.client, f.job(), f.operations), /Lost response/);
  assert.equal(f.state().version, "26.2");
  assert.equal(f.job().status, "running");
  await runJarUpdate(f.client, f.job(), f.operations);
  assert.equal(f.state().version, "26.3");
  assert.equal(f.job().status, "completed");
});

test("invalid preparation and stale journals cannot stop or install a server", async () => {
  const f = fixture();
  await assert.rejects(runJarUpdate(f.client, f.job(), {
    ...f.operations,
    async prepare() { return { wasRunning: true, originalSha256: "invalid", targetSha256: target }; },
  }), /verified cutover state/);
  assert.equal(f.job().phase, "preparing");
  assert.ok(!f.calls.includes("stop"));

  const stale = f.job();
  f.failAfter("advance-stopping");
  await assert.rejects(runJarUpdate(f.client, stale, f.operations), /Lost response/);
  await assert.rejects(runJarUpdate(f.client, stale, f.operations), /update journal changed/);
  assert.ok(!f.calls.includes("stop"));
});
