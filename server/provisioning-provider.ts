import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { request } from "node:https";
import * as TOML from "@iarna/toml";
import { Client } from "ssh2";
import { sshOptions } from "./hosted-servers";
import { customJarLimit, customJarPath, customZipJars, transferCustomJar } from "./custom-jar";
import { zipArchiveLimit } from "./zip";

export function record(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export interface NodeCapacity {
  node: string; cpu: number; cpus: number; totalRamMb: number; freeRamMb: number; freeDiskGb: number;
}
export function selectNode(candidates: NodeCapacity[], vcpus: number, ramMb: number, diskGb: number): NodeCapacity {
  const eligible = candidates.filter((candidate) => candidate.cpus >= vcpus &&
    candidate.cpu + vcpus / candidate.cpus <= 1 &&
    candidate.freeRamMb >= ramMb + 2048 && candidate.freeDiskGb >= diskGb + 2);
  const pressure = (candidate: NodeCapacity) => {
    const cpu = candidate.cpu + vcpus / candidate.cpus;
    const ram = 1 - (candidate.freeRamMb - ramMb) / candidate.totalRamMb;
    return { peak: Math.max(cpu, ram), total: cpu + ram };
  };
  eligible.sort((a, b) => pressure(a).total - pressure(b).total || pressure(a).peak - pressure(b).peak || a.node.localeCompare(b.node));
  if (!eligible.length) throw new Error("Neither configured node has enough available CPU, RAM and storage.");
  return eligible[0];
}
export class InfrastructureApi {
  constructor(private base: URL, private authorization: string, private ca?: Buffer, private servername?: string) {
    if (base.protocol !== "https:") throw new Error("Infrastructure APIs require HTTPS.");
  }
  async call(method: string, suffix: string, body?: unknown, form = false): Promise<unknown> {
    const url = new URL(this.base.toString());
    url.pathname = url.pathname.replace(/\/$/, "") + suffix.split("?")[0];
    url.search = suffix.includes("?") ? suffix.slice(suffix.indexOf("?")) : "";
    if (form && body !== undefined && !record(body)) throw new Error("Invalid infrastructure form.");
    const queryOnly = form && (method === "GET" || method === "DELETE") && record(body);
    if (queryOnly) for (const [key, value] of Object.entries(body)) url.searchParams.append(key, String(value));
    const payload = body === undefined || queryOnly ? undefined : form && record(body) ? new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)])).toString() : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(url, { method, ca: this.ca, servername: this.servername, headers: {
        Authorization: this.authorization, ...(payload === undefined ? {} : {
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", "Content-Length": Buffer.byteLength(payload),
        }),
      } }, (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => { text += chunk; if (Buffer.byteLength(text) > 2 * 1024 * 1024) res.destroy(new Error("Infrastructure response exceeded its limit.")); });
        res.on("error", reject);
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`Infrastructure request rejected (HTTP ${res.statusCode}).`));
          try {
            const result: unknown = JSON.parse(text);
            if (!record(result)) throw new Error("Invalid infrastructure response.");
            if (result.success === false) throw new Error("Infrastructure operation was rejected.");
            resolve(result);
          } catch (error) { reject(error); }
        });
      });
      const timer = setTimeout(() => req.destroy(new Error("Infrastructure request timed out.")), 20000);
      req.once("close", () => clearTimeout(timer));
      req.once("error", reject);
      req.end(payload);
    });
  }
}
export class Proxmox {
  readonly nodes = (process.env.HOSTING_PROXMOX_NODES || "pve02,pve03").split(",").map((value) => value.trim());
  readonly template = Number(process.env.HOSTING_TEMPLATE_ID || 9001);
  readonly storage = process.env.HOSTING_STORAGE || "truenas";
  readonly pool = process.env.HOSTING_PROXMOX_POOL || "blockhost-managed";
  private api: InfrastructureApi;
  constructor() {
    if (!/^[a-zA-Z0-9_-]+$/.test(this.storage) ||
        !/^[a-zA-Z0-9_-]+$/.test(this.pool) || !Number.isInteger(this.template) || this.template < 1 ||
        !this.nodes.length || this.nodes.some((node) => !/^[a-zA-Z0-9_-]+$/.test(node)) ||
        new Set(this.nodes).size !== this.nodes.length) throw new Error("Invalid provisioner Proxmox configuration.");
    this.api = new InfrastructureApi(new URL(required("HOSTING_PROXMOX_URL")), `PVEAPIToken=${required("HOSTING_PROXMOX_TOKEN_ID")}=${required("HOSTING_PROXMOX_TOKEN_SECRET")}`,
      readFileSync(required("HOSTING_PROXMOX_CA_FILE")), required("HOSTING_PROXMOX_TLS_NAME"));
  }
  path(id: number, node: string) {
    if (!this.nodes.includes(node) || !Number.isInteger(id) || id < 1) throw new Error("VM/node is outside the provisioner's scope.");
    return `/nodes/${node}/qemu/${id}`;
  }
  async call(method: string, suffix: string, values?: Record<string, string | number>): Promise<unknown> {
    const result = await this.api.call(method, suffix, values, true);
    if (!record(result) || !("data" in result)) throw new Error("Invalid Proxmox response.");
    return result.data;
  }
  async vmNode(id: number): Promise<string> {
    const resources = await this.call("GET", "/cluster/resources?type=vm");
    if (!Array.isArray(resources)) throw new Error("Invalid cluster VM list.");
    const matches = resources.filter((item: unknown) => record(item) && item.vmid === id && item.type === "qemu");
    const match: unknown = matches[0];
    if (matches.length !== 1 || !record(match) || typeof match.node !== "string" || !this.nodes.includes(match.node)) throw new Error("VM location could not be verified on a configured node.");
    return match.node;
  }
  async config(id: number, node: string) {
    const config = await this.call("GET", this.path(id, node) + "/config");
    if (!record(config)) throw new Error("Invalid VM configuration.");
    return config;
  }
  async vmExists(id: number, node: string): Promise<boolean> {
    this.path(id, node);
    const resources = await this.call("GET", "/cluster/resources?type=vm");
    if (!Array.isArray(resources) || resources.some((item: unknown) =>
      !record(item) || !Number.isInteger(item.vmid) || typeof item.node !== "string")) throw new Error("Invalid cluster VM list.");
    const matches = resources.filter((item: Record<string, unknown>) => item.vmid === id);
    if (!matches.length) return false;
    if (matches.length !== 1 || matches[0].node !== node || matches[0].type !== "qemu") throw new Error("VM location differs from its provisioning journal.");
    return true;
  }
  async waitForCloneDisks(id: number, node: string): Promise<void> {
    const config = await this.config(id, node);
    const expected = ["ide0", "ide2"].map((drive) => {
      const value = config[drive];
      if (typeof value !== "string" || !value.startsWith(`${this.storage}:${id}/`)) throw new Error("Unexpected cloned disk configuration.");
      return value.split(",")[0];
    });
    for (let attempt = 0; attempt < 45; attempt++) {
      const volumes = await this.call("GET", `/nodes/${node}/storage/${this.storage}/content?content=images&vmid=${id}`);
      if (!Array.isArray(volumes) || volumes.some((volume: unknown) =>
        !record(volume) || typeof volume.volid !== "string")) throw new Error("Invalid target-node storage inventory.");
      const visible = new Set(volumes.map((volume: { volid: string }) => volume.volid));
      if (expected.every((volume) => visible.has(volume))) return;
      if (attempt < 44) await delay(2000);
    }
    throw new Error("Cloned disks did not become visible on the target node.");
  }
  async task(value: unknown) {
    const node = typeof value === "string" ? value.match(/^UPID:([a-zA-Z0-9_-]+):/)?.[1] : undefined;
    if (!node || !this.nodes.includes(node)) throw new Error("Missing or out-of-scope Proxmox task identifier.");
    for (let attempt = 0; attempt < 300; attempt++) {
      const result = await this.call("GET", `/nodes/${node}/tasks/${encodeURIComponent(String(value))}/status`);
      if (!record(result)) throw new Error("Invalid task status.");
      if (result.status === "stopped") {
        if (result.exitstatus !== "OK") throw new Error("Proxmox task did not complete successfully.");
        return;
      }
      await delay(2000);
    }
    throw new Error("Proxmox task timed out; its ownership record has been retained.");
  }
  async guest(id: number, script: string, node: string): Promise<string> {
    // Only non-secret scripts use guest-exec arguments. Backend secrets travel over SSH stdin.
    const query = new URLSearchParams();
    for (const command of ["/bin/bash", "-lc", script]) query.append("command", command);
    const url = new URL(required("HOSTING_PROXMOX_URL"));
    url.pathname = url.pathname.replace(/\/$/, "") + this.path(id, node) + "/agent/exec";
    const result = await this.rawGuest(url, query.toString());
    if (!record(result) || !record(result.data) || typeof result.data.pid !== "number") throw new Error("Guest execution did not start.");
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = await this.call("GET", this.path(id, node) + "/agent/exec-status?pid=" + result.data.pid);
      if (!record(status)) throw new Error("Invalid guest execution status.");
      if (status.exited) {
        if (status.exitcode !== 0) throw new Error(`Guest operation failed on VM ${id}; inspect its logs.`);
        return typeof status["out-data"] === "string" ? status["out-data"] : "";
      }
      await delay(1000);
    }
    throw new Error("Guest operation timed out.");
  }
  private rawGuest(url: URL, payload: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = request(url, { method: "POST", ca: readFileSync(required("HOSTING_PROXMOX_CA_FILE")),
        servername: required("HOSTING_PROXMOX_TLS_NAME"), timeout: 15000, headers: {
          Authorization: `PVEAPIToken=${required("HOSTING_PROXMOX_TOKEN_ID")}=${required("HOSTING_PROXMOX_TOKEN_SECRET")}`,
          "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(payload),
        } }, (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => { text += chunk; if (text.length > 131072) res.destroy(new Error("Guest response too large.")); });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error("Guest execution unavailable."));
          try { resolve(JSON.parse(text)); } catch { reject(new Error("Malformed guest execution response.")); }
        });
      });
      req.on("timeout", () => req.destroy(new Error("Guest execution timed out.")));
      req.on("error", reject); req.end(payload);
    });
  }
  async capacities(): Promise<NodeCapacity[]> {
    return Promise.all(this.nodes.map(async (name) => {
      const [node, storage] = await Promise.all([
        this.call("GET", `/nodes/${name}/status`),
        this.call("GET", `/nodes/${name}/storage/${this.storage}/status`),
      ]);
      if (!record(node) || !record(node.memory) || !record(node.cpuinfo) ||
          typeof node.memory.free !== "number" || !Number.isFinite(node.memory.free) || node.memory.free < 0 ||
          typeof node.memory.total !== "number" || !Number.isFinite(node.memory.total) || node.memory.total <= 0 ||
          node.memory.free > node.memory.total || typeof node.cpuinfo.cpus !== "number" || !Number.isInteger(node.cpuinfo.cpus) || node.cpuinfo.cpus < 1 ||
          typeof node.cpu !== "number" || !Number.isFinite(node.cpu) || node.cpu < 0 || node.cpu > 1 ||
          !record(storage) || typeof storage.avail !== "number" || !Number.isFinite(storage.avail) || storage.avail < 0 ||
          storage.active !== 1 || storage.shared !== 1) throw new Error("Node/shared-storage capacity could not be verified for " + name + ".");
      return { node: name, cpu: node.cpu, cpus: node.cpuinfo.cpus, totalRamMb: node.memory.total / 1024 ** 2,
        freeRamMb: node.memory.free / 1024 ** 2, freeDiskGb: storage.avail / 1024 ** 3 };
    }));
  }
}
export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("Missing provisioner configuration: " + name);
  return value;
}
export async function prepareProvisionedGuest(
  pve: Proxmox, id: number, node: string, onReboot: () => Promise<void>,
): Promise<string> {
  const ready = async (previousBoot?: string) => {
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        const output = await pve.guest(id, `set -eu
test -f /var/lib/cloud/instance/boot-finished
printf 'boot_id='; cat /proc/sys/kernel/random/boot_id
if test -d "/usr/lib/modules/$(uname -r)"; then echo modules=present; else echo modules=missing; fi
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`, node);
        const boot = output.match(/^boot_id=([a-f0-9-]{36})$/m)?.[1];
        const modules = output.match(/^modules=(present|missing)$/m)?.[1];
        const fingerprint = output.match(/SHA256:([A-Za-z0-9+/]{43})/)?.[1];
        if (!boot || !modules || !fingerprint) throw new Error("Guest identity or kernel state was not returned.");
        if (boot === previousBoot) throw new Error("Guest reboot is still pending.");
        return { boot, modules, fingerprint };
      } catch (error) {
        if (attempt === 89) throw new Error("Guest initialization did not complete: " + (error instanceof Error ? error.message : "Unknown error"));
        await delay(3000);
      }
    }
    throw new Error("Guest initialization did not complete.");
  };
  const initial = await ready();
  if (initial.modules === "present") return initial.fingerprint;
  await onReboot();
  await pve.task(await pve.call("POST", pve.path(id, node) + "/status/reboot"));
  const restarted = await ready(initial.boot);
  if (restarted.fingerprint !== initial.fingerprint) throw new Error("Guest SSH identity changed during reboot.");
  if (restarted.modules !== "present") throw new Error("Guest kernel modules are still missing after reboot.");
  return restarted.fingerprint;
}
export async function installPurpur(pve: Pick<Proxmox, "guest">, vmid: number, node: string): Promise<void> {
  const file = "/run/blockhost-purpur-26.3-2661.jar";
  const sha256 = "2497b774580107ff0b9bc14fed86e87282162f9971fdaa3dd6836304b03dbcc5";
  await pve.guest(vmid, `set -euo pipefail
umask 077
test ! -e ${file}
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 100 --output ${file} https://api.purpurmc.org/v2/purpur/26.3/2661/download
printf '${sha256}  ${file}\\n' | sha256sum --check --status`, node);
  await pve.guest(vmid, `set -euo pipefail
test -f ${file} && test ! -L ${file}
printf '${sha256}  ${file}\\n' | sha256sum --check --status
timeout 105 systemctl stop minecraft.service
install -o root -g minecraft -m 0640 ${file} /srv/minecraft/server.jar
rm -f -- ${file}
systemctl start minecraft.service`, node);
}
async function configureDirectBackend(pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string): Promise<void> {
  if (isIP(velocityIp) !== 4) throw new Error("Invalid Velocity gateway address.");
  const script = `from pathlib import Path
properties = Path("/srv/minecraft/server.properties")
text = properties.read_text()
if text.count("online-mode=false\\n") != 1:
    raise RuntimeError("Unexpected server authentication configuration")
properties.write_text(text.replace("online-mode=false\\n", "online-mode=true\\n"))
paper_config = Path("/srv/minecraft/config/paper-global.yml")
if paper_config.is_symlink() or not paper_config.is_file():
    raise RuntimeError("Unexpected Paper forwarding configuration")
paper_config.unlink()
firewall = Path("/etc/minecraft/firewall.nft")
text = firewall.read_text()
old = "ip saddr ${velocityIp} tcp dport 25565 counter accept"
new = "ip saddr 10.0.0.17 tcp dport 25565 counter accept"
if text.count(old) != 1:
    raise RuntimeError("Unexpected Minecraft firewall configuration")
firewall.write_text(text.replace(old, new))
`;
  await pve.guest(vmid, `set -euo pipefail
timeout 105 systemctl stop minecraft.service
/usr/bin/python3 -c ${shellQuote(script)}
nft --check --file /etc/minecraft/firewall.nft
systemctl reload minecraft-firewall.service`, node);
}
export async function installVanilla(pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string): Promise<void> {
  if (isIP(velocityIp) !== 4) throw new Error("Invalid Velocity gateway address.");
  const file = "/run/blockhost-vanilla-26.3.jar";
  const sha256 = "d052f14d7a173734fba553711e5b570162e2f2a313267ee31a21b975a679be64";
  await pve.guest(vmid, `set -euo pipefail
umask 077
test ! -e ${file}
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 100 --output ${file} https://piston-data.mojang.com/v1/objects/33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c/server.jar
printf '${sha256}  ${file}\\n' | sha256sum --check --status`, node);
  await configureDirectBackend(pve, vmid, node, velocityIp);
  await pve.guest(vmid, `set -euo pipefail
test -f ${file} && test ! -L ${file}
printf '${sha256}  ${file}\\n' | sha256sum --check --status
install -o root -g minecraft -m 0640 ${file} /srv/minecraft/server.jar
rm -f -- ${file}
systemctl start minecraft.service`, node);
}

