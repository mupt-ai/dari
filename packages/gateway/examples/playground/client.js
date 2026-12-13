// Shared by the browser and Bun. Chat Completions sends one data line per event.
export async function chat(base, team, model, stream, write) {
  const headers = { authorization: `Bearer ${team}`, "content-type": "application/json" };
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers,
    body: JSON.stringify({
      model: `dari/model/custom/${model}`, stream,
      messages: [{ role: "user", content: "Which team and model served this request?" }],
    }),
  });
  if (!response.ok) {
    const { error } = await response.json();
    throw new Error(`${response.status} · ${error.message}`);
  }
  if (!stream) {
    const result = await response.json();
    write(result.choices[0].message.content);
    return;
  }
  let pending = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      const event = JSON.parse(data);
      if (event.error) throw new Error(event.error.message);
      const text = event.choices[0]?.delta?.content;
      if (text) write(text);
    }
  }
  throw new Error("Stream ended before [DONE].");
}

export async function usage(base, team) {
  const response = await fetch(`${base}/usage`, { headers: { authorization: `Bearer ${team}` } });
  if (!response.ok) throw new Error(`Usage unavailable (${response.status}).`);
  const { completed, input, output } = await response.json();
  return `${team} · ${completed} completed · ${input} input tokens · ${output} output tokens`;
}
