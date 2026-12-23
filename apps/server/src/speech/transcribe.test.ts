import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { createServer } from 'node:http';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as TestClock from 'effect/testing/TestClock';
import { transcribe, TranscriptionError } from './transcribe.ts';

/** `hang`: no answer. `stall`: half an answer, then nothing. `drop` and `cut`: the connection ends before or inside the answer. */
type Reply = 'hang' | 'stall' | 'drop' | 'cut' | { readonly status?: number; readonly body: unknown };

const serve = Effect.fnUntraced(function* (...replies: ReadonlyArray<Reply>) {
    const requests: { auth: string | undefined; text: string }[] = [];
    const received = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            requests.push({ auth: req.headers.authorization, text: Buffer.concat(chunks).toString('latin1') });
            res.on('close', () => closed.resolve());
            received.resolve();
            const reply = replies[Math.min(requests.length, replies.length) - 1]!;
            if (reply === 'hang') return;
            if (reply === 'drop') return void req.socket.destroy();
            if (reply === 'stall' || reply === 'cut') {
                res.writeHead(200, { 'Content-Length': '100' });
                return void res.write('{"text":', () => reply === 'cut' && req.socket.destroy());
            }
            res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
            res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
        });
    });
    yield* Effect.acquireRelease(
        Effect.promise(() => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))),
        () => Effect.sync(() => (server.closeAllConnections(), server.close()))
    );
    const address = server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' ? address?.port : ''}/`;
    const send = (provider: 'openai' | 'groq', language = 'en-US', key = 'secret-key', names: ReadonlyArray<string> = []) =>
        transcribe(new Uint8Array(3200), { provider, key, language, names, url });
    return { send, requests, received: Effect.promise(() => received.promise), closed: Effect.promise(() => closed.promise) };
});

const field = (text: string | undefined, name: string) =>
    text?.match(new RegExp(`name="${name.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^\\r]*)`))?.[1];

it.effect('OpenAI gets the fields gpt-transcribe accepts', () =>
    Effect.gen(function* () {
        const { send, requests } = yield* serve({ body: { text: ' Hello. ' } });
        assert.strictEqual(yield* send('openai'), 'Hello.');
        const { auth, text } = requests[0]!;
        assert.strictEqual(auth, 'Bearer secret-key');
        assert.strictEqual(field(text, 'model'), 'gpt-transcribe');
        assert.strictEqual(field(text, 'languages[]'), 'en');
        assert.strictEqual(field(text, 'language'), undefined);
        assert.include(text, 'filename="speech.wav"');
        assert.include(text, 'RIFF');
    })
);

it.effect('Groq gets its own fields and invented text is dropped', () =>
    Effect.gen(function* () {
        const segments = [
            { text: ' Real words.', no_speech_prob: 0.01, avg_logprob: -0.2 },
            { text: ' Thank you.', no_speech_prob: 0.9, avg_logprob: -1.5 },
        ];
        const { send, requests } = yield* serve({ body: { text: 'x', segments } });
        assert.strictEqual(yield* send('groq', 'cmn-CN'), 'Real words.');
        const { text } = requests[0]!;
        assert.strictEqual(field(text, 'model'), 'whisper-large-v3-turbo');
        assert.strictEqual(field(text, 'language'), 'zh');
        assert.strictEqual(field(text, 'temperature'), '0');
        assert.strictEqual(field(text, 'response_format'), 'verbose_json');
    })
);

const NAMES = ['Priya Raghunathan', 'Kafka'];
const fields = (text: string | undefined, name: string) =>
    (text ?? '')
        .split(`name="${name}"\r\n\r\n`)
        .slice(1)
        .map(rest => rest.split('\r')[0]);

