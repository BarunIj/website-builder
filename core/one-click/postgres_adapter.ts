import { Client } from "pg";
import { sha256Checksum } from "../../src/server/prod/runtime_primitives";
import type { OneClickWiringPlan } from "./one_click_postgres_supabase_auth_wiring_adapter";
export const identifier = /^[a-z][a-z0-9_]{0,39}$/;
export function resources(tenant: string, id: string) {
  const hash = sha256Checksum([tenant, id]).slice(0, 32);
  return { schema: "workspace_" + hash, role: "client_" + hash };
}
// Execute on a dedicated disposable application database under a server-owned provisioner.
export async function provision(
  url: string,
  tenant: string,
  id: string,
  plan: OneClickWiringPlan,
  expires: number,
) {
  if (
    !Number.isFinite(expires) ||
    Date.now() >= expires ||
    plan.degraded ||
    !plan.enableRls ||
    !plan.tables.length ||
    plan.tables.some((t) => !identifier.test(t))
  )
    throw Error("Invalid grant or policy");
  const { schema, role } = resources(tenant, id);
  const db = new Client({
    connectionString: url,
    connectionTimeoutMillis: 4000,
    statement_timeout: 4000,
    query_timeout: 6000,
  });
  try {
    await db.connect();
    await db.query("BEGIN");
    await db.query("SET LOCAL search_path = pg_catalog");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [schema]);
    const prior = await db.query(
      "SELECT 1 FROM pg_namespace WHERE nspname=$1",
      [schema],
    );
    if (!prior.rowCount) {
      await db.query("CREATE SCHEMA " + schema);
      await db.query(
        "CREATE ROLE " + role + " NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS",
      );
      await db.query("GRANT " + role + " TO CURRENT_USER");
      await db.query("REVOKE ALL ON SCHEMA " + schema + " FROM PUBLIC");
      await db.query("GRANT USAGE ON SCHEMA " + schema + " TO " + role);
      for (const name of plan.tables) {
        const table = schema + '."' + name + '"';
        await db.query(
          "CREATE TABLE " +
            table +
            " (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id text NOT NULL, payload jsonb NOT NULL DEFAULT '{}'::jsonb)",
        );
        await db.query("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY");
        await db.query("ALTER TABLE " + table + " FORCE ROW LEVEL SECURITY");
        const rule = "tenant_id = current_setting('app.tenant_id', true)";
        await db.query(
          "CREATE POLICY tenant_scope ON " +
            table +
            " FOR ALL TO " +
            role +
            " USING (" +
            rule +
            ") WITH CHECK (" +
            rule +
            ")",
        );
        await db.query(
          "GRANT SELECT, INSERT, UPDATE, DELETE ON " + table + " TO " + role,
        );
      }
    }
    await db.query("SET LOCAL ROLE " + role);
    await db.query("SAVEPOINT isolation_probe");
    for (const name of plan.tables) {
      const table = schema + '."' + name + '"';
      await db.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      const insert = await db.query(
        "INSERT INTO " + table + " (tenant_id) VALUES ($1) RETURNING id",
        [tenant],
      );
      await db.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenant + "_other",
      ]);
      const rows = await db.query("SELECT id FROM " + table + " WHERE id=$1", [
        insert.rows[0].id,
      ]);
      if (rows.rowCount !== 0) throw Error("Policy isolation failed");
    }
    await db.query("ROLLBACK TO SAVEPOINT isolation_probe");
    if (Date.now() >= expires) throw Error("Expired grant");
    await db.query("COMMIT");
    return { schema, role, verified: plan.tables.length };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await db.end();
  }
}
