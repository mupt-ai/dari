// Script the public stub's upstream so clients can see which vault entry
// actually reached the provider. Token counts are fixtures, not estimates.
export function reply(team: string, model: string) {
  const parts = ["Hello", ` from ${team}`, ` on ${model}.`];
  const meta = { id: `chatcmpl-${crypto.randomUUID()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  const usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
  return new Response(new ReadableStream({
    async start(controller) {
      const send = (data: string) => controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
      for (const content of parts) {
        if (controller.desiredSize === null) return;
        send(JSON.stringify({ ...meta, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] }));
        await Bun.sleep(120);
      }
      send(JSON.stringify({ ...meta, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }));
      send("[DONE]");
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
