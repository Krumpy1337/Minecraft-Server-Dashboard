import assert from "node:assert/strict";
import test, { TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { PassThrough, Readable } from "node:stream";
import https = require("node:https");
import express from "express";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { Pool } from "pg";
import * as TOML from "@iarna/toml";
import { addressPool, createProvisioningRouter, creationInput, enforcePlan } from "./provisioning";
import { changeVelocityRoute, InfrastructureApi, installCustomZip, installForge, installPurpur, installSpigot, installVanilla, NodeCapacity, prepareProvisionedGuest, Proxmox, selectNode, velocityRoute } from "./provisioning-provider";
import * as customUpload from "./custom-jar";
import { captureProvisioningDiagnostics } from "./provisioning-diagnostics";

const request = { requestId: "12345678-1234-4123-8123-123456789abc", name: " My server ", slug: "my-server",
  vcpus: 4, ramMb: 4096, diskGb: 32, eulaAccepted: true };
const plan = { max_servers: 2, max_vcpus_per_server: 6, max_ram_mb_per_server: 8192, max_disk_gb_per_server: 40 };
test("custom ZIP provisioning verifies the archive, transfers it, then starts the installed JAR", async (t) => {
  const events: string[] = [];
  t.mock.method(customUpload, "customZipJars", async () => ["pack/server.jar"]);
  t.mock.method(customUpload, "transferCustomJar", async (...[, upload, , , , remote]: Parameters<typeof customUpload.transferCustomJar>) => {
    assert.equal(upload.kind, "zip"); assert.match(remote, /\.zip$/); events.push("transfer");
  });
  const pve = { async guest(_id: number, script: string) {
    events.push(script);
    return script.startsWith("systemctl show") ? "Result=success\nActiveState=active\n" : "";
  } };
  const upload = { id: "12345678-1234-4123-8123-123456789abc", size: 1024 ** 3, sha256: "a".repeat(64) };
  const backend = { id: "22345678-1234-4123-8123-123456789abc", ip: "10.0.0.45", fingerprint: "unused", key: "unused" };
  await installCustomZip(pve, 120, "pve02", "10.0.0.51", "/tmp", upload, "pack/server.jar", backend);
  assert.match(events[0], /systemctl stop minecraft\.service/);
  assert.equal(events[1], "transfer");
  assert.match(events[2], /sha256sum --check[\s\S]*systemd-run/);
  assert.match(events[3], /systemctl show/);
  assert.match(events[4], /systemctl start minecraft\.service/);
  events.length = 0;
  await assert.rejects(installCustomZip(pve, 120, "pve02", "10.0.0.51", "/tmp", upload, "missing.jar", backend));
  assert.equal(events.length, 0);
});
test("creation requires explicit consent, bounded resources and an isolated hostname", () => {
  assert.equal(creationInput(request).name, "My server");
  assert.equal(creationInput(request).software, "Paper");
  assert.equal(creationInput({ ...request, software: "Purpur" }).software, "Purpur");
  assert.equal(creationInput({ ...request, software: "Vanilla" }).software, "Vanilla");
  assert.equal(creationInput({ ...request, software: "Forge" }).software, "Forge");
  assert.equal(creationInput({ ...request, software: "Spigot" }).software, "Spigot");
  for (const change of [{ eulaAccepted: false }, { eulaAccepted: "true" }, { slug: "test" }, { slug: "../other" },
    { slug: "other.example" }, { requestId: "not-an-id" }, { ramMb: 2049 }, { vcpus: 9 }, { diskGb: 31 },
    { software: "Fabric" }, { software: "Other" }, { version: "1.21.4" }, { name: "name\nstop" }]) assert.throws(() => creationInput({ ...request, ...change }));
  assert.doesNotThrow(() => enforcePlan(creationInput(request), plan, 1));
  assert.throws(() => enforcePlan(creationInput(request), plan, 2), /pending/);
  assert.throws(() => enforcePlan(creationInput({ ...request, diskGb: 48 }), plan, 0), /resources/);
  assert.throws(() => enforcePlan(creationInput(request), undefined, 0), /assigned/);
});
test("Purpur installation verifies the pinned download before replacing and restarting the server JAR", async () => {
  const scripts: string[] = [];
  const pve = { async guest(id: number, script: string, node: string) {
    assert.equal(id, 120); assert.equal(node, "pve02"); scripts.push(script); return "";
  } };
  await installPurpur(pve, 120, "pve02");
  assert.equal(scripts.length, 2);
  assert.match(scripts[0], /api\.purpurmc\.org\/v2\/purpur\/26\.3\/2661\/download/);
  assert.match(scripts[0], /sha256sum --check/);
  assert.match(scripts[1], /sha256sum --check[\s\S]*systemctl stop[\s\S]*install -o root[\s\S]*systemctl start/);
  scripts.length = 0;
  await assert.rejects(installPurpur({ async guest(_id, script) { scripts.push(script); throw new Error("download failed"); } }, 120, "pve02"), /download failed/);
  assert.equal(scripts.length, 1);
});
test("vanilla provisioning verifies the official JAR and enables online authentication behind the direct gateway", async () => {
  const scripts: string[] = [];
  const pve = { async guest(_id: number, script: string) { scripts.push(script); return ""; } };
  await installVanilla(pve, 120, "pve02", "10.0.0.51");
  assert.equal(scripts.length, 3);
  assert.match(scripts[0], /piston-data\.mojang\.com/);
  assert.match(scripts[0], /sha256sum --check/);
  assert.match(scripts[1], /online-mode=true/);
  assert.match(scripts[1], /paper_config\.unlink\(\)/);
  assert.match(scripts[1], /ip saddr 10\.0\.0\.17 tcp dport 25565/);
  assert.match(scripts[1], /nft --check[\s\S]*reload minecraft-firewall\.service/);
  assert.match(scripts[2], /sha256sum --check[\s\S]*systemctl start/);
  scripts.length = 0;
  await assert.rejects(installVanilla(pve, 120, "pve02", "10.0.0.51;bad"), /Invalid/);
  assert.equal(scripts.length, 0);
});
test("Forge installation verifies its installer and uses its generated server arguments", async () => {
  const scripts: string[] = [];
  const pve = { async guest(_id: number, script: string) {
    scripts.push(script);
    return script.startsWith("systemctl show") ? "Result=success\nActiveState=active\n" : "";
  } };
  await installForge(pve, 120, "pve02", "10.0.0.51");
  assert.equal(scripts.length, 5);
  assert.match(scripts[0], /maven\.minecraftforge\.net[\s\S]*sha256sum --check/);
  assert.match(scripts[1], /online-mode=true[\s\S]*ip saddr 10\.0\.0\.17/);
  assert.match(scripts[2], /--uid=minecraft[\s\S]*--installServer/);
  assert.match(scripts[4], /--onlyCheckJava[\s\S]*unix_args\.txt[\s\S]*systemctl start/);
  scripts.length = 0;
  await assert.rejects(installForge({ async guest(_id, script) {
    scripts.push(script);
    return script.startsWith("systemctl show") ? "Result=exit-code\nActiveState=failed\n" : "";
  } }, 120, "pve02", "10.0.0.51"), /installation failed/);
  assert.equal(scripts.length, 4);
});
test("Spigot builds with verified official tools and checks pinned source revisions before installation", async () => {
  const scripts: string[] = [];
  const pve = { async guest(_id: number, script: string) {
    scripts.push(script);
    return script.startsWith("systemctl show") ? "Result=success\nActiveState=active\n" : "";
  } };
  await installSpigot(pve, 120, "pve02", "10.0.0.51");
  assert.equal(scripts.length, 6);
  assert.match(scripts[0], /SpigotMC\/BuildTools[\s\S]*sha256sum --check/);
  assert.match(scripts[2], /online-mode=true[\s\S]*ip saddr 10\.0\.0\.17/);
  assert.match(scripts[3], /--uid=minecraft[\s\S]*--rev 26\.3/);
  assert.match(scripts[5], /git -C .*BuildData rev-parse HEAD[\s\S]*git -C .*Spigot rev-parse HEAD[\s\S]*install -o root/);
  scripts.length = 0;
  await assert.rejects(installSpigot({ async guest(_id, script) {
    scripts.push(script);
    return script.startsWith("systemctl show") ? "Result=exit-code\nActiveState=failed\n" : "";
  } }, 120, "pve02", "10.0.0.51"), /installation failed/);
  assert.equal(scripts.length, 5);
});
test("provisioning address reservations stay inside one explicitly bounded network", () => {
  const pool = addressPool("10.0.0.201", "10.0.0.220");
  assert.equal(pool.length, 20);
  assert.equal(pool[19], "10.0.0.220");
  for (const [start, end] of [["10.0.0.1", "10.0.0.4"], ["10.0.0.201", "10.0.1.220"], ["10.0.0.220", "10.0.0.201"], ["::1", "::2"]]) {
    assert.throws(() => addressPool(start, end));
  }
});
const capacity: NodeCapacity = { node: "pve02", cpus: 32, cpu: 0.1, totalRamMb: 65536, freeRamMb: 49152, freeDiskGb: 100 };
test("placement spreads work using both projected CPU and RAM pressure", () => {
  assert.equal(selectNode([{ ...capacity, cpu: 0.7 }, { ...capacity, node: "pve03" }], 4, 4096, 32).node, "pve03");
  assert.equal(selectNode([{ ...capacity, freeRamMb: 8192 }, { ...capacity, node: "pve03" }], 4, 4096, 32).node, "pve03");
  assert.equal(selectNode([{ ...capacity, node: "pve03", cpu: 0.7 }, capacity], 4, 4096, 32).node, "pve02");
  assert.equal(selectNode([capacity, { ...capacity, node: "pve03", cpu: 0, freeRamMb: capacity.freeRamMb - 128 }], 4, 4096, 32).node, "pve03");
});
test("placement rejects insufficient CPU, RAM headroom or shared disk space", () => {
  for (const candidate of [{ ...capacity, cpus: 2 }, { ...capacity, cpu: 0.9 },
    { ...capacity, freeRamMb: 6143 }, { ...capacity, freeDiskGb: 33 }]) {
    assert.throws(() => selectNode([candidate], 4, 4096, 32), /Neither/);
  }
  assert.equal(selectNode([{ ...capacity, freeRamMb: 6144, freeDiskGb: 34 }], 4, 4096, 32).node, "pve02");
});
test("Proxmox DELETE parameters use the query string, never a rejected request body", async (t) => {
  const calls: Array<{ url: URL; body: string }> = [];
  t.mock.method(https, "request", (url: URL, _options: unknown, callback: (response: Readable & { statusCode: number }) => void) => {
    const request = new PassThrough();
    const captured = { url, body: "" };
    calls.push(captured);
    request.on("data", (chunk: Buffer) => { captured.body += chunk.toString(); });
    queueMicrotask(() => callback(Object.assign(Readable.from(['{"data":null}']), { statusCode: 200 })));
    return request;
  });
  const api = new InfrastructureApi(new URL("https://proxmox.example.invalid/api2/json"), "fixture");
  await api.call("DELETE", "/nodes/pve03/qemu/120", { purge: 1, "destroy-unreferenced-disks": 1 }, true);
  assert.equal(calls[0].url.searchParams.get("purge"), "1");
  assert.equal(calls[0].url.searchParams.get("destroy-unreferenced-disks"), "1");
  assert.equal(calls[0].body, "");
});
function proxmoxFixture(t: TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), "blockhost-placement-"));
  const certificate = path.join(directory, "ca.pem");
  writeFileSync(certificate, rootCertificates[0]);
  const settings = { HOSTING_PROXMOX_NODES: "pve02,pve03", HOSTING_PROXMOX_URL: "https://proxmox.example.invalid/api2/json",
    HOSTING_PROXMOX_TLS_NAME: "proxmox.example.invalid", HOSTING_PROXMOX_CA_FILE: certificate,
    HOSTING_PROXMOX_TOKEN_ID: "fixture", HOSTING_PROXMOX_TOKEN_SECRET: "fixture" };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(certificate); rmdirSync(directory);
  });
  return new Proxmox();
}
test("cross-node VM and task operations follow their actual nodes; incomplete audit never silently falls back", async (t) => {
  const pve = proxmoxFixture(t);
  const calls: string[] = [];
  t.mock.method(pve, "call", async (_method: string, suffix: string) => {
    calls.push(suffix);
    if (suffix === "/cluster/resources?type=vm") return [{ vmid: 9001, type: "qemu", node: "pve03" }];
    if (suffix.endsWith("/config")) return { template: 1 };
    if (suffix.endsWith("/status") && suffix.includes("/tasks/")) return { status: "stopped", exitstatus: "OK" };
    throw new Error("Permission denied on pve03.");
  });
  await pve.config(9001, await pve.vmNode(9001));
  await pve.task("UPID:pve03:0001:fixture");
  assert.ok(calls.includes("/nodes/pve03/qemu/9001/config"));
  assert.ok(calls.some((call) => call.startsWith("/nodes/pve03/tasks/")));
  await assert.rejects(pve.task("UPID:pve04:0001:fixture"), /out-of-scope/);
  await assert.rejects(pve.capacities(), /Permission denied/);
  t.mock.method(pve, "call", async () => []);
  assert.equal(await pve.vmExists(120, "pve03"), false);
  t.mock.method(pve, "call", async () => [{ vmid: 120, type: "qemu", node: "pve02" }]);
  await assert.rejects(pve.vmExists(120, "pve03"), /differs/);
  t.mock.method(pve, "call", async () => [{ vmid: 120, type: "qemu", node: "pve03" }]);
  assert.equal(await pve.vmExists(120, "pve03"), true);
  t.mock.method(pve, "call", async () => [{ invalid: true }]);
  await assert.rejects(pve.vmExists(120, "pve03"), /Invalid/);
  process.env.HOSTING_VELOCITY_VMID = "116";
  t.after(() => { delete process.env.HOSTING_VELOCITY_VMID; });
  t.mock.method(pve, "vmNode", async () => "pve03");
  let update = "";
  t.mock.method(pve, "guest", async (_id: number, script: string) => {
    if (script.startsWith("cat ")) return '[servers]\ntry=[]\n[forced-hosts]\n';
    update = script;
    throw new Error("Write failed");
  });
  await assert.rejects(velocityRoute(pve, "bh-new", "new.krumpy.xyz", "10.0.0.202"), /Write failed/);
  assert.ok(update.startsWith("set -euo pipefail\n/usr/bin/python3"));
  assert.ok(!update.includes("/usr/bin/node"));
});
test("cloned disks must become visible on the target node before startup", async (t) => {
  const pve = proxmoxFixture(t);
  const boot = "truenas:121/vm-121-disk-0.qcow2", seed = "truenas:121/vm-121-cloudinit.qcow2";
  t.mock.method(pve, "config", async () => ({ ide0: boot + ",size=32G", ide2: seed + ",media=cdrom" }));
  const timeout = global.setTimeout;
  t.mock.method(global, "setTimeout", (callback: () => void) => timeout(callback, 0));
  let polls = 0;
  t.mock.method(pve, "call", async (_method: string, suffix: string) => {
    assert.equal(suffix, "/nodes/pve03/storage/truenas/content?content=images&vmid=121");
    polls++;
    return polls === 1 ? [] : polls === 2 ? [{ volid: boot }] : [{ volid: boot }, { volid: seed }];
  });
  await pve.waitForCloneDisks(121, "pve03");
  assert.equal(polls, 3);
  polls = 0;
  t.mock.method(pve, "call", async () => { polls++; return [{ volid: boot }]; });
  await assert.rejects(pve.waitForCloneDisks(121, "pve03"), /did not become visible/);
  assert.equal(polls, 45);
  polls = 0;
  t.mock.method(pve, "call", async () => { polls++; throw new Error("Permission denied"); });
  await assert.rejects(pve.waitForCloneDisks(121, "pve03"), /Permission denied/);
  assert.equal(polls, 1);
  t.mock.method(pve, "config", async () => ({ ide0: "truenas:118/other.qcow2", ide2: seed }));
  await assert.rejects(pve.waitForCloneDisks(121, "pve03"), /Unexpected cloned disk/);
});
test("guest initialization reboots only when kernel modules are missing and verifies the new boot", async (t) => {
  const pve = proxmoxFixture(t);
  const boot1 = "12345678-1234-4123-8123-123456789abc", boot2 = "12345678-1234-4123-8123-123456789abd";
  const fingerprint = "A".repeat(43);
  const output = (boot: string, modules: string, pin = fingerprint) => `boot_id=${boot}\nmodules=${modules}\n256 SHA256:${pin} host (ED25519)\n`;
  let guestCalls = 0, reboots = 0, announced = 0;
  t.mock.method(pve, "guest", async () => { guestCalls++; return output(boot1, "present"); });
  t.mock.method(pve, "call", async (_method: string, suffix: string) => {
    assert.equal(suffix, "/nodes/pve02/qemu/121/status/reboot"); reboots++; return "UPID:pve02:test";
  });
  t.mock.method(pve, "task", async (task: unknown) => { assert.equal(task, "UPID:pve02:test"); });
  assert.equal(await prepareProvisionedGuest(pve, 121, "pve02", async () => { announced++; }), fingerprint);
  assert.equal(reboots, 0); assert.equal(announced, 0);
  const timer = global.setTimeout;
  t.mock.method(global, "setTimeout", (callback: () => void) => timer(callback, 0));
  guestCalls = 0;
  t.mock.method(pve, "guest", async () => {
    guestCalls++; return guestCalls <= 2 ? output(boot1, "missing") : output(boot2, "present");
  });
  assert.equal(await prepareProvisionedGuest(pve, 121, "pve02", async () => { announced++; }), fingerprint);
  assert.equal(guestCalls, 3); assert.equal(reboots, 1); assert.equal(announced, 1);
  guestCalls = 0;
  t.mock.method(pve, "guest", async () => ++guestCalls === 1 ? output(boot1, "missing") : output(boot2, "present", "B".repeat(43)));
  await assert.rejects(prepareProvisionedGuest(pve, 121, "pve02", async () => {}), /identity changed/);
  guestCalls = 0;
  t.mock.method(pve, "guest", async () => ++guestCalls === 1 ? output(boot1, "missing") : output(boot2, "missing"));
  await assert.rejects(prepareProvisionedGuest(pve, 121, "pve02", async () => {}), /modules are still missing/);
});
test("failure diagnostics are private and only collected from the job-owned VM", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "blockhost-diagnostics-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const state = { id: "12345678-1234-4123-8123-123456789abc", vmid: 121, node: "pve02" };
  let name = "bh-" + state.id, calls = 0;
  const pve = {
    async vmExists() { return true; },
    async config() { return { name, description: "Blockhost job " + state.id }; },
    async guest(id: number, script: string, node: string) {
      assert.equal(id, state.vmid); assert.equal(node, state.node);
      assert.match(script, /systemctl show minecraft\.service/);
      assert.match(script, /journalctl -u minecraft\.service/);
      calls++; return "backend failure";
    },
  };
  await captureProvisioningDiagnostics(pve, directory, state);
  const file = path.join(directory, state.id + ".diagnostics.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).output, "backend failure");
  name = "another-vm";
  await assert.rejects(captureProvisioningDiagnostics(pve, directory, state), /ownership/);
  assert.equal(calls, 1);
});
test("proxy route updates preserve existing servers and refuse route/hostname collisions", () => {
  const before = `[servers]\ntry=[]\ntest="10.0.0.102:25565"\n[forced-hosts]\n"test.krumpy.xyz"=["test"]\n[advanced]\n"connection-timeout"=5000\n`;
  const after = changeVelocityRoute(before, "bh-new", "new.krumpy.xyz", "10.0.0.201", false);
  const config = TOML.parse(after);
  assert.deepEqual(TOML.parse(changeVelocityRoute(after, "bh-new", "new.krumpy.xyz", "10.0.0.201", true)), TOML.parse(before));
  assert.deepEqual(config.advanced, TOML.parse(before).advanced);
  assert.throws(() => changeVelocityRoute(before, "test", "new.krumpy.xyz", "10.0.0.201", false), /differs/);
  assert.throws(() => changeVelocityRoute(before, "bh-new", "test.krumpy.xyz", "10.0.0.201", true), /another/);
  assert.throws(() => changeVelocityRoute(before.replace("try=[]", 'try=["test"]'), "bh-new", "new.krumpy.xyz", "10.0.0.201", false), /isolated/);
  assert.throws(() => changeVelocityRoute(before, "test", "different.krumpy.xyz", "10.0.0.102", true), /shared/);
});

