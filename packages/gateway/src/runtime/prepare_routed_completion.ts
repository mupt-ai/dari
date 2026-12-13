import {
  newestConversationHit,
  type CandidatePruningAudit,
  type RouterPrefixHit,
} from "@mupt-ai/dari-router/policy-engine";

import { interactionConversationPrefix } from "../context/interaction_fingerprint.js";
import { clampRequestedEffort } from "../context/routing_context.js";
import { modelMetadataLookup } from "../providers/pi.js";
import {
  buildRoutingContext,
  derivePrefixLookupHashes,
  type ImageCapabilityPrunedModel,
  type RoutingContext,
} from "../context/routing_context.js";
import { isBackgroundRequest, type InteractionRequest } from "../interaction/types.js";
import { executionProviderForModel } from "../models/execution_provider.js";
import { codexModelConfig, subscriptionServes } from "../models/subscriptions.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import {
  gatewayPlatform,
  type RequestTags,
  type ResolveRouterRequest,
  type SessionPin,
} from "../platform/platform.js";
import { resolveRouter } from "../strategies/routing.js";
import { RequestReporter, type ReportedCandidatePruning } from "../telemetry/report.js";
import { RoutingBillingFinalization } from "../telemetry/billing_finalization.js";
import type { ClientHarness, ProviderCredential, ResolvedRouter, RouterRole } from "../types.js";
import { requestTags } from "./request_tags.js";
import { linkGrantAccess } from "../link/grant_access.js";
import type { LinkRequestCredentialMap } from "../link/credentials.js";
import { rolePrompt, withRoleModel } from "./role_model.js";
import { strictProviderAccess } from "./strict_provider_access.js";
import type { RoutedRuntimeReporter } from "./runtime_reporter.js";
import type { RoutedProtocol } from "./routed_protocol.js";
import {
  scopedHarnessAgentId,
  scopedHarnessConversationId,
  scopedHarnessSessionId,
  type HarnessConversationIdentity,
  type HarnessConversationScope,
} from "./harness_identity/index.js";

export type PreparedRoutedCompletion = {
  requestId: string;
  routerId: string;
  receivedAt: Date;
  interaction: InteractionRequest;
  protocol: RoutedProtocol;
  credentials: ResolvedRouter;
  billable: boolean;
  tags: RequestTags;
  harnessConversationIdentity?: HarnessConversationIdentity;
  routing: RoutingContext;
  // Present when this request is served by session pinning: the session's
  // pin key and the pair it pinned, null before its first routed turn.
  sessionPin?: { key: string; pin: SessionPin | null };
  // The agent role whose fixed router model this request is served.
  role?: RouterRole;
  // The router's prompt for this request's role, appended to the system
  // prompt sent to the provider. Routing and prefix matching never see it.
  rolePrompt?: string;
  // For routed background work: the latest row of the conversation of the
  // agent it works for, naming the model that agent is on.
  agentRow?: RouterPrefixHit;
  reporter: RoutedRuntimeReporter;
};

