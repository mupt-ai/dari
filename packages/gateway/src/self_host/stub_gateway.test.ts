import { expect, test } from "bun:test";

import { startStubGateway } from "./stub_gateway.fixtures.js";

test("the stub rejects noncanonical model ids and serves canonical models with the gateway key", async () => {
  await expect(startStubGateway({ models: ["gpt-6.1-sol"] })).rejects.toThrow(/canonical "provider\/model" ids.*gpt-6\.1-sol/);
  const model = "openai/gpt-6.3-astra";
  const gateway = await startStubGateway({ models: [model], port: 0 });
  try {
    expect(Number(new URL(gateway.baseUrl).port)).toBeGreaterThan(0);
    const response = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${gateway.gatewayKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: `dari/model/${model}`, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: "hi" } }] });
    expect(gateway.calls).toMatchObject([{ kind: "api_key", provider: "openai" }]);
  } finally {
    await gateway.stop();
  }
  expect(await Bun.file(gateway.dbPath).exists()).toBe(false);
});

test("the gateway exits with the process that started it, even one killed outright", async () => {
  const entry = new URL("./stub_gateway.fixtures.ts", import.meta.url).href;
  const stub = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { startStubGateway } from ${JSON.stringify(entry)};
    const gateway = await startStubGateway({ plans: ["anthropic_claude_code", "vercel_token_pass"] });
    console.log(gateway.baseUrl);
  `], { stdout: "pipe", stderr: "pipe" });
  const reader = stub.stdout.getReader();
  let line = "";
  try {
    while (!line.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The stub exited before reporting its URL.");
      line += new TextDecoder().decode(value);
    }
    expect((await fetch(`${line.trim()}/v1/models`)).status).toBe(401);
  } finally {
    stub.kill("SIGKILL");
    await stub.exited;
  }
  let up = true;
  for (let attempt = 0; attempt < 100 && up; attempt += 1) {
    up = await fetch(`${line.trim()}/v1/models`).then(() => true, () => false);
    if (up) await Bun.sleep(50);
  }
  expect(up).toBe(false);
  const stderr = await new Response(stub.stderr).text();
  expect(stderr).not.toContain("without credentials");
  expect(stderr).not.toContain("could not check");
});
