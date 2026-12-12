import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { Proxmox } from "./provisioning-provider";

const baseConfig = `global
    maxconn 4096

defaults
    mode tcp
    timeout connect 10s
    timeout client 2h
    timeout server 2h

frontend local_health
    bind 127.0.0.1:19000
    mode http
    http-request return status 200 content-type text/plain string ready
`;
export interface TcpRoute { id: string; ip: string; port: number }
export function availableTcpPort(used: ReadonlySet<number>): number {
  for (let port = 60000; port <= 61000; port++) if (!used.has(port)) return port;
  throw new Error("The direct gateway port pool is full.");
}
function validateRoute(route: TcpRoute): void {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(route.id) ||
      isIP(route.ip) !== 4 || !Number.isInteger(route.port) || route.port < 60000 || route.port > 61000) {
    throw new Error("Invalid direct gateway route.");
  }
}
function routeBlock(route: TcpRoute): string {
  return `\n# blockhost-route ${route.id} ${route.ip} ${route.port}
listen bh-${route.id}
    bind 0.0.0.0:${route.port}
    server backend ${route.ip}:25565
`;
}
export function tcpRoutes(source: string): TcpRoute[] {
  if (!source.startsWith(baseConfig)) throw new Error("Unexpected direct gateway configuration.");
  const routes: TcpRoute[] = [];
  let rest = source.slice(baseConfig.length);
  while (rest) {
    const header = rest.match(/^\n# blockhost-route ([a-f0-9-]+) ([0-9.]+) ([0-9]+)\n/);
    if (!header) throw new Error("Unexpected direct gateway configuration.");
    const route = { id: header[1], ip: header[2], port: Number(header[3]) };
    validateRoute(route);
    const block = routeBlock(route);
    if (!rest.startsWith(block) || routes.some(existing => existing.id === route.id || existing.port === route.port)) {
      throw new Error("Conflicting direct gateway configuration.");
    }
    routes.push(route);
    rest = rest.slice(block.length);
  }
  return routes;
}
export function changeTcpGatewayConfig(source: string, route: TcpRoute, remove = false): string {
  validateRoute(route);
  const routes = tcpRoutes(source);
  const existing = routes.find(entry => entry.id === route.id);
  if (existing && (existing.ip !== route.ip || existing.port !== route.port)) throw new Error("Direct gateway route ownership changed.");
  if (routes.some(entry => entry.port === route.port && entry.id !== route.id)) throw new Error("Direct gateway port is already in use.");
  if (remove) return baseConfig + routes.filter(entry => entry.id !== route.id).map(routeBlock).join("");
  return existing ? source : source + routeBlock(route);
}
function shellQuote(value: string): string { return "'" + value.replace(/'/g, "'\\''") + "'"; }

export async function readTcpGatewayConfig(pve: Pick<Proxmox, "guest" | "vmNode" | "config">, vmid: number): Promise<{ node: string; source: string }> {
  const node = await pve.vmNode(vmid);
  const config = await pve.config(vmid, node);
  if (vmid !== 128 || config.name !== "blockhost-tcp-gateway" || typeof config.net0 !== "string" ||
      !/(?:^|,)e1000=bc:24:11:7b:a3:d7(?:,|$)/i.test(config.net0)) {
    throw new Error("Direct gateway VM identity changed.");
  }
  await pve.guest(vmid, "ip -4 -o addr show | grep -Fq 'inet 10.0.0.17/24'", node);
  const source = await pve.guest(vmid, "cat /etc/blockhost-tcp-gateway/haproxy.cfg", node);
  tcpRoutes(source);
  return { node, source };
}
export async function tcpGatewayRoute(pve: Pick<Proxmox, "guest" | "vmNode" | "config">, vmid: number, route: TcpRoute, remove = false): Promise<void> {
  const { node, source: before } = await readTcpGatewayConfig(pve, vmid);
  const after = changeTcpGatewayConfig(before, route, remove);
  const expected = createHash("sha256").update(before).digest("hex");
  const script = `import base64, fcntl, hashlib, os, subprocess, tempfile
path = "/etc/blockhost-tcp-gateway/haproxy.cfg"
with open("/run/blockhost-tcp-gateway.lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    with open(path, "rb") as f:
        original = f.read()
    if hashlib.sha256(original).hexdigest() != ${JSON.stringify(expected)}:
        raise RuntimeError("Gateway configuration changed during update")
    stat = os.stat(path)
    def replace(data):
        fd, tmp = tempfile.mkstemp(prefix=".blockhost-", dir=os.path.dirname(path))
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(data)
                target.flush()
                os.fsync(target.fileno())
            os.chmod(tmp, stat.st_mode & 0o777)
            os.chown(tmp, stat.st_uid, stat.st_gid)
            subprocess.run(["/usr/bin/haproxy", "-c", "-f", tmp], check=True, stdout=subprocess.DEVNULL)
            os.replace(tmp, path)
            directory = os.open(os.path.dirname(path), os.O_RDONLY)
            try: os.fsync(directory)
            finally: os.close(directory)
        finally:
            if os.path.exists(tmp): os.unlink(tmp)
    updated = base64.b64decode(${JSON.stringify(Buffer.from(after).toString("base64"))})
    if updated != original:
        replace(updated)
    try:
        subprocess.run(["/usr/bin/systemctl", "reload", "blockhost-tcp-gateway.service"], check=True)
    except Exception:
        if updated != original:
            replace(original)
        subprocess.run(["/usr/bin/systemctl", "reload", "blockhost-tcp-gateway.service"], check=True)
        raise
`;
  await pve.guest(vmid, "/usr/bin/python3 -c " + shellQuote(script), node);
}
