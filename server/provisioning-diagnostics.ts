import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

interface DiagnosticVm {
  vmExists(id: number, node: string): Promise<boolean>;
  config(id: number, node: string): Promise<Record<string, unknown>>;
  guest(id: number, script: string, node: string): Promise<string>;
}

export async function captureProvisioningDiagnostics(
  pve: DiagnosticVm, directory: string, state: { id: string; vmid: number; node: string },
): Promise<void> {
  if (!/^[a-f0-9-]{36}$/.test(state.id)) throw new Error("Invalid diagnostic job identity.");
  if (!(await pve.vmExists(state.vmid, state.node))) throw new Error("VM no longer exists.");
  const config = await pve.config(state.vmid, state.node);
  if (config.name !== "bh-" + state.id || config.description !== "Blockhost job " + state.id || config.template) {
    throw new Error("VM ownership did not match the private journal.");
  }
  const output = await pve.guest(state.vmid, `set -eu
printf '%s\\n' 'Cloud-init service:'
systemctl is-active cloud-final.service || true
printf '%s\\n' 'Cloud-init completion marker:'
if test -f /var/lib/cloud/instance/boot-finished; then echo present; else echo missing; fi
printf '%s\\n' 'Backend provisioning log (last 32768 bytes):'
if test -f /var/log/blockhost-provision.log; then tail -c 32768 /var/log/blockhost-provision.log; else echo unavailable; fi
printf '%s\\n' 'Minecraft service state:'
systemctl show minecraft.service --property=ActiveState --property=SubState --property=Result --property=ExecMainStatus
printf '%s\\n' 'Minecraft service logs (last 16384 bytes):'
journalctl -u minecraft.service --no-pager -o cat -n 100 | tail -c 16384
printf '%s\\n' 'Server software installer logs (last 16384 bytes):'
journalctl -u blockhost-forge-installer.service -u blockhost-spigot-build.service --no-pager -o cat -n 100 | tail -c 16384`, state.node);
  const filename = path.join(directory, state.id + ".diagnostics.json");
  const temporary = filename + "." + randomUUID() + ".next";
  const descriptor = openSync(temporary, "wx", 0o600);
  let committed = false;
  try {
    try {
      writeFileSync(descriptor, JSON.stringify({ jobId: state.id, vmid: state.vmid, node: state.node,
        capturedAt: new Date().toISOString(), output }));
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    renameSync(temporary, filename);
    committed = true;
  } finally { if (!committed) unlinkSync(temporary); }
  const directoryDescriptor = openSync(directory, "r");
  try { fsyncSync(directoryDescriptor); } finally { closeSync(directoryDescriptor); }
}