it.effect('each service gets the names in its own way, and no field without names', () =>
    Effect.gen(function* () {
        const { send, requests } = yield* serve({ body: { text: 'ok' } });
        yield* send('openai', 'en', 'secret-key', NAMES);
        yield* send('groq', 'en', 'secret-key', NAMES);
        // 224 tokens are the most that Groq takes.
        yield* send(
            'groq',
            'en',
            'secret-key',
            Array.from({ length: 100 }, (_, index) => `Name${index}`)
        );
        yield* send('openai');
        yield* send('groq');
        const sent = requests.map(({ text }) => [fields(text, 'keywords[]'), fields(text, 'prompt')]);
        assert.deepStrictEqual(sent[0], [NAMES, []]);
        assert.deepStrictEqual(sent[1], [[], ['Priya Raghunathan, Kafka']]);
        const [prompt = ''] = sent[2]![1]!;
        assert.match(prompt, /^Name0, .*Name\d+$/);
        assert.isAtMost(prompt.length, 400);
        assert.deepStrictEqual(sent.slice(3), [
            [[], []],
            [[], []],
        ]);
    })
);

it.effect('a request that fails with names is repeated without them, and the error never shows them', () =>
    Effect.gen(function* () {
        for (const first of [{ status: 400, body: { error: { message: 'Bad word Kafka' } } }, { status: 500, body: {} }, 'drop'] as const) {
            for (const provider of ['openai', 'groq'] as const) {
                const { send, requests } = yield* serve(first, { body: { text: 'ok' } });
                assert.strictEqual(yield* send(provider, 'en', 'secret-key', NAMES), 'ok');
                assert.deepStrictEqual(
                    requests.map(({ text }) => text.includes('Kafka')),
                    [true, false]
                );
            }
        }
        const { send, requests } = yield* serve({ status: 401, body: {} });
        assert.strictEqual((yield* Effect.flip(send('openai', 'en', 'secret-key', NAMES))).message, 'OpenAI rejected the API key');
        assert.strictEqual(requests.length, 1);
    })
);

it.effect('server errors and lost connections are retried once', () =>
    Effect.gen(function* () {
        for (const first of [{ status: 503, body: {} }, 'drop', 'cut'] as const) {
            const { send, requests } = yield* serve(first, { body: { text: 'ok' } });
            assert.strictEqual(yield* send('openai'), 'ok');
            assert.strictEqual(requests.length, 2);
        }
        const failing = yield* serve({ status: 503, body: {} });
        assert.strictEqual((yield* Effect.flip(failing.send('openai'))).message, 'OpenAI returned HTTP 503');
        assert.strictEqual(failing.requests.length, 2);
        const gone = yield* serve('drop');
        assert.strictEqual((yield* Effect.flip(gone.send('groq'))).message, 'Could not reach Groq');
        assert.strictEqual(gone.requests.length, 2);
    })
);

it.effect('key, credit, rate and other problems are explained, not retried, and never show the key', () =>
    Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [number, unknown, string]> = [
            [401, { error: { message: 'Incorrect API key provided: secret-key' } }, 'OpenAI rejected the API key'],
            [429, { error: { code: 'insufficient_quota' } }, 'OpenAI account has no credit left, check its billing page'],
            [429, {}, 'OpenAI rate limit reached'],
            [400, { error: { message: 'x'.repeat(300), code: null } }, `OpenAI returned HTTP 400: ${'x'.repeat(200)}`],
            [400, { error: { message: `${'x'.repeat(195)}secret-key` } }, 'OpenAI returned HTTP 400'],
            [404, 'not JSON', 'OpenAI returned HTTP 404'],
        ];
        for (const [status, body, message] of cases) {
            const { send, requests } = yield* serve({ status, body });
            const error = yield* Effect.flip(send('openai'));
            assert.instanceOf(error, TranscriptionError);
            assert.strictEqual(error.message, message);
            assert.notInclude(JSON.stringify(error), 'secret');
            assert.strictEqual(requests.length, 1);
        }
    })
);

