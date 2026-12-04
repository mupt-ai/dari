// Bun-only entry points: the Bun.serve HTTP server and the self-hosted
// gateway, whose state lives in bun:sqlite.
export { installShutdownHandlers, startServer } from "./http/serve.js";
export type { CredentialStore, StoredCredential } from "./self_host/credential_store.js";
export { runSelfHostedGateway, startSelfHostedGateway, type SelfHostedGatewayOptions } from "./self_host/main.js";