export async function prepareRoutedCompletion(args: {
  routerId: string;
  apiKey: string;
  interaction: InteractionRequest;
  protocol: RoutedProtocol;
  receivedAt: Date;
  startedMs: number;
  requestId: string;
  clientRequestId: string | null;
  tagsHeader: string | null;
  privateRequest?: boolean;
  clientHarness?: ClientHarness;
  clientHeaders?: Record<string, string>;
  harnessConversationIdentity?: HarnessConversationIdentity;
  linkCredentials?: LinkRequestCredentialMap;
}): Promise<PreparedRoutedCompletion> {
  // A JavaScript embedder can omit required hooks despite the platform type.
  // Refuse before dispatch rather than discovering lost usage at settlement.
  const platform = gatewayPlatform();
  if (typeof platform.recordRequest !== "function" || typeof platform.recordUsage !== "function") {
    throw new Error("Gateway request and usage accounting must be configured.");
  }
  const tags = requestTags(args.tagsHeader);
  // Eval relevance draws from the public catalog, which resolve only returns
  // on request.
  const resolveRequest = {
    routerId: args.routerId,
    apiKey: args.apiKey,
    includePublicEvalCatalog: true,
    clientHeaders: args.clientHeaders,
    ...(args.privateRequest ? { private: true } : {}),
    ...(args.linkCredentials === undefined ? {} : { linkCredentials: args.linkCredentials }),
  };
  // Direct /v1 callers are authenticated by API key, so their canonical
  // organization router is not known until this resolve completes. Fingerprint
  // the stable public alias here; prefix lookup remains tenant-safe because the
  // platform scopes every hash query to the resolved canonical router.
  const prefixFingerprintRouterId = args.routerId;
  const background = isBackgroundRequest(args.interaction);
  const prefixHashes = background ? [] : derivePrefixLookupHashes(
    prefixFingerprintRouterId,
    args.interaction,
  );
  let credentials = await resolveRouter({
    ...resolveRequest,
    prefixHashes,
    clientHarness: args.clientHarness,
    // Re-resolved below with the harness conversation, whose credentials serve.
    ...(!background && args.harnessConversationIdentity !== undefined ? { provisional: true } : {}),
  });
  const canonicalRouterId = credentials.router_id;
  const organizationId = credentials.organization_id;
  const billingFinalization = new RoutingBillingFinalization({
    requestId: args.requestId,
    organizationId,
  });
  const harnessScope = {
    organizationId: credentials.organization_id,
    routerId: credentials.router_id,
    apiKeyId: credentials.api_key_id,
    attributedUserId: credentials.attributed_user_id,
  };
  const agentSessionId = args.harnessConversationIdentity === undefined
    ? undefined
    : scopedHarnessSessionId({
        // Subagent qualifiers scope a conversation, not the session it belongs to.
        identity: { ...args.harnessConversationIdentity, qualifiers: undefined },
        sourceProtocol: args.interaction.activitySourceProtocol ?? args.interaction.sourceProtocol,
        scope: harnessScope,
      });
  const harnessConversationId = args.harnessConversationIdentity === undefined
    ? undefined
    : scopedHarnessConversationId({
        identity: args.harnessConversationIdentity,
        sourceProtocol: args.interaction.activitySourceProtocol ?? args.interaction.sourceProtocol,
        scope: harnessScope,
        conversationPrefix: args.interaction.agentContext === undefined
          ? interactionConversationPrefix(args.interaction)
          : JSON.stringify([
              args.interaction.agentContext.requestClass,
              interactionConversationPrefix(args.interaction),
            ]),
      });
  if (!background && harnessConversationId !== undefined) {
    // Hash matches may contain only older history after a client rewrites its
    // tail. Always resolve the trusted conversation too so lease recovery sees
    // its latest serving row, not just whichever old prefixes still match.
    // Unrelated work under the same harness session has a different id.
    const conversationCredentials = await resolveRouter({
      ...resolveRequest,
      prefixHashes,
      conversationId: harnessConversationId,
      clientHarness: args.clientHarness,
    });
    if (
      conversationCredentials.organization_id !== organizationId ||
      conversationCredentials.router_id !== canonicalRouterId
    ) {
      throw new Error("Repeated router resolution changed request ownership.");
    }
    credentials = conversationCredentials;
  }
  // Claude Code runs compaction, side questions and its other forked work on
  // the model of the agent they serve. On routing, that is the model the
  // agent's conversation is on, read from its latest row.
  const agentRow = background
    && args.harnessConversationIdentity !== undefined
    && credentials.strict !== true
    && explicitModelId(args.interaction.model) === null
    ? await agentConversationRow({
        resolveRequest: {
          routerId: args.routerId,
          apiKey: args.apiKey,
          clientHarness: args.clientHarness,
          ...(args.linkCredentials === undefined ? {} : { linkCredentials: args.linkCredentials }),
        },
        identity: args.harnessConversationIdentity,
        interaction: args.interaction,
        scope: harnessScope,
      })
    : undefined;
  const roleModel = withRoleModel(credentials, args.interaction);
  const prompt = rolePrompt(credentials, args.interaction);
  const strictAccess = strictProviderAccess(credentials, roleModel.interaction.model);
  const access = linkGrantAccess(strictAccess.credentials, roleModel.interaction);
  credentials = access.credentials;
  // Private and ZDR are one thing: Dari keeps no record beyond billing, and
  // providers are asked not to retain (credentials.zdr). A private request
  // and every request on a private (ZDR) router get both. A Dari Link app's
  // usage is read back from its requests, so they are kept.
  if (args.privateRequest || credentials.private || credentials.zdr) {
    credentials = { ...credentials, private: !credentials.link_grant_id, zdr: true };
  }
  // A child token's tags label every request it makes, whatever the request says.
  Object.assign(tags, credentials.link_tags);
  args = {
    ...args,
    interaction: clampRequestedEffort(
      access.interaction,
      credentials,
      modelMetadataLookup(credentials.model_configs),
    ),
  };
  if (!strictAccess.refused) credentials = await withProviderCredentials(credentials, args.apiKey, args.clientHarness);
  const billable = true;
  const routing = await buildRoutingContext({
    routerId: prefixFingerprintRouterId,
    interaction: args.interaction,
    credentials,
    explicitConversationId: harnessConversationId,
    receivedAt: args.receivedAt,
  });
  const candidateResolution = routing.candidateResolution;
  let sessionPin: PreparedRoutedCompletion["sessionPin"];
  if (
    !credentials.zdr &&
    credentials.session_pinning === true &&
    credentials.strict !== true &&
    !background &&
    explicitModelId(args.interaction.model) === null
  ) {
    // Harness identity keys the main agent and each subagent separately and
    // survives compaction. Claude Code names its subagents only with gateway
    // hint headers; without them, and for callers with no harness identity,
    // each conversation is pinned on its own.
    const identity = args.harnessConversationIdentity;
    const unclassifiedClaudeCode = identity?.kind === "claude_code_session"
      && args.interaction.agentContext?.requestClass === "unknown";
    const key = identity === undefined || unclassifiedClaudeCode
      ? routing.conversationId
      : scopedHarnessAgentId({
          identity,
          sourceProtocol: args.interaction.activitySourceProtocol ?? args.interaction.sourceProtocol,
          scope: harnessScope,
        });
    const pin = await platform.readSessionPin({ routerId: canonicalRouterId, pinKey: key });
    sessionPin = { key, pin };
  }
  const reporter = new RequestReporter({
    requestId: args.requestId,
    clientRequestId: args.clientRequestId,
    tags,
    credentials,
    routerId: canonicalRouterId,
    interaction: args.interaction,
    harnessConversationIdentity: args.harnessConversationIdentity,
    leaseDepth: routing.leaseDepth,
    providerBlockDepthFor: routing.providerBlockDepthFor,
    zdr: routing.zdr,
    strategy: candidateResolution.strategy,
    receivedAt: args.receivedAt,
    startedMs: args.startedMs,
    conversationId: routing.conversationId,
    isNewConversation: routing.isNewConversation,
    agentSessionId,
    identityMatchDepth: routing.identityMatchDepth,
    identityHit: routing.identityHit,
    hits: routing.hits,
    costEstimates: routing.reportingCostEstimates,
    candidates: candidateResolution.candidates,
    sessionPinKey: sessionPin?.key,
    pruning: reportedPruning(
      candidateResolution.pruning,
      routing.imageCapabilityPrunedModels,
    ),
    pricing: routing.pricing,
    chainByModel: routing.prefix.chainByModel,
    looseChain: routing.prefix.looseChain,
    targetsByModel: routing.targetsByModel,
    fingerprints: routing.prefix.fingerprints,
    billingFinalization,
  });

  return {
    requestId: args.requestId,
    routerId: canonicalRouterId,
    receivedAt: args.receivedAt,
    interaction: args.interaction,
    protocol: args.protocol,
    credentials,
    billable,
    tags,
    harnessConversationIdentity: args.harnessConversationIdentity,
    routing,
    ...(sessionPin === undefined ? {} : { sessionPin }),
    ...(roleModel.role === undefined ? {} : { role: roleModel.role }),
    ...(prompt === undefined ? {} : { rolePrompt: prompt }),
    ...(agentRow === undefined ? {} : { agentRow }),
    reporter,
  };
}