async function waitForInstaller(pve: Pick<Proxmox, "guest">, vmid: number, node: string, unit: string, software: string, attempts: number): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const status = await pve.guest(vmid, `systemctl show ${unit}.service --property=ActiveState --property=Result`, node);
    if (/^ActiveState=active$/m.test(status) && /^Result=success$/m.test(status)) return;
    if (!/^ActiveState=activating$/m.test(status) || !/^Result=success$/m.test(status)) {
      throw new Error(`${software} server installation failed; inspect the guest journal.`);
    }
    await delay(3000);
  }
  throw new Error(`${software} server installation timed out.`);
}
export async function installForge(pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string): Promise<void> {
  if (isIP(velocityIp) !== 4) throw new Error("Invalid Velocity gateway address.");
  const file = "/run/blockhost-forge-26.3-66.1.9-installer.jar";
  const sha256 = "8e86798a64454c6254edfe7c5d6707249a9e4b89190b5e40d59a93ca90143b31";
  const unit = "blockhost-forge-installer";
  await pve.guest(vmid, `set -euo pipefail
umask 077
test ! -e ${file}
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 100 --output ${file} https://maven.minecraftforge.net/net/minecraftforge/forge/26.3-66.1.9/forge-26.3-66.1.9-installer.jar
printf '${sha256}  ${file}\\n' | sha256sum --check --status
chown root:minecraft ${file}
chmod 0640 ${file}`, node);
  await configureDirectBackend(pve, vmid, node, velocityIp);
  await pve.guest(vmid, `set -euo pipefail
test -f ${file} && test ! -L ${file}
printf '${sha256}  ${file}\\n' | sha256sum --check --status
systemd-run --no-block --unit=${unit} --uid=minecraft --property=Type=oneshot --property=RemainAfterExit=yes --property=RuntimeMaxSec=900 --property=WorkingDirectory=/srv/minecraft /usr/lib/jvm/java-25-openjdk/bin/java -jar ${file} --installServer /srv/minecraft`, node);
  await waitForInstaller(pve, vmid, node, unit, "Forge", 300);
  const script = `from pathlib import Path
path = Path("/usr/local/libexec/blockhost-minecraft-start")
text = path.read_text()
old = '  -jar "\${SERVER_JAR:-server.jar}" nogui <&3'
new = '  @libraries/net/minecraftforge/forge/26.3-66.1.9/unix_args.txt nogui <&3'
if text.count(old) != 1:
    raise RuntimeError("Unexpected Minecraft console launcher")
path.write_text(text.replace(old, new))
`;
  await pve.guest(vmid, `set -euo pipefail
test -f /srv/minecraft/libraries/net/minecraftforge/forge/26.3-66.1.9/unix_args.txt
test -f /srv/minecraft/forge-26.3-66.1.9-shim.jar
/usr/lib/jvm/java-25-openjdk/bin/java -jar /srv/minecraft/forge-26.3-66.1.9-shim.jar --onlyCheckJava
/usr/bin/python3 -c ${shellQuote(script)}
rm -- ${file}
systemctl start minecraft.service`, node);
}
export async function installSpigot(pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string): Promise<void> {
  if (isIP(velocityIp) !== 4) throw new Error("Invalid Velocity gateway address.");
  const file = "/run/blockhost-buildtools-b202.jar";
  const sha256 = "e37dbeb9e7c57ad4f1dcb0b406cd85c874a697fe56a0a3b2a23105b41d11b123";
  const directory = "/srv/blockhost-buildtools";
  const unit = "blockhost-spigot-build";
  await pve.guest(vmid, `set -euo pipefail
umask 077
test ! -e ${file} && test ! -e ${directory}
if ! curl --fail --silent --show-error --location --retry 2 --retry-delay 2 --retry-all-errors --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 30 --output ${file} https://github.com/SpigotMC/BuildTools/releases/download/build/b202/BuildTools.jar 2>>/var/log/blockhost-provision.log; then
  echo 'BuildTools download failed.' >>/var/log/blockhost-provision.log
  exit 1
fi
if ! printf '${sha256}  ${file}\\n' | sha256sum --check --status; then
  echo 'BuildTools checksum failed.' >>/var/log/blockhost-provision.log
  exit 1
fi
chown root:minecraft ${file}
chmod 0640 ${file}`, node);
  await pve.guest(vmid, "timeout 105 pacman -S --needed --noconfirm git", node);
  await configureDirectBackend(pve, vmid, node, velocityIp);
  await pve.guest(vmid, `set -euo pipefail
test -f ${file} && test ! -L ${file}
printf '${sha256}  ${file}\\n' | sha256sum --check --status
install -d -o minecraft -g minecraft -m 0700 ${directory}
systemd-run --no-block --unit=${unit} --uid=minecraft --setenv=HOME=${directory} --setenv=PATH=/usr/lib/jvm/java-25-openjdk/bin:/usr/bin --setenv=MAVEN_OPTS=-Xmx1024M --property=Type=oneshot --property=RemainAfterExit=yes --property=RuntimeMaxSec=1800 --property=WorkingDirectory=${directory} /usr/lib/jvm/java-25-openjdk/bin/java -Xmx768M -jar ${file} --rev 26.3`, node);
  await waitForInstaller(pve, vmid, node, unit, "Spigot", 600);
  await pve.guest(vmid, `set -euo pipefail
systemctl stop ${unit}.service
test "$(runuser -u minecraft -- git -C ${directory}/BuildData rev-parse HEAD)" = 39e62795554dcf6b62e922bc061705b3dc228f88
test "$(runuser -u minecraft -- git -C ${directory}/Bukkit rev-parse HEAD)" = 29025a7ed5789807e11158a2263316b13ed50c3b
test "$(runuser -u minecraft -- git -C ${directory}/CraftBukkit rev-parse HEAD)" = 227878d5186a258bc57909ced9a19cd2db25acf1
test "$(runuser -u minecraft -- git -C ${directory}/Spigot rev-parse HEAD)" = bed90fca391bc35f0dbbcdc7ce5d7bb28e533681
test -f ${directory}/spigot-26.3.jar && test ! -L ${directory}/spigot-26.3.jar
install -o root -g minecraft -m 0640 ${directory}/spigot-26.3.jar /srv/minecraft/server.jar
rm -- ${file}
rm -rf -- ${directory}
systemctl start minecraft.service`, node);
}
export async function installCustom(
  pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string,
  stageDirectory: string, upload: { id: string; size: number; sha256: string },
  backend: { id: string; ip: string; fingerprint: string; key: string },
): Promise<void> {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(backend.id) ||
      isIP(velocityIp) !== 4 || isIP(backend.ip) !== 4 || !/^[a-f0-9]{64}$/.test(upload.sha256) ||
      !Number.isSafeInteger(upload.size) || upload.size < 1 || upload.size > customJarLimit) {
    throw new Error("Invalid custom JAR installation identity.");
  }
  customJarPath(stageDirectory, upload.id);
  const remote = "/srv/minecraft/.blockhost-upload-" + backend.id + ".jar";
  await configureDirectBackend(pve, vmid, node, velocityIp);
  await transferCustomJar(stageDirectory, upload, backend.ip, backend.fingerprint, backend.key, remote);
  await pve.guest(vmid, `set -euo pipefail
test -f ${remote} && test ! -L ${remote}
test "$(stat -c %s ${remote})" = ${upload.size}
printf '${upload.sha256}  ${remote}\\n' | sha256sum --check --status
install -o root -g minecraft -m 0640 ${remote} /srv/minecraft/server.jar
rm -- ${remote}
systemctl start minecraft.service`, node);
}
export function customZipInstallScript(): string {
  return `import json, os, re, shutil, stat, sys, tempfile, zipfile
from pathlib import Path
root, archive, chosen = map(Path, sys.argv[1:4])
uid, gid = int(sys.argv[4]), int(sys.argv[5])
environment = Path(sys.argv[6])
root = root.resolve(strict=True)
protected = {"server.properties", "eula.txt", "server.jar", "config/paper-global.yml"}
with zipfile.ZipFile(archive) as z:
    entries = z.infolist()
    if len(entries) > 5000 or sum(e.file_size for e in entries) > 2147483648:
        raise ValueError("ZIP size or entry limit exceeded")
    names = set()
    for e in entries:
        name = e.filename.rstrip("/")
        parts = name.split("/")
        kind = (e.external_attr >> 16) & 0o170000
        if (not name or name.startswith("/") or "\\\\" in name or
            any(not p or p in (".", "..") or len(p.encode()) > 255 or
                any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts) or
            (len(parts[0]) >= 2 and parts[0][1] == ":") or e.flag_bits & 1 or
            kind not in (0, stat.S_IFREG, stat.S_IFDIR) or
            (kind == stat.S_IFDIR and not e.is_dir()) or (kind == stat.S_IFREG and e.is_dir()) or
            e.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or name in names):
            raise ValueError("Unsafe ZIP entry")
        names.add(name)
    if str(chosen) not in names or not str(chosen).lower().endswith(".jar") or z.getinfo(str(chosen)).is_dir():
        raise ValueError("Selected JAR is not in the ZIP")
    top = {n.split("/")[0] for n in names}
    prefix = next(iter(top)) + "/" if len(top) == 1 and any("/" in n for n in names) and all("/" in n or n == next(iter(top)) for n in names) else ""
    selected = str(chosen)[len(prefix):]
    stage = Path(tempfile.mkdtemp(prefix=".blockhost-extract-", dir=root))
    try:
        for e in entries:
            name = e.filename.rstrip("/")
            if prefix and name == prefix[:-1]:
                continue
            relative = name[len(prefix):]
            target = stage / relative
            if e.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(e) as src, open(target, "xb") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
        def ensure_dir(target):
            if target == root:
                return
            ensure_dir(target.parent)
            try:
                info = target.lstat()
            except FileNotFoundError:
                target.mkdir(mode=0o770)
                os.chown(target, uid, gid)
                return
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError("ZIP directory conflicts with existing file or link")
        def copy_file(source, relative):
            target = root / relative
            ensure_dir(target.parent)
            try:
                info = target.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError("ZIP file conflicts with existing file or link")
            except FileNotFoundError:
                pass
            fd, temp = tempfile.mkstemp(prefix=".blockhost-install-", dir=target.parent)
            try:
                with os.fdopen(fd, "wb") as dst, open(source, "rb") as src:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
                os.chmod(temp, 0o640 if relative == selected else 0o660)
                os.chown(temp, os.geteuid() if relative == selected else uid, gid)
                os.replace(temp, target)
            finally:
                if os.path.exists(temp):
                    os.unlink(temp)
        for directory, dirs, files in os.walk(stage):
            rel = Path(directory).relative_to(stage)
            for name in dirs:
                relative = (rel / name).as_posix()
                if relative in protected or name.startswith(".blockhost-"):
                    raise ValueError("ZIP contains a reserved directory")
                ensure_dir(root / relative)
            for name in files:
                relative = (rel / name).as_posix()
                if name.startswith(".blockhost-"):
                    raise ValueError("ZIP contains a reserved file")
                if relative not in protected and relative != selected:
                    copy_file(Path(directory) / name, relative)
        copy_file(stage / selected, selected)
        fd = os.open(environment, os.O_RDWR | os.O_NOFOLLOW)
        with os.fdopen(fd, "r+", encoding="utf-8") as env:
            info = os.fstat(env.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Invalid server environment")
            text = env.read()
            updated, count = re.subn(r"^SERVER_JAR=.*$", lambda _: "SERVER_JAR=" + json.dumps(selected, ensure_ascii=False), text, flags=re.MULTILINE)
            if count != 1:
                raise ValueError("Unexpected server JAR configuration")
            env.seek(0)
            env.write(updated)
            env.truncate()
            env.flush()
            os.fsync(env.fileno())
    finally:
        shutil.rmtree(stage)
`;
}

