import { startRuntime } from "./runtime.fixtures.js";
import { runRuntime } from "./main.js";

await runRuntime(startRuntime(process.env as Record<string, string>));