test("provisioning requires an administrator-assigned plan for both availability and creation", async (t) => {
  const owner = "477366778453032981", other = "477366778453032982";
  const settings = { HOSTING_ENABLED: "true" };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const pool = new Pool();
  const statements: string[] = [];
  t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
    statements.push(sql);
    if (sql.includes("service_plans")) return { rows: values?.[0] === owner ? [{ ...plan, name: "Test plan" }] : [] };
    if (sql.includes("COUNT")) return { rows: [{ count: 0 }] };
    return { rows: sql.includes("FROM provisioning_worker") ? [{ ready: 1 }] : [] };
  });
  t.mock.method(pool, "connect", async () => ({ query: pool.query.bind(pool), release() {} }));
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, res, next) => {
    const id = req.get("X-Test-User");
    if (!id) { res.sendStatus(401); return; }
    req.user = { id, username: id, avatar: null };
    next();
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
    listener.closeIdleConnections();
  }));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  assert.equal((await fetch(url + "/config")).status, 401);
  assert.equal((await (await fetch(url + "/config", { headers: { "X-Test-User": owner } })).json()).enabled, true);
  const hidden = await (await fetch(url + "/config", { headers: { "X-Test-User": other } })).json();
  assert.equal(hidden.enabled, false); assert.equal(hidden.workerReady, false);
  const denied = await fetch(url + "/jobs", { method: "POST",
    headers: { "X-Test-User": other, "Content-Type": "application/json", "X-Blockhost-Request": "provision" },
    body: JSON.stringify(request) });
  assert.equal(denied.status, 403);
  assert.ok(!statements.some(sql => sql.includes("INSERT INTO provisioning_jobs")));
});