export async function installCustomZip(
  pve: Pick<Proxmox, "guest">, vmid: number, node: string, velocityIp: string,
  stageDirectory: string, upload: { id: string; size: number; sha256: string }, jarEntry: string,
  backend: { id: string; ip: string; fingerprint: string; key: string },
): Promise<void> {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(backend.id) ||
      isIP(velocityIp) !== 4 || isIP(backend.ip) !== 4 || !/^[a-f0-9]{64}$/.test(upload.sha256) ||
      !Number.isSafeInteger(upload.size) || upload.size < 1 || upload.size > zipArchiveLimit ||
      !(await customZipJars(stageDirectory, upload.id, upload.size)).includes(jarEntry)) {
    throw new Error("Invalid custom ZIP installation identity or JAR.");
  }
  const remote = "/srv/minecraft/.blockhost-upload-" + backend.id + ".zip";
  const unit = "blockhost-customzip-" + backend.id;
  await configureDirectBackend(pve, vmid, node, velocityIp);
  await transferCustomJar(stageDirectory, { ...upload, kind: "zip" }, backend.ip, backend.fingerprint, backend.key, remote);
  await pve.guest(vmid, `set -euo pipefail
test -f ${remote} && test ! -L ${remote}
test "$(stat -c %s ${remote})" = ${upload.size}
printf '${upload.sha256}  ${remote}\\n' | sha256sum --check --status
systemd-run --no-block --unit=${unit} --property=Type=oneshot --property=RemainAfterExit=yes --property=RuntimeMaxSec=1800 /usr/bin/python3 -c ${shellQuote(customZipInstallScript())} /srv/minecraft ${remote} ${shellQuote(jarEntry)} "$(id -u minecraft)" "$(id -g minecraft)" /etc/minecraft/server.env`, node);
  await waitForInstaller(pve, vmid, node, unit, "Custom ZIP", 600);
  await pve.guest(vmid, `set -euo pipefail
rm -- ${remote}
systemctl start minecraft.service`, node);
}
export async function provisionSsh(host: string, fingerprint: string, key: string, input: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return; finished = true; clearTimeout(timer); client.end();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => { client.destroy(); finish(new Error("Backend configuration exceeded its deadline.")); }, 600000);
    client.on("error", finish);
    client.on("close", () => { if (!finished) finish(new Error("Backend setup connection closed.")); });
    client.on("ready", () => client.exec("sudo -A /usr/bin/node /usr/local/libexec/blockhost-provision-backend.cjs", (error, stream) => {
      if (error) return finish(error);
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 131072) finish(new Error("Backend setup output exceeded its limit.")); });
      stream.stderr.on("data", () => { /* Keep guest diagnostics off the public job API. */ });
      stream.on("error", finish);
      stream.on("close", (code: number | null) => finish(code === 0 ? undefined : new Error("Backend setup failed; inspect the guest logs.")));
      stream.end(JSON.stringify(input));
    }));
    try { client.connect(sshOptions(host, fingerprint, key, "mcdeploy")); } catch (error) { finish(error instanceof Error ? error : new Error("Invalid setup connection.")); }
  });
}
export function changeVelocityRoute(source: string, key: string, hostname: string, ip: string, remove: boolean): string {
  const config = TOML.parse(source);
  const servers = config.servers, hosts = config["forced-hosts"];
  if (!record(servers) || !record(hosts) || !Array.isArray(servers.try) || servers.try.length) throw new Error("Expected an isolated forced-host Velocity configuration.");
  const target = ip + ":25565";
  if (servers[key] !== undefined && servers[key] !== target) throw new Error("Existing proxy server differs from this job.");
  if (hosts[hostname] !== undefined && JSON.stringify(hosts[hostname]) !== JSON.stringify([key])) throw new Error("Hostname already routes to another server.");
  if (remove && Object.entries(hosts).some(([host, keys]) => host !== hostname && Array.isArray(keys) && keys.some(entry => entry === key))) {
    throw new Error("Proxy route is shared by another hostname; operator review required.");
  }
  if (remove) { delete servers[key]; delete hosts[hostname]; }
  else { servers[key] = target; hosts[hostname] = [key]; }
  return TOML.stringify(config);
}
export async function velocityRoute(pve: Proxmox, key: string, hostname: string, ip: string, remove = false) {
  const vmid = Number(required("HOSTING_VELOCITY_VMID"));
  const node = await pve.vmNode(vmid);
  const before = await pve.guest(vmid, "cat /srv/velocity/velocity.toml", node);
  const after = changeVelocityRoute(before, key, hostname, ip, remove);
  const expected = createHash("sha256").update(before).digest("hex");
  const script = `import os, hashlib, base64, tempfile
file = "/srv/velocity/velocity.toml"
with open(file, "rb") as source:
    original = source.read()
if hashlib.sha256(original).hexdigest() != ${JSON.stringify(expected)}:
    raise RuntimeError("Proxy configuration changed.")
stat = os.stat(file)
fd, tmp = tempfile.mkstemp(prefix=".blockhost-", dir=os.path.dirname(file))
try:
    with os.fdopen(fd, "wb") as target:
        target.write(base64.b64decode(${JSON.stringify(Buffer.from(after).toString("base64"))}))
        target.flush()
        os.fsync(target.fileno())
    os.chmod(tmp, 0o640)
    os.chown(tmp, stat.st_uid, stat.st_gid)
    os.replace(tmp, file)
finally:
    if os.path.exists(tmp):
        os.unlink(tmp)
`;
  await pve.guest(vmid, "set -euo pipefail\n/usr/bin/python3 -c " + shellQuote(script) + "\ntimeout 5 /bin/bash -c 'printf \"velocity reload\\n\" > /run/velocity/console'", node);
}
function shellQuote(value: string) { return "'" + value.replace(/'/g, "'\\''") + "'"; }
export class Cloudflare {
  private api = new InfrastructureApi(new URL("https://api.cloudflare.com/client/v4"), "Bearer " + required("HOSTING_CLOUDFLARE_TOKEN"));
  readonly zone = required("HOSTING_CLOUDFLARE_ZONE");
  async records(name: string): Promise<Array<{ id: string; name: string; comment?: string }>> {
    const result = await this.api.call("GET", `/zones/${this.zone}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
    if (!record(result) || !Array.isArray(result.result)) throw new Error("Invalid DNS records response.");
    return result.result.map((item: unknown) => {
      if (!record(item) || typeof item.id !== "string" || typeof item.name !== "string") throw new Error("Invalid DNS record.");
      return { id: item.id, name: item.name, comment: typeof item.comment === "string" ? item.comment : undefined };
    });
  }
  async create(type: "A" | "SRV", hostname: string, jobId: string, port?: number) {
    const marker = "Blockhost job " + jobId;
    const name = type === "A" ? hostname : "_minecraft._tcp." + hostname;
    const existing = await this.records(name);
    if (existing.length) throw new Error("A DNS record already exists for the requested hostname.");
    const targetPort = type === "SRV" ? port ?? Number(required("VELOCITY_STATUS_PORT")) : undefined;
    if (targetPort !== undefined && (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535)) throw new Error("Invalid Minecraft DNS port.");
    await this.api.call("POST", `/zones/${this.zone}/dns_records`, { type, name, ttl: 120, comment: marker,
      ...(type === "A" ? { content: required("HOSTING_PUBLIC_IP"), proxied: false } :
        { data: { priority: 0, weight: 0, port: targetPort, target: hostname } }),
    });
  }
  async remove(hostname: string, jobId: string) {
    for (const name of [hostname, "_minecraft._tcp." + hostname]) {
      for (const item of await this.records(name)) {
        if (item.comment !== "Blockhost job " + jobId) throw new Error("Refusing to delete DNS not owned by this job.");
        await this.api.call("DELETE", `/zones/${this.zone}/dns_records/${item.id}`);
      }
    }
  }
  async deleteRecord(expected: { id: string; name: string; comment?: string }) {
    const current = (await this.records(expected.name)).find(entry => entry.id === expected.id);
    if (!current) return;
    if (current.comment !== expected.comment) throw new Error("DNS ownership changed before deletion.");
    await this.api.call("DELETE", `/zones/${this.zone}/dns_records/${current.id}`);
  }
}
