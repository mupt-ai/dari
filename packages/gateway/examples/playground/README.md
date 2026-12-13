# Gateway Playground

Run one `createGateway` instance for two teams. Both can request the same model, but the reply identifies the team by the credential the provider received. The browser and CLI send real Chat Completions requests to the same app. The provider is scripted locally using the gateway package's test stub. No account or API key is needed.

## Run

From the root of the Dari Bun workspace:

```sh
bun install --frozen-lockfile
(cd packages/router && bun run build)
cd packages/gateway/examples/playground
bun start
```

Open `http://127.0.0.1:3400` in a browser. Choose Coral and Shared, then **Send Request**. Switch to Pine and repeat. The greeting changes from `Hello from coral on shared.` to `Hello from pine on shared.` Switch the model to Reef to see Pine denied without increasing its completed request count.

In another terminal, from this example directory:

```sh
bun cli.js coral shared stream
bun cli.js pine shared json
bun cli.js pine grove stream
bun cli.js pine reef json     # 400: not granted
bun cli.js unknown shared     # 401: unknown team
bun cli.js pine usage
bun test app.test.js
```

The server accepts `PORT`; set `PLAYGROUND_URL` to the matching origin for the CLI. The tests start their own instance and check concurrent requests, usage attribution and denials before provider execution.

## How It Works

- [app.ts](app.ts) resolves the caller's grant, then looks up the same credential slot separately for each team. `gateway.fetch` handles `POST /v1/chat/completions`. The grants name `custom/shared`, `custom/reef` and `custom/grove`; clients request an explicit model with the `dari/model/` prefix.
- [reply.ts](reply.ts) sends three text chunks and fixed usage. [client.js](client.js) handles streaming and JSON for both interfaces.
- `onUsage` counts completed requests and tokens in memory. `GET /usage` returns only the caller's counters. Restarting resets them.

**Local demo only.** Team names are public demo tokens. Anyone who can reach the app can choose either team. Keep it on loopback and use only synthetic data. In a real app, validate the caller's session and look up credentials in a server-side vault.