it.effect('an answer that cannot be read is an error, not an empty transcript', () =>
    Effect.gen(function* () {
        for (const body of ['<html>', '', null, {}, { text: 5 }, { text: 'x', segments: [{ words: 'private words' }] }]) {
            const { send, requests } = yield* serve({ body });
            const error = yield* Effect.flip(send('groq'));
            assert.instanceOf(error, TranscriptionError);
            assert.strictEqual(error.message, 'Groq sent an answer that could not be read');
            assert.notInclude(JSON.stringify(error), 'private');
            assert.strictEqual(requests.length, 1);
        }
    })
);

/** Done when the client, not only the server, has the headers and the first part of an answer body. */
const clientHasBody = Effect.gen(function* () {
    const chunk = Promise.withResolvers<void>();
    const listener = () => chunk.resolve();
    yield* Effect.acquireRelease(
        Effect.sync(() => subscribe('undici:request:bodyChunkReceived', listener)),
        () => Effect.sync(() => unsubscribe('undici:request:bodyChunkReceived', listener))
    );
    // One more turn of the event loop, so that `fetch` has handed the answer on.
    return Effect.promise(() => chunk.promise.then(() => new Promise<void>(resolve => setImmediate(resolve))));
});

/** Sends, and returns once the request is as far as the server lets it get. */
const startStuck = Effect.fnUntraced(function* (reply: 'hang' | 'stall') {
    const server = yield* serve(reply);
    const body = yield* clientHasBody;
    const fiber = yield* Effect.forkChild(server.send('openai'), { startImmediately: true });
    yield* reply === 'stall' ? body : server.received;
    return { ...server, fiber };
});

for (const [reply, what] of [
    ['hang', 'a request'],
    ['stall', 'an answer body'],
] as const) {
    it.effect(`${what} that takes over 10 s gives up without a retry, and the connection closes`, () =>
        Effect.gen(function* () {
            const { fiber, requests, closed } = yield* startStuck(reply);
            yield* TestClock.adjust('9 seconds');
            assert.isUndefined(fiber.pollUnsafe());
            yield* TestClock.adjust('1 second');
            assert.strictEqual((yield* Effect.flip(Fiber.join(fiber))).message, 'OpenAI took too long to transcribe');
            yield* closed;
            assert.strictEqual(requests.length, 1);
        })
    );

    it.effect(`interrupting during ${what} closes the connection`, () =>
        Effect.gen(function* () {
            const { fiber, closed } = yield* startStuck(reply);
            yield* Fiber.interrupt(fiber);
            yield* closed;
        })
    );
}

it.effect('an error message that is not text is left out', () =>
    Effect.gen(function* () {
        for (const [code, message] of [
            [null, 'OpenAI returned HTTP 400'],
            ['insufficient_quota', 'OpenAI account has no credit left, check its billing page'],
        ]) {
            const { send } = yield* serve({ status: 400, body: { error: { message: { toString: 1 }, code } } });
            const error = yield* Effect.flip(send('openai'));
            assert.instanceOf(error, TranscriptionError);
            assert.strictEqual(error.message, message);
        }
    })
);

it.effect('a key stored with spaces around it is sent without them and never shown', () =>
    Effect.gen(function* () {
        const { send, requests } = yield* serve({ status: 400, body: { error: { message: 'Bad key secret-key.' } } });
        const error = yield* Effect.flip(send('openai', 'en-US', ' secret-key \t'));
        assert.strictEqual(error.message, 'OpenAI returned HTTP 400');
        assert.strictEqual(requests[0]?.auth, 'Bearer secret-key');
    })
);

it.effect('an empty key hides no detail', () =>
    Effect.gen(function* () {
        const { send } = yield* serve({ status: 400, body: { error: { message: 'No key given' } } });
        assert.strictEqual((yield* Effect.flip(send('openai', 'en-US', '  '))).message, 'OpenAI returned HTTP 400: No key given');
    })
);

it.effect('Groq segments that are null leave the text', () =>
    Effect.gen(function* () {
        const { send } = yield* serve({ body: { text: ' Hello. ', segments: null } });
        assert.strictEqual(yield* send('groq'), 'Hello.');
    })
);
