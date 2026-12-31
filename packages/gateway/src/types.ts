import type { Source } from "./models/sources.js";
import type {
  CustomRouterRule,
  Provider,
  ReasoningEffort,
  RouterEval,
  RouterEvalScore,
  RouterModelPrice,
  RouterPrefixHit,
  RoutingDecision,
} from "@mupt-ai/dari-router/policy-engine";
// The router resolution contract between the gateway runtime and its
// platform. All algorithmic routing types live in @mupt-ai/dari-router.

// "subscription" is a personal Codex/Claude Code plan serving the request in
// place of the router's configured key. It bills no tokens, so it never takes
// the managed-key billing path, and telemetry reports it as its own source.
export type ProviderKeySource = "user" | "managed" | "subscription";

export type BearerProviderAuth = {
  type: "bearer";
  apiKey: string;
};

export type AwsSigV4ProviderAuth = {
  type: "aws_sigv4";
  access_key_id: string;
  secret_access_key: string;
  session_token?: string | null;
  region: string;
};

// A customer IAM role the routing runtime assumes with Dari's own AWS
// identity before signing Bedrock requests; the resolve payload carries no
// customer secret for this type.
export type AwsAssumeRoleProviderAuth = {
  type: "aws_assume_role";
  role_arn: string;
  external_id: string;
  region: string;
};

// This machine's own AWS identity (an EKS service account or Pod Identity, an
// instance or task role, AWS_PROFILE), for a gateway an operator runs in their
// own AWS account. Serves only where the operator set
// DARI_GATEWAY_AWS_AMBIENT_AUTH=true; hosted Dari never does.
export type AwsAmbientProviderAuth = {
  type: "aws_ambient";
  region: string;
};

// Authentication a provider call can use directly.
export type ResolvedProviderAuth = BearerProviderAuth | AwsSigV4ProviderAuth;

// A personal plan whose access token serves its provider's models in place of
// an API key:
// - "openai_codex": a ChatGPT plan; the token is the one Sign in with ChatGPT
//   issues, served on OpenAI's Responses API, or a Codex sign-in's, served
//   through the Codex backend.
// - "anthropic_claude_code": a Claude Code plan; the token is the OAuth token
//   `claude setup-token` prints. It serves Claude Code clients only.
// - "meta_muse": a Meta (Muse) sign-in; the token is the Model API key the
//   sign-in mints (Pi's Meta OAuth `access`).
// - "opencode_go": an OpenCode Go plan; the token is the plan's API key.
// - "xai_grok": a SuperGrok or X Premium sign-in; the token is its OAuth
//   access token.
// - "vercel_token_pass": a Vercel Token Pass; the token is its AI Gateway key.
export type SubscriptionKind =
  | "openai_codex"
  | "anthropic_claude_code"
  | "meta_muse"
  | "opencode_go"
  | "xai_grok"
  | "vercel_token_pass";

// A bearer credential an embedding platform supplies for one request through
// GatewayPlatform.resolveProviderCredential, optionally with its own endpoint.
// With `subscription`, `apiKey` is that plan's access token; the platform keeps
// it fresh.
export type ProviderCredential = {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  subscription?: SubscriptionKind;
  // A resolved personal plan: quota holds and usage belong to this credential.
  credentialId?: string;
  // That plan's name, as Activity shows it: its owner's label, else its
  // account's email.
  account?: string;
  // The provider's own id for that plan's account, when known (a ChatGPT
  // account id). Plans with the same one share one cap on calls at once
  // (providers/plan_concurrency.ts); without it the plan has its own.
  accountId?: string;
  // Dari's managed key: billed to the organization's credits.
  managed?: true;
};

export type ProviderAuth = ResolvedProviderAuth | AwsAssumeRoleProviderAuth | AwsAmbientProviderAuth;

export type AwsProviderAuth = AwsSigV4ProviderAuth | AwsAssumeRoleProviderAuth | AwsAmbientProviderAuth;

export type PublicEvalCatalogScore = RouterEvalScore & {
  source_row_name?: string | null;
  source_date?: string | null;
  last_synced_at?: string | null;
  sample_count?: number | null;
};

export type PublicEvalCatalogCard = Omit<RouterEval, "scores"> & {
  source_id: string;
  source_name: string;
  source_url: string;
  harness: string;
  updated_at: string | null;
  scores: PublicEvalCatalogScore[];
};

// A decision as served: session-pinned decisions say so in response headers
// and Anthropic routing metadata.
export type ServedDecision = RoutingDecision & { sessionPinned?: boolean };

// The coding agent a request comes from.
export type { ClientHarness } from "./harnesses/index.js";

