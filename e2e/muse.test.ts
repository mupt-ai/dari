import { agentSuite } from "./suite.ts";
import { CHATGPT_PLAN_TOKEN, ON_PLAN_GPT } from "./stack.ts";

// Muse runs a goal reminder alongside its normal turn.
agentSuite({
  agent: "muse",
  workflow: true,
  compactionAtContextLimit: "unscoped",
  harness: "muse_code",
  args: (prompt) => ["exec", prompt],
  cliSetup: false,
  auxiliaryType: "reminder:goal-reminder",
  onPlan: { model: ON_PLAN_GPT, token: CHATGPT_PLAN_TOKEN },
});