/* The latest row of the conversation a background request works for. Forked
   work carries that agent's transcript, so it names the same conversation
   under the agent's own request class. An agent with an id is usually a
   subagent, which Claude Code may have run as a workflow agent, but may be a
   main agent (an Agent Teams teammate). Other background work
   (a web search, a safety check) carries its own transcript and finds none. */
async function agentConversationRow(args: {
  resolveRequest: Pick<ResolveRouterRequest, "routerId" | "apiKey" | "clientHarness" | "linkCredentials">;
  identity: HarnessConversationIdentity;
  interaction: InteractionRequest;
  scope: HarnessConversationScope;
}): Promise<RouterPrefixHit | undefined> {
  const namedAgent = (args.identity.qualifiers?.length ?? 0) > 0
    || (args.identity.kind === "codex_thread" && args.identity.parentThreadId !== undefined);
  const prefix = interactionConversationPrefix(args.interaction);
  for (const requestClass of namedAgent ? ["subagent", "workflow", "main"] : ["main"]) {
    const conversationId = scopedHarnessConversationId({
      identity: args.identity,
      sourceProtocol: args.interaction.activitySourceProtocol ?? args.interaction.sourceProtocol,
      scope: args.scope,
      conversationPrefix: JSON.stringify([requestClass, prefix]),
    });
    // Read-only: none of this resolve's credentials serve the request.
    const resolved = await resolveRouter({ ...args.resolveRequest, conversationId, provisional: true });
    const row = newestConversationHit(resolved.prefix_hits, conversationId)?.entry;
    if (row !== undefined) return row;
  }
  return undefined;
}

