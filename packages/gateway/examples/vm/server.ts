// A gateway that keeps its Link users' plans and API keys in your own
// Postgres. Run it with Bun: `bun add @mupt-ai/dari-gateway && bun server.ts`,
// with DATABASE_URL and the variables in compose.yaml set.
import { runSelfHostedGateway } from "@mupt-ai/dari-gateway/bun";
import { SQL } from "bun";

const sql = new SQL(process.env.DATABASE_URL!);
await sql`CREATE TABLE IF NOT EXISTS dari_credentials (id text PRIMARY KEY, data text NOT NULL)`;

await runSelfHostedGateway({
  credentialStore: {
    list: async () => [...(await sql`SELECT id, data FROM dari_credentials`)],
    put: async ({ id, data }) => {
      await sql`INSERT INTO dari_credentials (id, data) VALUES (${id}, ${data})
                ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`;
    },
    delete: async (id) => {
      await sql`DELETE FROM dari_credentials WHERE id = ${id}`;
    },
  },
});
