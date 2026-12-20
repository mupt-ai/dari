import type { Harness } from "./index.js";

export const grokBuild = {
  id: "grok_build",
  headers: [],
  injectedText: (text) => INJECTED.some((opening) => text.startsWith(opening)),
} as const satisfies Harness;

// Grok Build wraps what the user typed in `<user_query>`. Everything else it
// writes as user messages of its own: the environment and project rules in
// one opening with `<user_info>`, and workflow listings, hook context, loop
// warnings and title requests each opening with `<system-reminder>`.
const INJECTED = ["<user_info>", "<system-reminder>"];

