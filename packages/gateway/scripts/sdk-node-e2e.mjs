import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { handle } from '@mupt-ai/dari-gateway/sdk';

function event(delta, finish_reason = null) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
}

test('Node SDK streams from a trusted local provider without sharing secrets', { timeout: 10000 }, async (t) => {
  const requests = [];
  let upstream;
  const provider = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: await text(req) });
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-provider-secret': 'upstream-private' });
    res.write(event({ role: 'assistant', content: 'hello' }));
  });
  t.after(() => {
    provider.close();
    provider.closeAllConnections();
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const request = new Request('https://sdk.invalid/v1/chat/completions', {
    method: 'POST',
    signal: t.signal,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer client-private',
      'x-api-key': 'client-private-key',
      cookie: 'session=client-private-cookie',
    },
    body: JSON.stringify({ model: 'local/test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const response = await handle(request, { routes: [{ credentials: { provider: 'local', baseUrl } }] });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(JSON.parse(requests[0].body).stream, true);
  assert.doesNotMatch(JSON.stringify(requests), /client-private/);

  // Withhold the final event until the caller sees content, so buffering cannot pass.
  let output = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    output += chunk;
    if (!upstream.writableEnded && output.includes('hello')) {
      upstream.end(event({ content: ' world' }, 'stop') + 'data: [DONE]\n\n');
    }
  }
  assert.match(output, /hello[\s\S]*world[\s\S]*data: \[DONE\]/);
  assert.doesNotMatch(JSON.stringify([...response.headers]) + output, /client-private|upstream-private/);
});
