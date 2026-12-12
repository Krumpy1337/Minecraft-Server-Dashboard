import assert from "node:assert/strict";
import test from "node:test";
import { availableTcpPort, changeTcpGatewayConfig, tcpGatewayRoute, tcpRoutes } from "./tcp-gateway";

const empty = `global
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
const one = { id: "12345678-1234-4123-8123-123456789abc", ip: "10.0.0.201", port: 60000 };
const two = { id: "22345678-1234-4123-8123-123456789abc", ip: "10.0.0.202", port: 60001 };

test("direct gateway port allocation includes both endpoints and fails when full", () => {
  assert.equal(availableTcpPort(new Set([60000, 60001])), 60002);
  const used = new Set(Array.from({ length: 1000 }, (_, index) => 60000 + index));
  assert.equal(availableTcpPort(used), 61000);
  used.add(61000);
  assert.throws(() => availableTcpPort(used), /full/);
});
test("direct gateway routes round-trip and refuse conflicts or unexpected configuration", () => {
  const first = changeTcpGatewayConfig(empty, one);
  const both = changeTcpGatewayConfig(first, two);
  assert.deepEqual(tcpRoutes(both), [one, two]);
  assert.equal(changeTcpGatewayConfig(first, one), first);
  assert.equal(changeTcpGatewayConfig(both, one, true), changeTcpGatewayConfig(empty, two));
  assert.equal(changeTcpGatewayConfig(empty, one, true), empty);
  assert.throws(() => changeTcpGatewayConfig(first, { ...two, port: one.port }), /already in use/);
  assert.throws(() => changeTcpGatewayConfig(first, { ...one, ip: two.ip }, true), /ownership/);
  assert.throws(() => tcpRoutes(first + "unexpected\n"), /configuration/);
  assert.throws(() => tcpRoutes(first.replace("0.0.0.0:60000", "0.0.0.0:60001")), /configuration/);
  for (const route of [{ ...one, id: "invalid" }, { ...one, ip: "10.0.0.1;exit" }, { ...one, port: 59999 }]) {
    assert.throws(() => changeTcpGatewayConfig(empty, route), /Invalid/);
  }
});

test("gateway updates validate and atomically replace configuration before reload", async () => {
  const scripts: string[] = [];
  const pve = {
    async vmNode() { return "pve02"; },
    async config() { return { name: "blockhost-tcp-gateway", net0: "e1000=BC:24:11:7B:A3:D7,bridge=vmbr0" }; },
    async guest(id: number, script: string, node: string) {
      assert.equal(id, 128); assert.equal(node, "pve02"); scripts.push(script);
      return scripts.length === 2 ? empty : "";
    },
  };
  await tcpGatewayRoute(pve, 128, one);
  assert.equal(scripts.length, 3);
  assert.match(scripts[2], /fcntl\.flock/);
  assert.match(scripts[2], /haproxy.*-c/);
  assert.match(scripts[2], /os\.replace/);
  assert.match(scripts[2], /reload/);
  await assert.rejects(tcpGatewayRoute({ ...pve, async config() { return { name: "other", net0: "" }; } }, 128, one), /identity/);
});

test("idempotent route removal reloads the gateway after an interrupted update", async () => {
  const scripts: string[] = [];
  const pve = {
    async vmNode() { return "pve02"; },
    async config() { return { name: "blockhost-tcp-gateway", net0: "e1000=BC:24:11:7B:A3:D7,bridge=vmbr0" }; },
    async guest(id: number, script: string) {
      scripts.push(script);
      return script.startsWith("cat ") ? empty : "";
    },
  };
  await tcpGatewayRoute(pve, 128, one, true);
  assert.equal(scripts.length, 3);
  assert.match(scripts[2], /fcntl\.flock/);
  assert.match(scripts[2], /if updated != original/);
  assert.match(scripts[2], /systemctl.*reload/);
});