test("creation persists the selected software and rejects changing it on an idempotent retry", async t => {
  const previous = process.env.HOSTING_ENABLED;
  process.env.HOSTING_ENABLED = "true";
  t.after(() => { if (previous === undefined) delete process.env.HOSTING_ENABLED; else process.env.HOSTING_ENABLED = previous; });
  const pool = new Pool();
  let saved: Record<string, unknown> | undefined;
  t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
    if (sql.includes("owner_discord_id=$1 AND request_id=$2")) return { rows: saved ? [saved] : [] };
    if (sql.includes("FROM provisioning_worker")) return { rows: [{}] };
    if (sql.includes("JOIN service_plans")) return { rows: [plan] };
    if (sql.includes("COUNT")) return { rows: [{ count: 0 }] };
    if (sql.includes("INSERT INTO provisioning_jobs")) {
      saved = { id: values?.[0], owner_discord_id: values?.[1], request_id: values?.[2], name: values?.[3],
        hostname: values?.[4], vcpus: values?.[5], ram_mb: values?.[6], disk_gb: values?.[7], software: values?.[8],
        status: "queued", stage: "Waiting", cleanup_complete: false, created_at: new Date(), updated_at: new Date() };
      return { rows: [saved] };
    }
    return { rows: [] };
  });
  t.mock.method(pool, "connect", async () => ({ query: pool.query.bind(pool), release() {} }));
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, _res, next) => {
    req.user = { id: "owner", username: "owner", avatar: null }; next();
  }));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve()); listener.closeIdleConnections();
  }));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/jobs`;
  const submit = (software: string) => fetch(url, { method: "POST",
    headers: { "Content-Type": "application/json", "X-Blockhost-Request": "provision" },
    body: JSON.stringify({ ...request, software, version: "26.3" }) });
  assert.equal((await submit("Purpur")).status, 202);
  assert.equal(saved?.software, "Purpur");
  assert.equal((await submit("Purpur")).status, 200);
  assert.equal((await submit("Paper")).status, 409);
});

test("clearing notices requires authentication, same-origin requests and valid versions", async (t) => {
  const pool = new Pool();
  const calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
  t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => { calls.push({ sql, values }); return { rows: [] }; });
  const app = express();
  app.use(express.json(), createProvisioningRouter(pool, (req, res, next) => {
    const id = req.get("X-Test-User");
    if (!id) { res.sendStatus(401); return; }
    req.user = { id, username: id, avatar: null }; next();
  }, new Set(["admin"])));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve()); listener.closeIdleConnections();
  }));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/notifications/clear`;
  const item = { kind: "deletion", id: "server-id", version: "2026-11-30T01:02:03.123456Z" };
  const request = (user: string, items: unknown[], extra: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { "X-Test-User": user, "Content-Type": "application/json",
      "X-Blockhost-Request": "clear-notifications", ...extra }, body: JSON.stringify({ items }),
  });
  assert.equal((await request("", [item])).status, 401);
  assert.equal((await request("owner", [item], { Origin: "https://evil.example" })).status, 403);
  assert.equal((await request("owner", [{ ...item, version: "bad" }])).status, 400);
  assert.equal((await request("owner", Array(21).fill(item))).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await request("owner", [item])).status, 200);
  assert.equal(calls[0].values?.[0], "owner");
  assert.equal(calls[0].values?.[2], false);
  assert.match(calls[0].sql, /j\.owner_discord_id=\$1/);
  assert.match(calls[0].sql, /j\.updated_at/);
  assert.equal((await request("admin", [item])).status, 200);
  assert.equal(calls[1].values?.[2], true);
});
