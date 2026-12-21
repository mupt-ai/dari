import { createHash } from "node:crypto";
import { LINK_ACCESS_TOKEN_PREFIX } from "../protocol/input/router_model.js";
import { isChatGPTSignIn, type PlanRecord, type SubscriptionStore } from "./subscriptions/index.js";

// A new login, another workspace or a different Mac must not inherit consent.
export function localChatGPTBinding(store: SubscriptionStore, plan: PlanRecord): string | null {
  if (plan.owner !== null || plan.provider !== "openai_codex" || !isChatGPTSignIn(plan.refreshToken)
    || (!plan.accountId && !plan.accountEmail)) return null;
  const clientId = plan.refreshToken.split(":", 2)[1];
  if (!clientId) return null;
  const identity = [store.agentHostId(), plan.id, clientId, plan.accountId, plan.accountEmail];
  return `siwc_${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

// Only mounted on the paired, loopback-only listener. No prompt, tools or
// caller-supplied headers go to Link. No Link token goes to OpenAI.
export async function localChatGPTRequest(
  request: Request, store: SubscriptionStore, deviceId: string,
  serve: (request: Request, plan: string, model: string, binding?: string) => Promise<Response>,
  inspect: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  const denied = () => Response.json({ error: "local_chatgpt_required" }, { status: 403 });
  const authorization = request.headers.get("authorization");
  if (request.method !== "POST" || request.headers.has("origin") || !authorization?.startsWith(`Bearer ${LINK_ACCESS_TOKEN_PREFIX}`)) return denied();
  const body = await request.json().catch(() => null) as { model?: unknown } | null;
  const model = body?.model;
  if (typeof model !== "string" || !/^dari\/model\/(openai|local)\//.test(model)) return denied();
  const response = await inspect("https://routing.dari.dev/v1/link/grant", {
    headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(10000), cache: "no-store",
  }).catch(() => null);
  if (!response?.ok) return denied();
  const grant = await response.json().catch(() => null) as {
    scope: string; state: string; plans: { local_chatgpt?: string; device?: { id: string; online: boolean }; state: string;
      kind: string; kept_by: string; models: { id: string }[] }[];
  } | null;
  if (grant?.scope !== "route" || grant.state !== "ready" || !Array.isArray(grant.plans)) return denied();
  const accounts = grant.plans.filter(plan => plan.kind === "openai_codex");
  const account = accounts[0];
  if (accounts.length !== 1 || !account?.local_chatgpt || !grant.plans.every(plan =>
    plan.kept_by === "device" && plan.device?.id === deviceId && plan.device.online
    && (plan === account || (plan.kind === "local" && !plan.local_chatgpt)))) return denied();
  const local = model.startsWith("dari/model/local/");
  const plan = grant.plans.find(entry => entry.kind === (local ? "local" : "openai_codex")
    && entry.state === "ready" && entry.models?.some(item => item.id === model));
  if (!plan) return denied();
  const upstream = new Request("http://127.0.0.1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: request.signal,
  });
  const name = model.slice("dari/model/".length);
  if (local) return serve(upstream, name, name);
  const credential = store.list().find(item => localChatGPTBinding(store, item) === account.local_chatgpt);
  if (!credential || credential.signInRefused !== null) return denied();
  return serve(upstream, credential.id, name, account.local_chatgpt);
}
