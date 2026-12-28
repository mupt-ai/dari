import { expect, test } from "bun:test";

import { RELAY_REPLACED_HEADER } from "../platform/routing_contract.js";
import { askLinkRelay } from "./relay_call.js";

const replaced = () => new Response("{}", { status: 503, headers: { [RELAY_REPLACED_HEADER]: "1" } });

function asks(...answers: Array<() => Response>) {
  const given: Response[] = [];
  const ask = async () => {
    const response = answers[Math.min(given.length, answers.length - 1)]!();
    given.push(response);
    return response;
  };
  return { ask, given };
}

test("a call a replaced relay refused is asked once more, after the wait", async () => {
  const { ask, given } = asks(replaced, () => new Response("served"));
  const started = Date.now();
  const response = await askLinkRelay(ask, 40);

  expect(await response.text()).toBe("served");
  expect(given.length).toBe(2);
  expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  // The refusal is not left open behind the second ask.
  expect(given[0]!.bodyUsed || given[0]!.body === null || given[0]!.body.locked).toBe(true);
});

test("refused that way again, the second answer stands", async () => {
  const { ask, given } = asks(replaced);
  const response = await askLinkRelay(ask, 0);

  expect(response.status).toBe(503);
  expect(response).toBe(given[1]!);
  expect(given.length).toBe(2);
});

test("any other answer is the answer: an offline computer, another 503, a success", async () => {
  for (const answer of [
    () => Response.json({ error: { code: "link_device_offline" } }, { status: 503 }),
    () => new Response("busy", { status: 503 }),
    () => new Response("ok", { headers: { [RELAY_REPLACED_HEADER]: "1" } }),
    () => new Response("no", { status: 502, headers: { [RELAY_REPLACED_HEADER]: "1" } }),
  ]) {
    const { ask, given } = asks(answer);
    expect(await askLinkRelay(ask, 0)).toBe(given[0]!);
    expect(given.length).toBe(1);
  }
});
