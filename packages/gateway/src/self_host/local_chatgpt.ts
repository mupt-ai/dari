import { createHash } from "node:crypto";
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
