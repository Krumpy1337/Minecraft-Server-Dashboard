import { Pool, PoolClient } from "pg";

const busyServers = new Set<string>();

export class HostedServerBusy extends Error {
  constructor() { super("Another server operation is in progress. Try again when it finishes."); }
}

export async function withHostedMutation<T>(
  serverId: string, operation: (client: PoolClient) => Promise<T>, database: Pick<Pool, "connect">,
): Promise<T> {
  if (busyServers.has(serverId)) throw new HostedServerBusy();
  busyServers.add(serverId);
  let client: PoolClient | undefined;
  let locked = false;
  try {
    client = await database.connect();
    const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(41928, hashtext($1)) AS locked", [serverId]);
    if (result.rows[0]?.locked === false) throw new HostedServerBusy();
    if (result.rows[0]?.locked !== true) throw new Error("Could not verify the server mutation lock.");
    locked = true;
    return await operation(client);
  }
  finally {
    if (client) {
      let destroy = false;
      if (locked) {
        try {
          const result = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(41928, hashtext($1)) AS unlocked", [serverId]);
          if (result.rows[0]?.unlocked !== true) throw new Error("Server mutation lock was lost.");
        } catch (error) {
          destroy = true;
          console.error("Could not release server mutation lock:", error instanceof Error ? error.message : "Unknown error");
        }
      }
      client.release(destroy);
    }
    busyServers.delete(serverId);
  }
}

export async function requireNoPendingModrinthRestart(database: Pick<PoolClient, "query">, serverId: string): Promise<void> {
  const result = await database.query("SELECT 1 FROM modrinth_restart_pending WHERE server_id=$1", [serverId]);
  if (result.rows.length) throw new HostedServerBusy();
}

export async function requireHostedServerMutable(database: Pick<PoolClient, "query">, serverId: string): Promise<void> {
  await requireNoPendingModrinthRestart(database, serverId);
  if ((await database.query("SELECT 1 FROM server_deletions WHERE server_id=$1", [serverId])).rows.length) throw new HostedServerBusy();
}
