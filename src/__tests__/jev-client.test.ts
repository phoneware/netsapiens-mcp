import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJevClient, JevClientError, type JevClient, type JevState } from '../jev-client.js';

const KEY = 'synthetic-test-key-do-not-expose';
const STATE_SECRET = 'synthetic-test-state-do-not-expose';
const PROVIDER_SECRET = 'synthetic-provider-body-do-not-expose';
const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const QUERY = {
  model: 'jev-latest',
  modelIsAlias: true,
  state: { message: STATE_SECRET },
  questions: { hasEmail: 'Does the text contain an email address?', hasPhone: 'Does it contain a phone number?' },
};
const VALID = {
  model: 'jev-resolved-model',
  answers: { hasEmail: { type: 'noul', noul: 0 }, hasPhone: { type: 'noul', noul: 1 } },
  usage: { input_tokens: 123, output_tokens: 12 },
};

interface CapturedRequest {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

let server: Server;
let localOrigin: string;
let handler: (response: ServerResponse) => void;
let requests: CapturedRequest[];
let client: JevClient;
let requestedUrl: string;
let redirectMode: RequestInit['redirect'];

beforeEach(async () => {
  requests = [];
  requestedUrl = '';
  redirectMode = undefined;
  handler = (response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(VALID));
  };
  server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, headers: request.headers, body });
      handler(response);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Local fake server did not listen');
  localOrigin = `http://127.0.0.1:${address.port}`;
  client = createJevClient({
    apiKey: KEY,
    timeoutMs: 1_000,
    fetch: (url, init) => {
      requestedUrl = url;
      redirectMode = init.redirect;
      // This injected transport can reach only the local fake, regardless of the requested URL.
      return fetch(new URL(new URL(url).pathname, localOrigin), init);
    },
  });
});

