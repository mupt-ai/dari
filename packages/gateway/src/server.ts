import type { Gateway } from "./gateway.js";
import { startServer as listen } from "./http/serve.js";

export type ServerOptions = {
  gateway: Gateway;
  port: number;
  hostname?: string;
  http2?: boolean;
};

/** Serve an existing gateway with Bun. Bind to loopback unless explicitly exposed. */
export function startServer({ gateway, port, hostname = "127.0.0.1", http2 }: ServerOptions) {
  return listen(port, request => gateway.fetch(request), { hostname, http2 });
}
