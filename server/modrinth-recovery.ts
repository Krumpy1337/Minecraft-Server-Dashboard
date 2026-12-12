import { Pool } from "pg";
import { HostedServer, executeConsole } from "./hosted-servers";
import { HostedServerBusy, withHostedMutation } from "./hosted-mutation-lock";

export const modrinthRecoverySchema = `
  CREATE TABLE IF NOT EXISTS modrinth_restart_pending (
    server_id TEXT PRIMARY KEY REFERENCES hosted_servers(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`;

export async function recoverModrinthRestarts(
  database: Pool,
  decrypt: (value: string) => string,
  allowedHosts: Set<string>,
  execute: typeof executeConsole = executeConsole,
): Promise<void> {
  // Give an interrupted SSH stop enough time to finish before checking its state.
  const pending = await database.query<HostedServer>(`SELECT h.* FROM hosted_servers h
    JOIN modrinth_restart_pending r ON r.server_id=h.id
    WHERE r.created_at < NOW() - INTERVAL '3 minutes'`);
  for (const server of pending.rows) {
    try {
      await withHostedMutation(server.id, async (client) => {
        if (!(await client.query("SELECT 1 FROM modrinth_restart_pending WHERE server_id=$1", [server.id])).rows.length) return;
        if ((await client.query("SELECT 1 FROM server_deletions WHERE server_id=$1", [server.id])).rows.length) {
          throw new Error("Server has a pending deletion; refusing automatic restart.");
        }
        if (!allowedHosts.has(server.ssh_host)) throw new Error("Server SSH host is not allowed.");
        const key = decrypt(server.encrypted_ssh_key);
        const state = (await execute(server, key, "status")).trim();
        if (state === "inactive" || state === "failed") await execute(server, key, "start");
        else if (state !== "active") throw new Error(`Server is in transitional state: ${state}.`);
        await client.query("DELETE FROM modrinth_restart_pending WHERE server_id=$1", [server.id]);
        console.info("Recovered interrupted Modrinth restart:", { serverId: server.id });
      }, database);
    } catch (error) {
      if (!(error instanceof HostedServerBusy)) {
        console.error("Could not recover interrupted Modrinth restart:", server.id, error instanceof Error ? error.message : "Unknown error");
      }
    }
  }
}
