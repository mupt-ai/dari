// Bun-only entry points: the Bun.serve HTTP server and the self-hosted
// gateway, whose state lives in bun:sqlite.
export { installShutdownHandlers, startServer, type ServerOptions } from "./http/serve.js";
export type { CredentialStore, StoredCredential } from "./self_host/credential_store.js";
export { runSelfHostedGateway, startSelfHostedGateway, type SelfHostedGatewayOptions } from "./self_host/main.js";
export { restrictedLinkVersion, startStubGateway, anthropicReply, type StubGateway, type StubGatewayOptions } from "./self_host/stub_gateway.js";
export { DeviceRelay } from "./self_host/device_relay.js";
export { secretBoxFromEnv } from "./self_host/secret_box.js";
export { SubscriptionStore } from "./self_host/subscriptions/index.js";
export { sqlitePrepaidStore } from "./self_host/prepaid_store.js";