// Ask the platform for each enabled model's credential up front, so provider
// execution stays synchronous.
async function withProviderCredentials(
  credentials: ResolvedRouter,
  apiKey: string,
  clientHarness: ClientHarness | undefined,
): Promise<ResolvedRouter> {
  const platform = gatewayPlatform();
  // Link resolution already selected the grant's plans and keys. The general
  // provider hook has no grant scope and could replace them with an app key.
  if (credentials.link_grant_id || platform.resolveProviderCredential === undefined) return credentials;
  const resolved = await Promise.all(
    credentials.enabled_models.map(async (model) => [
      model,
      await platform.resolveProviderCredential!({
        provider: executionProviderForModel(credentials, model),
        model,
        routerId: credentials.router_id,
        organizationId: credentials.organization_id,
        apiKey,
        ...(clientHarness ? { clientHarness } : {}),
      }),
    ] as const),
  );
  const provider_credentials: Record<string, ProviderCredential> = { ...credentials.provider_credentials };
  const model_configs = { ...credentials.model_configs };
  for (const [model, credential] of resolved) {
    if (!credential?.apiKey.trim()) continue;
    const plan = credential.subscription;
    if (plan !== undefined && !subscriptionServes(plan, executionProviderForModel(credentials, model), clientHarness)) continue;
    provider_credentials[model] = credentials.strict ? structuredClone(credential) : credential;
    if (plan === "openai_codex") {
      // A plan hosted Dari holds runs on the Codex backend. Keep the catalog's
      // limits and thinking levels; only the serving endpoint changes.
      model_configs[model] = {
        ...model_configs[model],
        ...codexModelConfig(model, credentials.model_prices?.[model] ?? null),
      };
    }
  }
  return { ...credentials, provider_credentials, model_configs };
}

// Core's cache-aware pruning audit, extended with the context layer's image
// capability exclusions. The exclusions survive on their own when custom
// routing produced no core audit (missing config), so the error path keeps
// its candidate_pruning trail.
function reportedPruning(
  core: CandidatePruningAudit | null,
  imagePruned: ImageCapabilityPrunedModel[] | undefined,
): ReportedCandidatePruning | null {
  if (imagePruned === undefined) return core;
  const capability = { capability_pruned_models: imagePruned };
  return core === null ? capability : { ...core, ...capability };
}