export type ResolvedRouterModelConfig = {
  provider: string;
  native_model_id: string;
  api: string;
  base_url?: string | null;
  // Trust this endpoint's usage.cost and expose its response model in request summaries.
  provider_reports_usage?: boolean;
  // Messages endpoints that require adaptive rather than budgeted thinking.
  adaptive_thinking?: boolean;
  // Sent with every call to the endpoint.
  headers?: Record<string, string>;
  context_window?: number | null;
  standard_context_limit?: number | null;
  allow_long_context?: boolean;
  max_output_tokens?: number | null;
  // What a configured endpoint's model reads, in place of the catalog's.
  input?: ("text" | "image")[];
  supported_thinking_levels?: ReasoningEffort[] | null;
  default_thinking_level?: ReasoningEffort | null;
  average_output_tokens?: Partial<Record<ReasoningEffort, number>> | null;
  cost: RouterModelPrice;
  supports_managed_key?: boolean;
  fast_mode?: boolean;
  fast_mode_cost?: RouterModelPrice | null;
  // Copied from the router at execution time, like allow_long_context.
  zdr?: boolean;
  // Served on a ChatGPT plan's Sign in with ChatGPT token, which takes only
  // part of OpenAI's Responses API.
  chatgpt_plan?: boolean;
};

// Another way to serve a model when the one before it fails within a request:
// one of the user's plans, whose token the gateway fetches through
// GatewayPlatform.nextSubscription, or without `subscription` the router's
// API credential for `config.provider` (provider_keys / provider_auth).
export type ModelFallback = {
  config: ResolvedRouterModelConfig;
  subscription?: SubscriptionKind | null;
  // Served by Dari's managed key for config.provider (managed_keys).
  managed?: true;
  // The same plan's account on another of the user's computers, supplied up
  // front. It serves only when the relay never handed the call to the
  // computer before it (nothing reached a provider); for any other failure
  // that call may have run, or it has that computer's quota and token.
  device?: ProviderCredential;
};

/** Why a Dari Link grant cannot serve one provider's models now. */
export type LinkUnavailable = {
  code:
    | "subscription_exhausted"
    | "grant_budget_exhausted"
    | "link_device_offline"
    | "credentials_expired"
    | "credentials_missing"
    | "provider_error"
    | "plan_moved";
  message: string;
  resets_at?: string | null;
  // The granted plan or key ids behind `credentials_expired`, `credentials_missing`, or `plan_moved`.
  plans?: string[];
};

// Subagents include workflow agents. Background requests have no role.
export type RouterRole = "main" | "subagent";

/** A router tier with the models something can pay for now (runtime/tiers.ts). */
export type ResolvedTier = {
  list: "main" | "subagents";
  // The tier's place in its list, from 1.
  tier: number;
  route: "auto" | "ordered" | "rules";
  rules?: CustomRouterRule[];
  // Text added to the system prompt when this tier serves.
  prompt?: string;
  // In the tier's order.
  models: string[];
};

// One attempt of an ordered router: a model on one credential, at the
// endpoint `config` names when it is not the catalog's.
export type OrderedAttempt = {
  model: string;
  // The level to serve at when the request names none. Without one, the
  // model's default.
  reasoningEffort?: ReasoningEffort;
  config?: ResolvedRouterModelConfig;
  credential?: ProviderCredential;
};

// What became of an ordered router's last attempt: the provider's failure, or
// `unservable` when the model cannot take this request and nothing was sent.
export type OrderedOutcome = { failure: Record<string, unknown> } | { unservable: true };

