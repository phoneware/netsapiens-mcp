import { z } from 'zod';

const SYSTEM_ONE_URL = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const INVALID_BODY = Symbol('invalid body');

// Promise.withResolvers is available in the supported Node version, although the project targets ES2022 types.
const promiseWithResolvers = Promise as PromiseConstructor & {
  withResolvers<T>(): { promise: Promise<T>; reject: (reason?: unknown) => void };
};

export type JevState = string | Readonly<Record<string, unknown>> | readonly unknown[];
export type JevQuestions = Readonly<Record<string, string>>;

export interface JevRequest<Questions extends JevQuestions = JevQuestions> {
  readonly model: string;
  /** Set only for a model alias whose resolved name may differ from the requested name. */
  readonly modelIsAlias?: boolean;
  readonly state: JevState;
  /** Question names mapped to the instructions for each noul question. */
  readonly questions: Questions;
}

export interface JevNoulAnswer {
  readonly type: 'noul';
  readonly noul: number;
}

export interface JevResponse<Questions extends JevQuestions = JevQuestions> {
  readonly model: string;
  readonly answers: { readonly [Name in keyof Questions]: JevNoulAnswer };
  readonly usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
  };
}

export type JevErrorCode = 'invalid_request' | 'http' | 'timeout' | 'network' | 'invalid_response';

/** Error messages never include the credential, request, or response body. */
export class JevClientError extends Error {
  readonly code: JevErrorCode;
  readonly httpStatus?: number;

  constructor(code: JevErrorCode, httpStatus?: number) {
    super(`Jev request failed: ${code}`);
    this.name = 'JevClientError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface JevClientOptions {
  readonly apiKey: string;
  readonly timeoutMs?: number;
  /** Inject a transport for tests. Production uses the global fetch. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface JevClient {
  evaluate<Questions extends JevQuestions>(request: JevRequest<Questions>): Promise<JevResponse<Questions>>;
}


function requestBody(request: JevRequest): { body: string; names: string[]; model: string; modelIsAlias: boolean } {
  try {
    const { model, modelIsAlias = false, state, questions: requestedQuestions } = request;
    if (typeof model !== 'string' || model.trim().length === 0 || typeof modelIsAlias !== 'boolean' ||
        (typeof state !== 'string' && (typeof state !== 'object' || state === null)) ||
        typeof requestedQuestions !== 'object' || requestedQuestions === null || Array.isArray(requestedQuestions)) {
      throw new Error();
    }
    const entries = Object.entries(requestedQuestions);
    if (entries.length === 0 || entries.some(([, instructions]) => typeof instructions !== 'string')) {
      throw new Error();
    }
    const questions = Object.fromEntries(entries.map(([name, instructions]) => [name, { type: 'noul', instructions }]));
    return { body: JSON.stringify({ model, state, questions }), names: entries.map(([name]) => name), model, modelIsAlias };
  } catch {
    throw new JevClientError('invalid_request');
  }
}

const responseSchema = z.object({
  model: z.string().min(1),
  // Keep the original map so JSON keys such as "__proto__" remain ordinary question names.
  answers: z.custom<Record<string, unknown>>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
  ),
  usage: z.object({
    input_tokens: z.number().int().nonnegative().safe(),
    output_tokens: z.number().int().nonnegative().safe(),
  }),
});
const noulAnswerSchema = z.object({ type: z.literal('noul'), noul: z.number().finite().min(0).max(1) });

function parseResponse<Questions extends JevQuestions>(
  value: unknown, names: string[], expectedModel: string | undefined,
): JevResponse<Questions> {
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success || (expectedModel !== undefined && parsed.data.model !== expectedModel) ||
      Object.keys(parsed.data.answers).length !== names.length) {
    throw new JevClientError('invalid_response');
  }
  const { model, answers, usage } = parsed.data;
  const entries = names.map((name): [string, JevNoulAnswer] => {
    if (!Object.hasOwn(answers, name)) throw new JevClientError('invalid_response');
    const answer = noulAnswerSchema.safeParse(answers[name]);
    if (!answer.success) throw new JevClientError('invalid_response');
    return [name, answer.data];
  });

  return { model, answers: Object.fromEntries(entries) as JevResponse<Questions>['answers'], usage };
}

async function readBoundedBody(response: Response, timeout: Promise<never>): Promise<string> {
  if (response.body === null) throw INVALID_BODY;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result.done) {
        complete = true;
        break;
      }
      bytes += result.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw INVALID_BODY;
      chunks.push(result.value);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createJevClient(options: JevClientOptions): JevClient {
  const { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetch: fetchFn = globalThis.fetch } = options;
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new JevClientError('invalid_request');
  }

  return {
    async evaluate<Questions extends JevQuestions>(request: JevRequest<Questions>): Promise<JevResponse<Questions>> {
      const { body, names, model, modelIsAlias } = requestBody(request);
      const signal = AbortSignal.timeout(timeoutMs);
      const { promise: timeout, reject } = promiseWithResolvers.withResolvers<never>();
      const onAbort = () => reject();
      signal.addEventListener('abort', onAbort, { once: true });
      // A synchronous transport error can occur before Promise.race subscribes.
      void timeout.catch(() => {});

      try {
        let response: Response;
        try {
          response = await Promise.race([fetchFn(SYSTEM_ONE_URL, {
            method: 'POST',
            headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
            body,
            redirect: 'manual',
            signal,
          }), timeout]);
        } catch {
          throw new JevClientError(signal.aborted ? 'timeout' : 'network');
        }

        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new JevClientError('http', response.status);
        }

        let text: string;
        try {
          text = await readBoundedBody(response, timeout);
        } catch (error) {
          throw new JevClientError(signal.aborted ? 'timeout' : error === INVALID_BODY ? 'invalid_response' : 'network');
        }
        let value: unknown;
        try {
          value = JSON.parse(text) as unknown;
        } catch {
          throw new JevClientError('invalid_response');
        }
        return parseResponse<Questions>(value, names, modelIsAlias ? undefined : model);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
