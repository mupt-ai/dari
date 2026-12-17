/** Server-side connections for confidential Link apps (Node and Bun). */
import {
  childToken, createLinkToken, exchange, grant, LinkError, linkFetch, revoke, usage, type LinkGrant,
} from "./client.js";
import { decodeCredentials, encodeCredentials, mergeCredentials } from "./credentials.js";
import { linkModels, linkRequestName, resolveLinkModel } from "./models.js";

/** Encrypt the entire record. Never send it to a browser or sandbox. */
export type LinkConnectionSecret = {
  refreshToken: string;
  grant: Pick<LinkGrant, "grantId" | "plans" | "models">;
  credentials?: string;
};

export type LinkConnectionStore = {
  load(): Promise<LinkConnectionSecret | undefined>;
  /** Apply under a row lock. Reject if deleted or the write did not commit. */
  update(change: (current: LinkConnectionSecret) => LinkConnectionSecret): Promise<unknown>;
};

type Approval = { code: string; redirectUri?: string; codeVerifier?: string };
export type LinkAppOptions = { gatewayUrl: string; clientId: string; clientSecret: string; fetch?: typeof fetch };

// Never follow redirects with a refresh token in the body or a credentials header.
function client(app: LinkAppOptions) {
  const { clientId, clientSecret, gatewayUrl } = app;
  if (!clientSecret) throw new LinkError("invalid_request", "A connection requires a client secret.", 0);
  const send = app.fetch ?? fetch;
  return {
    clientId, clientSecret, gatewayUrl: gatewayUrl.replace(/\/+$/, ""),
    fetch: ((input, init) => send(input, { ...init, redirect: "error" })) as typeof fetch,
  };
}

/** Bind the app once. Each user's grant stays in a separate encrypted store. */
export function createLink(app: LinkAppOptions) {
  const bound = { ...app };
  const options = client(bound);
  return {
    createToken: (request: Omit<Parameters<typeof createLinkToken>[0], keyof LinkAppOptions> = {}) =>
      createLinkToken({ ...request, ...options }),
    connect: connectLink.bind(null, bound),
    connection: linkConnection.bind(null, bound),
    revoke: (secret: LinkConnectionSecret) => revoke({ ...options, token: secret.refreshToken }),
  };
}

const unpack = (bundle?: string) => bundle === undefined ? {} : decodeCredentials(bundle);

/** Commit a new approval, ending the replaced grant only after the write.
 * `save` must reject only on a definite rollback. A failed update must never
 * revoke the grant already in use. Cleanup is best effort. */
export async function connectLink(
  app: LinkAppOptions,
  approval: Approval,
  previous: LinkConnectionSecret | undefined,
  save: (draft: LinkConnectionSecret, apply: (current: LinkConnectionSecret) => LinkConnectionSecret) => Promise<void>,
): Promise<void> {
  // The code might belong to another grant. Never send the previous bundle.
  const { code, redirectUri, codeVerifier } = approval;
  const { refreshToken, grantId, plans, models, credentials } = await exchange({
    ...client(app), code, redirectUri, codeVerifier,
  });
  const ids = new Set(plans.filter((p) => !p.kept_by || p.kept_by === "app").map((p) => p.id));
  const added = unpack(credentials);
  // A concurrent writer may already have committed this very grant.
  let alreadySaved = false;
  const apply = (current?: LinkConnectionSecret): LinkConnectionSecret => {
    const same = current?.grant.grantId === grantId;
    if (same) alreadySaved = true;
    if (!same && current?.grant.grantId !== previous?.grant.grantId) {
      throw new LinkError("connection_changed", "The connection changed during approval.", 409);
    }
    const kept = mergeCredentials(same ? unpack(current?.credentials) : {}, added, ids);
    return {
      refreshToken, grant: { grantId, plans, models },
      ...(Object.keys(kept).length ? { credentials: encodeCredentials(kept) } : {}),
    };
  };
  const draft = apply(previous);
  const end = (secret: LinkConnectionSecret) =>
    revoke({ ...client(app), token: secret.refreshToken }).catch(() => undefined);
  try {
    await save(draft, apply);
  } catch (error) {
    if (!alreadySaved) await end(draft);
    throw error;
  }
  if (previous && previous.grant.grantId !== grantId) await end(previous);
}