afterEach(async () => {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

async function failure(operation: Promise<unknown>): Promise<JevClientError> {
  try {
    await operation;
    throw new Error('Expected the operation to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(JevClientError);
    const exposed = `${String(error)}\n${(error as Error).stack}\n${JSON.stringify(error)}\n${inspect(error)}`;
    expect(exposed.includes(KEY)).toBe(false);
    expect(exposed.includes(STATE_SECRET)).toBe(false);
    expect(exposed.includes(PROVIDER_SECRET)).toBe(false);
    return error as JevClientError;
  }
}

describe('Jev client', () => {
  it('sends named noul questions with bearer authentication and returns the resolved model and scores', async () => {
    expect(await client.evaluate(QUERY)).toEqual(VALID);
    expect(requestedUrl).toBe(ENDPOINT);
    expect(redirectMode).toBe('manual');
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].path).toBe('/v1/systemone');
    expect(requests[0].headers.authorization === `Bearer ${KEY}`).toBe(true);
    expect(requests[0].headers['content-type']).toBe('application/json');
    const body = JSON.parse(requests[0].body);
    expect(body.model).toBe(QUERY.model);
    expect(JSON.stringify(body.state) === JSON.stringify(QUERY.state)).toBe(true);
    expect(body.questions).toEqual({
      hasEmail: { type: 'noul', instructions: QUERY.questions.hasEmail },
      hasPhone: { type: 'noul', instructions: QUERY.questions.hasPhone },
    });
    expect(Object.hasOwn(body, 'modelIsAlias')).toBe(false);
  });

  it('requires an exact response model unless an alias is explicitly requested', async () => {
    expect(await client.evaluate({ ...QUERY, model: VALID.model, modelIsAlias: false })).toEqual(VALID);
    const { modelIsAlias: _alias, ...pinned } = QUERY;
    expect((await failure(client.evaluate(pinned))).code).toBe('invalid_response');
    expect((await failure(client.evaluate({ ...QUERY, modelIsAlias: false }))).code).toBe('invalid_response');
  });

  it.each<JevState>(['text', { message: 'text' }, ['text', { message: 'text' }]])(
    'supports a string, object, or array state',
    async (state) => {
      await client.evaluate({ ...QUERY, state });
      expect(JSON.parse(requests[0].body).state).toEqual(state);
    },
  );

  it('preserves question names that are also JavaScript object property names', async () => {
    const questions = { ['__proto__']: 'Question one?', constructor: 'Question two?' };
    handler = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ...VALID,
        answers: { ['__proto__']: { type: 'noul', noul: 0.4 }, constructor: { type: 'noul', noul: 0.6 } },
      }));
    };
    const result = await client.evaluate({ ...QUERY, questions });
    expect(result.answers['__proto__'].noul).toBe(0.4);
    expect(result.answers.constructor.noul).toBe(0.6);
    expect(Object.hasOwn(JSON.parse(requests[0].body).questions, '__proto__')).toBe(true);
  });

  it.each([
    ['empty response', null],
    ['missing model', { ...VALID, model: undefined }],
    ['missing answers', { ...VALID, answers: undefined }],
    ['missing answer', { ...VALID, answers: { hasEmail: VALID.answers.hasEmail } }],
    ['unexpected answer', { ...VALID, answers: { ...VALID.answers, extra: VALID.answers.hasEmail } }],
    ['wrong answer type', { ...VALID, answers: { ...VALID.answers, hasEmail: { type: 'choice', noul: 0.5 } } }],
    ['non-numeric answer', { ...VALID, answers: { ...VALID.answers, hasEmail: { type: 'noul', noul: '0.5' } } }],
    ['negative answer', { ...VALID, answers: { ...VALID.answers, hasEmail: { type: 'noul', noul: -0.1 } } }],
    ['answer over one', { ...VALID, answers: { ...VALID.answers, hasEmail: { type: 'noul', noul: 1.1 } } }],
    ['missing usage', { ...VALID, usage: undefined }],
    ['negative usage', { ...VALID, usage: { input_tokens: -1, output_tokens: 1 } }],
    ['fractional usage', { ...VALID, usage: { input_tokens: 1.5, output_tokens: 1 } }],
  ])('rejects %s without exposing provider data', async (_label, result) => {
    handler = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result === null ? null : { ...result, debug: PROVIDER_SECRET }));
    };
    expect((await failure(client.evaluate(QUERY))).code).toBe('invalid_response');
  });

  it('redacts invalid JSON containing the key and submitted content', async () => {
    handler = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(`not-json ${KEY} ${STATE_SECRET} ${PROVIDER_SECRET}`);
    };
    expect((await failure(client.evaluate(QUERY))).code).toBe('invalid_response');
  });

  it('accepts a valid response at the byte limit', async () => {
    handler = (response) => {
      const json = JSON.stringify(VALID);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(' '.repeat(1_048_576 - Buffer.byteLength(json)) + json);
    };
    expect(await client.evaluate(QUERY)).toEqual(VALID);
  });

  it('rejects an oversized streamed response without waiting for its end', async () => {
    handler = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(' '.repeat(1_048_575));
      response.write('é');
    };
    expect((await failure(client.evaluate(QUERY))).code).toBe('invalid_response');
  });

  it('reports the HTTP status without returning the response body', async () => {
    handler = (response) => {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: `${KEY} ${STATE_SECRET} ${PROVIDER_SECRET}` }));
    };
    const error = await failure(client.evaluate(QUERY));
    expect(error.code).toBe('http');
    expect(error.httpStatus).toBe(429);
  });

  it('does not follow a redirect with the bearer credential', async () => {
    handler = (response) => {
      response.writeHead(302, { location: `${localOrigin}/redirect-target` });
      response.end();
    };
    const error = await failure(client.evaluate(QUERY));
    expect(error.code).toBe('http');
    expect(error.httpStatus).toBe(302);
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe('/v1/systemone');
  });

  it('times out while waiting for response headers', async () => {
    handler = () => {};
    const slow = createJevClient({
      apiKey: KEY,
      timeoutMs: 250,
      fetch: (url, init) => fetch(new URL(new URL(url).pathname, localOrigin), init),
    });
    expect((await failure(slow.evaluate(QUERY))).code).toBe('timeout');
    expect(requests).toHaveLength(1);
  });

  it('times out while reading a partial response body', async () => {
    handler = (response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"model":"unfinished');
    };
    const slow = createJevClient({
      apiKey: KEY,
      timeoutMs: 250,
      fetch: (url, init) => fetch(new URL(new URL(url).pathname, localOrigin), init),
    });
    expect((await failure(slow.evaluate(QUERY))).code).toBe('timeout');
    expect(requests).toHaveLength(1);
  });

  it('bounds an injected transport that ignores its abort signal', async () => {
    const stalled = Promise.withResolvers<Response>();
    const slow = createJevClient({ apiKey: KEY, timeoutMs: 25, fetch: () => stalled.promise });
    expect((await failure(slow.evaluate(QUERY))).code).toBe('timeout');
  });

  it('redacts transport exceptions', async () => {
    const broken = createJevClient({
      apiKey: KEY,
      fetch: async () => { throw new Error(`${KEY} ${STATE_SECRET} ${PROVIDER_SECRET}`); },
    });
    expect((await failure(broken.evaluate(QUERY))).code).toBe('network');
  });

  it('rejects invalid requests without making an HTTP request', async () => {
    expect((await failure(client.evaluate({ ...QUERY, modelIsAlias: 'yes' as unknown as boolean }))).code).toBe('invalid_request');
    expect((await failure(client.evaluate({ ...QUERY, questions: {} }))).code).toBe('invalid_request');
    const circular: Record<string, unknown> = { sensitive: STATE_SECRET };
    circular.self = circular;
    expect((await failure(client.evaluate({ ...QUERY, state: circular }))).code).toBe('invalid_request');
    expect(requests).toHaveLength(0);
  });
});
