import { HttpError } from "./http/errors.js";
import { createRequestHandler } from "./http/handler.js";
import { createEmbeddedPlatform, type StrictGatewayOptions } from "./platform/embedded.js";
import type { GatewayPlatform, RequestRecord } from "./platform/platform.js";
import { DEFAULT_ROUTER_ALIAS } from "./platform/routing_contract.js";
import { createPrioritySelectorBackend } from "./strategies/priority_selector.js";
import type { SelectorBackend } from "./strategies/routing.js";

export interface Gateway {
  fetch(request: Request): Promise<Response>;
}

export interface PlatformGatewayOptions {
  platform: GatewayPlatform;
  selector: SelectorBackend;
  resolveGrant?: never;
}

export interface InlineGrant {
  /** Attribution for this request, reported as summary.organization_id. */
  subject: string;
  models: readonly {
    /** Provider-qualified slug, e.g. openai/gpt-4o. */
    model: string;
    provider: string;
    credential: { type: "key"; key: string };
  }[];
}

export interface InlineGatewayOptions {
  platform?: never;
  selector?: never;
  credential?: never;
  routerId?: never;
  resolveGrant(request: { token: string }): InlineGrant | Promise<InlineGrant>;
  onUsage?(record: Pick<RequestRecord, "summary" | "tags">): void;
  onError?: StrictGatewayOptions<unknown>["onError"];
}

export function createGateway(options: InlineGatewayOptions): Gateway;
export function createGateway<T>(options: StrictGatewayOptions<T>): Gateway;
export function createGateway(options: PlatformGatewayOptions): Gateway;
export function createGateway<T>(options: PlatformGatewayOptions | StrictGatewayOptions<T> | InlineGatewayOptions): Gateway {
  if ("platform" in options || "selector" in options) {
    if (!options.platform || !options.selector || "resolveGrant" in options) {
      throw new TypeError("Supply platform and selector together, without resolveGrant.");
    }
    return { fetch: createRequestHandler({ platform: options.platform, selectorBackend: options.selector }) };
  }
  if (typeof options.resolveGrant !== "function") throw new TypeError("Expected resolveGrant.");
  if (!options.credential) return createGateway(inlineOptions(options));

  const selectorBackend = createPrioritySelectorBackend();
  return {
    fetch(request) {
      const platform = createEmbeddedPlatform(options);
      return createRequestHandler({ platform, selectorBackend })(request);
    },
  };
}

// Use the same request-local vault and strict execution path as a host with stored keys.
function inlineOptions(options: InlineGatewayOptions): StrictGatewayOptions<Map<string, string>> {
  return {
    routerId: DEFAULT_ROUTER_ALIAS,
    async resolveGrant(request) {
      const { subject, models } = await options.resolveGrant(request);
      const context = new Map<string, string>();
      const targets = models.map(({ model, provider, credential }) => {
        if (!provider || provider.includes("/") || !model.startsWith(`${provider}/`) ||
            model.length === provider.length + 1 || credential.type !== "key" || !credential.key) {
          throw new HttpError(401, "Invalid model grant.", "invalid_api_key");
        }
        context.set(model, credential.key);
        return { model, credentialId: model };
      });
      return { organizationId: subject, context, models: targets };
    },
    async credential(keys, id) {
      return { kind: "direct", apiKey: keys.get(id)! };
    },
    onUsage: (_, record) => options.onUsage?.(record),
    onError: (error, request) => options.onError?.(error, request),
  };
}
