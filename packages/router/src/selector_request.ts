import { RouterCoreError } from "./errors.js";
import { CUSTOM_RULES_PROMPT, SELECTOR_SYSTEM_PROMPT } from "./prompts.js";
import {
  buildSelectorInput,
  type CustomSelectorInput,
  type SelectorInput,
  type SelectorLeaseHistoryEntry,
} from "./selector_input.js";
import { olderMessageChars, trimMessagesFromFront } from "./selector_truncation.js";
import { REASONING_EFFORTS } from "./types.js";
import type {
  CandidateCostEstimate,
  ChatCompletionRequest,
  ChatMessage,
  CustomRouterRule,
  PreviousDecision,
  ReasoningEffort,
  RouterEval,
  RoutingCandidate,
} from "./types.js";

export type BuiltSelectorRequest = {
  selectorInput: SelectorInput | CustomSelectorInput;
  selectorRequest: ChatCompletionRequest;
};

export type SelectorRequestArgs = {
  candidates: RoutingCandidate[];
  evals?: RouterEval[];
  previousDecision?: PreviousDecision;
  costEstimates?: CandidateCostEstimate[];
  customRules?: CustomRouterRule[];
  defaultTarget?: {
    model: string;
    thinkingLevel: ReasoningEffort | null;
  } | null;
  selectorModel: string;
  messages: ChatMessage[];
  leaseHistory?: SelectorLeaseHistoryEntry[];
  modelFallbackEnabled?: boolean;
  fallbackRequiresDifferentProvider?: boolean;
  imputeEvalScores?: boolean;
  imputationReferenceEvals?: RouterEval[];
};

// The share of the window the candidates and eval evidence may take. The rest
// is left for the conversation, so a large roster cannot crowd the request out.
const EVIDENCE_WINDOW_SHARE = 0.75;

// Builds the selector request, trimming old conversation history first and the
// latest turn only when necessary. The window size is an explicit input (in
// characters) so the core stays free of model-registry lookups.
export function buildSizedSelectorRequest(
  sized: SelectorRequestArgs & { contextWindowChars: number },
): BuiltSelectorRequest {
  const args = fitEvals(sized);
  let messages = args.messages;
  let built = buildSelectorRequest({ ...args, messages });

  while (true) {
    const inputChars = selectorRequestInputChars(built.selectorRequest);
    if (inputChars <= args.contextWindowChars) return built;
    const dropChars = inputChars - args.contextWindowChars;

    const removableHistoryChars = olderMessageChars(messages);
    if (removableHistoryChars > 0) {
      const trimmedMessages = trimMessagesFromFront(
        messages,
        Math.min(dropChars, removableHistoryChars),
      );
      const messagesBuilt = buildSelectorRequest({ ...args, messages: trimmedMessages });
      if (selectorRequestInputChars(messagesBuilt.selectorRequest) < inputChars) {
        messages = trimmedMessages;
        built = messagesBuilt;
        continue;
      }
    }

    const trimmedMessages = trimMessagesFromFront(messages, dropChars);
    const messagesBuilt = buildSelectorRequest({ ...args, messages: trimmedMessages });
    if (selectorRequestInputChars(messagesBuilt.selectorRequest) < inputChars) {
      messages = trimmedMessages;
      built = messagesBuilt;
      continue;
    }

    throw new RouterCoreError(
      "configuration",
      `Selector prompt cannot fit configured context window for ${args.selectorModel}.`,
      "configuration_error"
    );
  }
}

// Eval cards are evidence, not requirements, and every card carries one score
// per candidate: a large roster times a few dozen cards outgrows any window.
// Keep the leading cards that fit beside the candidates and cost estimates.
// A dropped card still calibrates imputation for the kept ones, so every size
// below is measured with the references the final request will carry.
function fitEvals<T extends SelectorRequestArgs & { contextWindowChars: number }>(args: T): T {
  const budget = Math.floor(args.contextWindowChars * EVIDENCE_WINDOW_SHARE);
  const evals = args.evals ?? [];
  const references = args.imputationReferenceEvals ?? [];
  const referenceIds = new Set(references.map((card) => card.id));
  const without = (kept: RouterEval[]): T => {
    const keptIds = new Set(kept.map((card) => card.id));
    return {
      ...args,
      evals: kept,
      imputationReferenceEvals: [
        ...references,
        ...evals.filter((card) => !keptIds.has(card.id) && !referenceIds.has(card.id)),
      ],
    };
  };
  const sizeWith = (kept: RouterEval[]) =>
    selectorRequestInputChars(buildSelectorRequest({ ...without(kept), messages: [] }).selectorRequest);
  if (evals.length === 0 || sizeWith(evals) <= budget) return args;

  // Only cards that score a candidate reach the selector; the rest cost nothing.
  const sent = new Set(
    buildSelectorRequest({ ...args, messages: [] }).selectorInput.imported_evals.map((card) => card["id"]),
  );
  const scoring = evals.filter((card) => sent.has(card.id));
  let low = 0;
  let high = scoring.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sizeWith(scoring.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  // Imputation can make the sizes uneven; never settle on a prefix that does not fit.
  while (low > 0 && sizeWith(scoring.slice(0, low)) > budget) low -= 1;
  return without(scoring.slice(0, low));
}

function selectorRequestInputChars(request: ChatCompletionRequest): number {
  return JSON.stringify(request.messages ?? []).length;
}

export function buildSelectorRequest(args: SelectorRequestArgs): BuiltSelectorRequest {
  const isCustom = args.customRules !== undefined;
  const selectorInput = buildSelectorInput({
    candidates: args.candidates,
    evals: args.evals ?? [],
    previousDecision: args.previousDecision ?? null,
    costEstimates: args.costEstimates ?? null,
    messages: args.messages,
    leaseHistory: args.leaseHistory,
    customRules: args.customRules,
    defaultTarget: args.defaultTarget,
    modelFallbackEnabled: args.modelFallbackEnabled,
    fallbackRequiresDifferentProvider:
      args.fallbackRequiresDifferentProvider,
    imputeEvalScores: args.imputeEvalScores,
    imputationReferenceEvals: args.imputationReferenceEvals,
  });
  return {
    selectorInput,
    selectorRequest: {
      model: args.selectorModel,
      messages: [
        {
          role: "system",
          content: isCustom
            ? `${SELECTOR_SYSTEM_PROMPT}\n\n${CUSTOM_RULES_PROMPT}`
            : SELECTOR_SYSTEM_PROMPT,
        },
        {
          role: "user",
          content: JSON.stringify(selectorInput),
        },
      ],
      // The selector is an internal fixed-purpose JSON pick; it must not inherit
      // the client-facing implicit-medium reasoning default. Selector models
      // must support a true off mode.
      reasoning_effort: "off",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "routing_decision",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              selected_model: { type: "string" },
              reasoning_effort: {
                type: "string",
                enum: [...REASONING_EFFORTS],
              },
              reason: { type: "string" },
            },
            required: [
              "selected_model",
              "reasoning_effort",
              "reason",
            ],
          },
        },
      },
    },
  };
}