export type ResolvedRouter = {
  // The caller ranks every attempt. The runtime asks for the first, then for
  // the next after each one fails, and never rotates through the unranked
  // provider pool. Null ends the request on that failure. `named` is the
  // model a `dari/model/<id>` request asked for.
  ordered?: (previous: OrderedOutcome | undefined, named: string | null) => Promise<OrderedAttempt | null>;
  router_id: string;
  organization_id: string;
  api_key_id: string | null;
  attributed_user_id: string | null;
  enabled_models: string[];
  provider_keys: Partial<Record<Provider, string>>;
  provider_auth?: Partial<Record<Provider, AwsProviderAuth>>;
  // Describes only the router's saved keys above ("user"); a managed key is
  // supplied per model (provider_credentials, managed_keys).
  provider_key_sources?: Partial<Record<Provider, ProviderKeySource>>;
  // Dari's managed key per provider, for managed fallbacks.
  managed_keys?: Partial<Record<Provider, string>>;
  // Model -> the platform-supplied credential that replaces the provider key
  // above for this request. Supplied by resolveRouter or resolveProviderCredential.
  provider_credentials?: Record<string, ProviderCredential>;
  // Model -> what serves it, in order, when the first candidate
  // (model_configs + provider_credentials) fails in a way another plan or the
  // API key may not: a usage limit with no plan of the same kind left, or a
  // plan's token refused (401/403). Absent: no in-request failover.
  model_fallbacks?: Record<string, ModelFallback[]>;
  // A Dari Link grant's request: provider or gateway -> the granted API key
  // serving it, whose monthly spend the request counts toward.
  link_key_credential_ids?: Partial<Record<Provider, string>>;
  // Set when a Dari Link token authenticated the request: only that grant's
  // subscriptions serve it.
  link_grant_id?: string | null;
  // Local check for a plan-bound child, repeated after waiting for a provider slot.
  checkLinkPlan?: (model: string, credentialId: string | undefined, kind: string | null) => void;
  // The app that grant is for.
  link_app_id?: string | null;
  // Every model the grant can serve this client now, including catalog models
  // the router does not list: a request may name any of them as
  // `dari/model/<id>`, while `dari/routing` chooses among `enabled_models`.
  link_models?: string[];
  // Model provider -> why the grant cannot serve its models now.
  link_unavailable?: Record<string, LinkUnavailable>;
  // Set for a Dari Link child token: the models it serves, each with the
  // thinking level every request for it is served at when pinned.
  // Gateways (OpenRouter, Vercel AI Gateway) the grant holds an API key for:
  // a request may name any model of theirs, though `link_models` lists none.
  // Each maps to the endpoint the platform configures for it, or null for the
  // gateway's own.
  link_key_gateways?: Record<string, { api: string; base_url: string } | null>;
  link_pins?: Array<{ model: string; thinking?: ReasoningEffort | null }> | null;
  // Tags a Dari Link child token carries onto every request it makes.
  link_tags?: Record<string, string> | null;
  // Zero data retention: every request is private (unless a Dari Link
  // grant's, kept without content), and providers are asked not to retain it.
  zdr?: boolean;
  // The request asked to stay out of Activity (`x-dari-private: true`): the
  // platform records only what billing needs, and the response says so.
  private?: boolean;
  long_context_models?: string[];
  speculative_routing?: boolean;
  // Route each session's (and each subagent's) first turn, then serve that
  // pair for the rest of the session instead of selecting or leasing.
  session_pinning?: boolean;
  // Let Codex compact context server-side with the provider's native
  // compaction; requests carrying compaction state route only to models that
  // support it.
  native_compaction?: boolean;
  primary_retries?: number;
  // Each enabled model's sources (models/sources.ts), and how long a plan must
  // otherwise stay out before a banked reset is spent on it. A model with no
  // entry never spends one.
  model_sources?: Record<string, Source[]>;
  reset_min_hours?: number;
  // Serve only the requested `dari/model/<id>` at the requested thinking
  // level: no selector, lease, or personal subscription the platform did not
  // supply through resolveProviderCredential, and an error for anything
  // else, whatever the client sends.
  strict?: boolean;
  // On strict routers only, allow requested catalog models of these providers.
  // Requires dari/model/<provider>/<id>.
  strict_providers?: string[];
  evals?: RouterEval[];
  // When true, fill missing eval scores using thinking-level ratios or an
  // explicitly mapped predecessor model.
  eval_score_imputation?: boolean;
  // Absent means ON: image-bearing requests exclude candidates whose model
  // cannot accept image input before strategy resolution.
  image_capability_filtering?: boolean;
  // Absent means ON — deliberate: resolutions captured before the key existed
  // must keep lease-context behavior, so platforms send an explicit value
  // (the self-hosted platform sends false). When off, selector
  // inputs carry no task or lease_history keys and no lease history is
  // reconstructed, matching the pre-lease-context wire shape exactly.
  lease_context_enabled?: boolean;
  // Absent means OFF: the selector sees `<image omitted>` placeholders. When
  // true, request images are numbered in the selector prompt and attached to
  // the policy call as image parts, provided the deployed policy accepts them.
  selector_image_input_enabled?: boolean;
  public_eval_catalog?: PublicEvalCatalogCard[] | null;
  prefix_hits?: RouterPrefixHit[];
  // The router's live tiers for this request's role, top first
  // (runtime/tiers.ts); `enabled_models` holds every model in them. Absent:
  // one auto tier of `enabled_models`.
  tiers?: ResolvedTier[];
  subscription_limits?: Record<string, { levels: ReasoningEffort[]; resetsAt: number }>;
  model_thinking_levels?: Record<string, ReasoningEffort[]>;
  fast_models?: string[];
  model_prices?: Record<string, RouterModelPrice>;
  model_configs?: Record<string, ResolvedRouterModelConfig>;
  // The organization's credits are exhausted: only models a personal
  // subscription serves keep serving; every other billable request is refused.
  credit_exhausted?: boolean;
  // False when the organization is not on the Autorouting plan. A missing
  // value is treated as enabled.
  autorouting_enabled?: boolean;
  // False when model lists leave out `dari/routing` while requests for it are
  // still served: a self-hosted gateway without Dari Auto Routing serves the
  // first available model for it. A missing value lists it.
  routing_listed?: boolean;
};
