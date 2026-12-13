/** The provider of every model an engine on this computer serves. */
export const LOCAL_PROVIDER = "local";

// Stable public identity for the standard /v1 router. Platforms resolve it
// to the caller's default router.
export const DEFAULT_ROUTER_ALIAS = "default";

// The most prefix hashes one router resolution looks up.
export const ROUTING_PREFIX_HASHES_MAX_COUNT = 200;

// The provider id of hosted Dari when a gateway connected to it calls it for
// a model, as `dari/model/<id>` with the user's Dari key.
export const HOSTED_DARI_PROVIDER = "dari";

// A request with this header set to `true` stays out of Activity: the
// platform keeps only what billing needs. A gateway in private mode sets it on
// every request, and on each it hands hosted Dari.
export const PRIVATE_HEADER = "x-dari-private";

// The comment line the Link relay ends a computer's event stream with when the
// computer disconnected mid-response, followed by the computer's name as a JSON
// string. Event-stream parsers skip comments; a gateway reads it to tell the
// app the computer went offline, not that the provider failed.
export const DEVICE_OFFLINE_COMMENT = ": dari-link-device-offline ";

// Set on the Link relay's 503 `link_device_offline` when the revision that
// answered no longer has the traffic and never handed the call to a computer.
// Asking once more reaches the revision that has it, and nothing runs twice.
export const RELAY_REPLACED_HEADER = "x-dari-relay-replaced";

// Set on the Link relay's 503 `link_device_offline` when no computer was
// handed the call, so nothing of it reached a provider and another computer
// may serve it. Without it the computer may have sent it on before it dropped.
export const RELAY_UNDELIVERED_HEADER = "x-dari-relay-undelivered";
