import { createGateway, HttpError } from "@mupt-ai/dari-gateway";
import { startStubGateway } from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import { reply } from "./reply";

// Public demo identities, not authentication. Both teams use the same model
// and vault slot, but the provider must see different credentials.
const teams = {
  coral: { key: crypto.randomUUID(), models: ["custom/shared", "custom/reef"] },
  pine: { key: crypto.randomUUID(), models: ["custom/shared", "custom/grove"] },
};
type Team = keyof typeof teams;

export async function playground() {
  const usage = {
    coral: { completed: 0, input: 0, output: 0 },
    pine: { completed: 0, input: 0, output: 0 },
  };
  const stub = await startStubGateway({
    upstream({ token, model }) {
      const team = token === teams.coral.key ? "coral" : token === teams.pine.key ? "pine" : null;
      if (!team) return new Response(null, { status: 401 });
      return reply(team, model);
    },
  });
  const gateway = createGateway<Team>({
    routerId: "playground",
    resolveGrant({ token }) {
      if (token !== "coral" && token !== "pine") throw new HttpError(401, "Unknown team.");
      return {
        organizationId: token,
        context: token,
        models: teams[token].models.map(model => ({ model, credentialId: "local" })),
      };
    },
    async credential(team, id) {
      if (id !== "local") throw new HttpError(403, "Unknown credential.");
      return { kind: "custom", apiKey: teams[team].key, baseUrl: `${stub.controlUrl}/v1` };
    },
    onUsage(team, { summary }) {
      if (summary.status !== "completed") return;
      usage[team].completed++;
      usage[team].input += summary.input_tokens ?? 0;
      usage[team].output += summary.output_tokens ?? 0;
    },
    onError() { console.error("Gateway request failed."); },
  });

  return {
    stop: () => stub.stop(),
    get calls() { return stub.calls.length; },
    fetch(request: Request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET") {
        if (path === "/") return new Response(Bun.file(import.meta.dir + "/index.html"));
        if (path === "/client.js") return new Response(Bun.file(import.meta.dir + "/client.js"));
        if (path === "/usage") {
          const auth = request.headers.get("authorization");
          const team = auth === "Bearer coral" ? "coral" : auth === "Bearer pine" ? "pine" : null;
          if (!team) return new Response(null, { status: 401 });
          return Response.json(usage[team], { headers: { "cache-control": "no-store" } });
        }
      }
      if (path === "/v1/chat/completions" && request.method === "POST") return gateway.fetch(request);
      return new Response(null, { status: 404 });
    },
  };
}

if (import.meta.main) {
  const app = await playground();
  const server = Bun.serve({
    hostname: Bun.env.HOST ?? "127.0.0.1", port: Number(Bun.env.PORT ?? 3400),
    maxRequestBodySize: 16384, fetch: app.fetch,
  });
  console.log(`Playground listening on port ${server.port}`);
  async function stop() {
    await server.stop(true);
    await app.stop();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
