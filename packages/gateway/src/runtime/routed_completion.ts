import { randomUUID } from "node:crypto";

import { HttpError } from "../http/errors.js";
import { isBackgroundRequest, type InteractionRequest } from "../interaction/types.js";
import { parseRequestCredentials } from "../link/kept_credentials.js";
import { gatewayPlatform } from "../platform/platform.js";
import { PRIVATE_HEADER } from "../platform/routing_contract.js";
import { explicitModelId } from "../protocol/input/router_model.js";
import { captureRequestError } from "../observability/errors.js";
import type { SelectorBackend } from "../strategies/routing.js";
import type { ClientHarness, ResolvedRouter } from "../types.js";
import { assertAutoroutingAllowed, assertCreditAvailableBeforeRouting, routerSelectsModels } from "../telemetry/usage.js";
import type { HarnessConversationIdentity } from "./harness_identity/index.js";
import { CustomerDisconnectedError } from "./customer_disconnect.js";
import { clientHeaders } from "../ingress/client_harness.js";
import { withModelMenuHint } from "./model_menu_hint.js";
import { prepareRoutedCompletion } from "./prepare_routed_completion.js";
import type { RoutedProtocol } from "./routed_protocol.js";
import { runPreparedRoutedCompletion } from "./routed_runtime.js";
import { servesInOrder } from "./tiers.js";

export async function handleRoutedCompletion(args: {
  request: Request;
  routerId: string;
  apiKey: string;
  payload: InteractionRequest;
  responseBody: RoutedProtocol["responseBody"];
  streamBody: RoutedProtocol["streamBody"];
  errorResponse: (error: unknown) => Response;
  selectorBackend: SelectorBackend;
  harnessHeaders?: Headers;
  clientHarness?: ClientHarness;
  harnessConversationIdentity?: HarnessConversationIdentity;
  // Headers the client reads from a successful response, from its router.
  responseHeaders?: (router: ResolvedRouter) => Record<string, string>;
}): Promise<Response> {
  const requestId = randomUUID();
  const clientRequestId = normalizedClientRequestId(args.request.headers.get("x-request-id"));
  const receivedAt = new Date();
  const startedMs = Date.now();
  // A connected gateway may translate two calls from the same agent onto
  // different APIs. Activity keys use the agent-facing protocol; parsing,
  // provider execution, retained payloads and errors still use the wire API.
  const headers = clientHeaders(args.harnessHeaders ?? args.request.headers);
  let interaction = args.payload;
  if (args.clientHarness && args.harnessConversationIdentity) {
    const origin = args.request.headers.get("x-dari-agent-source-protocol");
    const protocol = origin === "openai_chat" || origin === "openai_responses" || origin === "anthropic_messages" || origin === "gemini_generate_content"
      ? origin : interaction.sourceProtocol;
    headers["x-dari-agent-source-protocol"] = protocol;
    if (protocol !== interaction.sourceProtocol) interaction = { ...interaction, activitySourceProtocol: protocol };
  }
  const prepared = await Promise.resolve().then(async () => {
    const approval = gatewayPlatform().link?.approval;
    const linkCredentials = parseRequestCredentials(
      args.request.headers,
      args.apiKey,
      approval?.sessionSecret ? () => approval.sessionSecret() : undefined,
    );
    const prepare = () => prepareRoutedCompletion({
      routerId: args.routerId,
      apiKey: args.apiKey,
      interaction,
      protocol: { responseBody: args.responseBody, streamBody: args.streamBody },
      receivedAt,
      startedMs,
      requestId,
      clientRequestId,
      tagsHeader: args.request.headers.get("x-dari-tags"),
      privateRequest: args.request.headers.get(PRIVATE_HEADER) === "true",
      clientHarness: args.clientHarness,
      clientHeaders: headers,
      harnessConversationIdentity: args.harnessConversationIdentity,
      ...(linkCredentials === undefined ? {} : { linkCredentials }),
    });
    try {
      return await prepare();
    } catch (error) {
      // Both offline refusals precede provider dispatch, billing and leases.
      // The parsed interaction and carried credentials can be prepared again.
      if (!(error instanceof HttpError) || error.code !== "link_device_offline") throw error;
      const back = await gatewayPlatform().waitForLinkDevice?.(args.apiKey, args.request.signal).catch(() => false);
      if (!back || args.request.signal.aborted) throw error;
      return await prepare();
    }
  }).catch((error: unknown) => ({ error }));
  if ("error" in prepared) {
    const response = args.errorResponse(withModelMenuHint(prepared.error, args.clientHarness));
    captureRequestError(prepared.error, {
      request: args.request,
      routerId: args.routerId,
      requestId,
      sourceProtocol: args.payload.sourceProtocol,
      status: response.status,
    });
    return responseWithRequestId(response, requestId);
  }

  try {
    // Only auto-selection needs the plan: an explicitly requested model and
    // background work are served without the selector.
    const selects =
      !servesInOrder(prepared.routing.tier, prepared.credentials) && prepared.credentials.strict !== true &&
      explicitModelId(prepared.interaction.model) === null &&
      !isBackgroundRequest(prepared.interaction) &&
      routerSelectsModels(prepared.credentials);
    assertAutoroutingAllowed(prepared.credentials, selects);
    assertCreditAvailableBeforeRouting(prepared.billable, prepared.credentials);
    const response = await runPreparedRoutedCompletion({
      prepared,
      selectorBackend: args.selectorBackend,
      clientSignal: args.request.signal,
    });
    for (const [name, value] of Object.entries(args.responseHeaders?.(prepared.credentials) ?? {})) {
      response.headers.set(name, value);
    }
    // Its X-Request-Id is the request the client is told it made.
    return response;
  } catch (error) {
    const terminal = prepared.reporter.freezeFailure(error);
    terminal.report();
    let response = args.errorResponse(withModelMenuHint(error, args.clientHarness));
    // Provider retries may already have consumed tokens before the HTTP error.
    // Return the same model-only cost as successful OpenAI-compatible responses.
    if (args.payload.sourceProtocol === "openai_chat") {
      const body = await response.json();
      response = Response.json({ ...body, usage: { cost: prepared.reporter.modelCost() } },
        { status: response.status, headers: response.headers });
    }
    captureRequestError(error, {
      request: args.request,
      routerId: prepared.routerId,
      requestId,
      sourceProtocol: args.payload.sourceProtocol,
      status: response.status,
    });
    return responseWithRequestId(response, requestId);
  }
}

function normalizedClientRequestId(value: string | null): string | null {
  const normalized = value?.trim();
  return normalized ? normalized.slice(0, 200) : null;
}

function responseWithRequestId(response: Response, requestId: string): Response {
  response.headers.set("X-Request-Id", requestId);
  return response;
}