// Apply only the changes to the snapshot that was refreshed. A concurrent
// reconnect, deletion, or rotation of another plan must survive this write.
function refreshed(current: LinkConnectionSecret, previous: string, next: string): LinkConnectionSecret {
  const held = unpack(current.credentials);
  const incoming = unpack(next);
  for (const [id, old] of Object.entries(unpack(previous))) {
    if (JSON.stringify(held[id]) !== JSON.stringify(old)) continue;
    if (Object.hasOwn(incoming, id)) held[id] = incoming[id];
    else delete held[id];
  }
  const { credentials, ...rest } = current;
  return Object.keys(held).length ? { ...rest, credentials: encodeCredentials(held) } : rest;
}

/** Bind one grant. Every call checks that the store still holds that grant. */
export async function linkConnection(app: LinkAppOptions, store: LinkConnectionStore) {
  const options = client(app);
  const initial = await store.load();
  if (!initial) throw new LinkError("not_linked", "No Dari connection.", 401);
  const { refreshToken, grant: snapshot } = initial;
  const check = (record?: LinkConnectionSecret) => {
    if (!record || record.grant.grantId !== snapshot.grantId || record.refreshToken !== refreshToken) {
      throw new LinkError("not_linked", "The Dari connection changed.", 401);
    }
    return record;
  };
  const load = async () => check(await store.load()).credentials;
  const args = {
    ...options, refreshToken,
    credentials: {
      load,
      async saveRefresh(previous: string, next: string) {
        await store.update((record) => refreshed(check(record), previous, next));
        return (await load()) ?? null;
      },
    },
  };
  const fetcher = linkFetch(args);
  const models = linkModels(snapshot);
  return {
    models,
    grant: () => grant({ fetcher }),
    usage: (filters: { tags?: Record<string, string>; since?: Date; until?: Date; groupByTag?: string } = {}) =>
      usage({ ...filters, fetcher }),
    /** Only the child key and endpoint information go to the worker. */
    async child(request: { planId?: string; planKind?: string; models: { model: string; thinking?: string }[]; expiresIn?: number; tags?: Record<string, string> }) {
      const token = await childToken({
        ...args, expiresIn: request.expiresIn, tags: request.tags,
        planId: request.planId, planKind: request.planKind,
        models: request.models.map(({ model, thinking }) => ({ model: linkRequestName(model), thinking })),
      });
      return {
        ...token, openAiBase: `${options.gatewayUrl}/v1`, anthropicBase: options.gatewayUrl,
        host: new URL(options.gatewayUrl).hostname,
      };
    },
    /** Forward a JSON inference call, never arbitrary paths or caller credentials.
     * Supply trusted tags separately, not from the incoming headers. */
    async forward(path: string, request: { body: string; headers?: HeadersInit; tags?: Record<string, string>; signal?: AbortSignal }) {
      if (!["/v1/messages", "/v1/responses", "/v1/chat/completions"].includes(path.split("?")[0])) {
        throw new LinkError("invalid_request", "Expected a model endpoint.", 400);
      }
      const incoming = new Headers(request.headers);
      const headers = new Headers({ "content-type": "application/json" });
      for (const name of ["accept", "anthropic-version", "anthropic-beta"]) {
        const value = incoming.get(name);
        if (value) headers.set(name, value);
      }
      const tags = Object.entries(request.tags ?? {}).filter(([key, value]) => !/[,=]/.test(key) && !value.includes(","));
      if (tags.length) headers.set("x-dari-tags", tags.map(([key, value]) => `${key}=${value}`).join(","));
      let body = request.body;
      try {
        const payload = JSON.parse(body);
        if (typeof payload?.model === "string") {
          payload.model = linkRequestName(resolveLinkModel(models, payload.model));
          body = JSON.stringify(payload);
        }
      } catch { /* Let the gateway report invalid JSON. */ }
      const answer = await fetcher(path, { method: "POST", headers, body, signal: request.signal });
      const kept = new Headers(answer.headers);
      for (const key of ["content-length", "content-encoding", "transfer-encoding", "set-cookie", "dari-credentials"]) kept.delete(key);
      return new Response(answer.body, { status: answer.status, headers: kept });
    },
  };
}
