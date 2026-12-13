import { chat, usage } from "./client.js";

const [team = "coral", model = "shared", mode = "stream"] = Bun.argv.slice(2);
const base = Bun.env.PLAYGROUND_URL ?? "http://127.0.0.1:3400";
try {
  if (model !== "usage") {
    if (!["stream", "json"].includes(mode)) throw new Error("Expected stream or json.");
    await chat(base, team, model, mode === "stream", text => process.stdout.write(text));
    console.log();
  }
  console.log(await usage(base, team));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
