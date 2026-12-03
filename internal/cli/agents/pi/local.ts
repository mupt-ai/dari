// Launch-scoped provider: the CLI reads these values from the loopback engine.
export default function (pi: any) {
  const { id, contextWindow, baseUrl } = JSON.parse(process.env.DARI_PI_ENGINE!);
  pi.registerProvider("dari-metal", {
    name: "Dari Metal", api: "openai-completions", baseUrl, apiKey: "local",
    models: [{ id, name: id, contextWindow, maxTokens: Math.max(1, Math.min(8192, Math.floor(contextWindow / 4))),
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });

  // Pi opens while the engine loads its weights; show that until it is ready.
  // Prompts sent meanwhile wait in the engine, so they are never refused.
  let watching = false;
  pi.on("session_start", (_event: any, ctx: any) => {
    if (!ctx.hasUI || watching) return;
    watching = true;
    const started = Date.now();
    const show = (text: string) => ctx.ui.setStatus("dari-metal", text && ctx.ui.theme.fg("dim", text));
    const poll = async () => {
      let entry: any;
      try {
        const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1000) });
        entry = (await response.json()).data?.[0];
      } catch (error: any) {
        // A busy engine answers late; one that refuses the connection is gone.
        if (error?.name !== "TimeoutError") return show(`${id} engine stopped`);
      }
      if (entry?.status === "ready" || (entry && entry.status === undefined)) return show("");
      if (entry?.status === "failed") return show(entry.error ?? `${id} failed to load`);
      show(`Loading ${id}… ${Math.round((Date.now() - started) / 1000)}s`);
      setTimeout(poll, 1000);
    };
    void poll();
  });
}
