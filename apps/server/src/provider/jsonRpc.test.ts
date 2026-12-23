import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Stream from 'effect/Stream';
import { makeJsonRpc } from './jsonRpc.ts';
import { ProviderError } from './Provider.ts';

type Options = Parameters<typeof makeJsonRpc>[1];

const lost = new ProviderError({ kind: 'stopped', message: 'lost' });
const gone = new ProviderError({ kind: 'stopped', message: 'last words' });

/** A process made of two queues. */
const start = Effect.fnUntraced(function* (options: Partial<Options> = {}, write?: (line: string) => Effect.Effect<void, ProviderError>) {
    const output = yield* Queue.unbounded<string, ProviderError>();
    const written: unknown[] = [];
    const notified: unknown[] = [];
    const rpc = yield* makeJsonRpc(
        { lines: Stream.fromQueue(output), write: write ?? (line => Effect.sync(() => void written.push(JSON.parse(line)))) },
        { header: false, onNotification: (method, params) => Effect.sync(() => void notified.push([method, params])), ...options }
    );
    const say = (message: unknown) => Queue.offer(output, typeof message === 'string' ? message : JSON.stringify(message));
    const settle = Effect.sleep(5);
    return { rpc, say, written, notified, settle, stop: Queue.fail(output, gone) };
});

it.live('matches answers to requests in any order, and skips what is not a message', () =>
    Effect.gen(function* () {
        const { rpc, say, written, notified, settle } = yield* start();
        const first = yield* Effect.forkChild(rpc.request('one', { a: 1 }), { startImmediately: true });
        const second = yield* Effect.forkChild(Effect.flip(rpc.request('two', {})), { startImmediately: true });
        yield* rpc.notify('hello', undefined);
        assert.deepStrictEqual(written, [{ id: 1, method: 'one', params: { a: 1 } }, { id: 2, method: 'two', params: {} }, { method: 'hello' }]);

        for (const line of ['a notice', 'null', '[1]', '5', '{}', '{"id":99,"result":1}', '{"method":5}']) yield* say(line);
        yield* say({ id: 2, error: { code: -1, message: 'secret words' } });
        yield* say({ method: 'event', params: { b: 2 } });
        yield* say({ id: 1, result: { c: 3 } });
        assert.deepStrictEqual(yield* Fiber.join(first), { c: 3 });
        const refused = yield* Fiber.join(second);
        assert.strictEqual(refused.kind, 'failed');
        assert.notInclude(refused.message, 'secret');
        yield* settle;
        assert.deepStrictEqual(notified, [['event', { b: 2 }]]);
    })
);

it.live('refuses requests from the program, unless they are handled', () =>
    Effect.gen(function* () {
        const plain = yield* start({ header: true });
        yield* plain.say({ jsonrpc: '2.0', id: 'x', method: 'permission', params: {} });
        yield* plain.settle;
        assert.deepStrictEqual(plain.written, [{ jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Not supported' } }]);

        const handled = yield* start({ onRequest: (method, params) => (method === 'bad' ? Effect.fail(lost) : Effect.succeed({ method, params })) });
        yield* handled.say({ id: 0, method: 'good', params: 1 });
        yield* handled.say({ id: 1, method: 'bad' });
        yield* handled.settle;
        assert.deepStrictEqual(handled.written, [
            { id: 0, result: { method: 'good', params: 1 } },
            { id: 1, error: { code: -32601, message: 'Not supported' } },
        ]);
    })
);

it.live('fails waiting and later requests when the process is gone', () =>
    Effect.gen(function* () {
        const { rpc, stop } = yield* start();
        const waiting = yield* Effect.forkChild(Effect.flip(rpc.request('one', {})), { startImmediately: true });
        yield* stop;
        assert.strictEqual((yield* Fiber.join(waiting)).message, 'last words');
        assert.strictEqual((yield* Effect.flip(rpc.request('two', {}))).message, 'last words');
    })
);

it.live('a failed write fails the request at once', () =>
    Effect.gen(function* () {
        const { rpc } = yield* start({}, () => Effect.fail(lost));
        assert.strictEqual((yield* Effect.flip(rpc.request('one', {}))).message, 'lost');
    })
);

it.live('an answer or notification that is lost fails the waiting request, and everything after it', () =>
    Effect.gen(function* () {
        for (const loses of ['result', 'cancel']) {
            const { rpc, say } = yield* start({ onRequest: () => Effect.succeed('no') }, line =>
                line.includes(loses) ? Effect.fail(lost) : Effect.void
            );
            const waiting = yield* Effect.forkChild(Effect.flip(rpc.request('ask', {})), { startImmediately: true });
            yield* loses === 'result' ? say({ id: 'x', method: 'permission' }) : Effect.flip(rpc.notify('cancel', {}));
            assert.strictEqual((yield* Effect.timeout(Fiber.join(waiting), '1 second')).message, 'lost');
            assert.strictEqual((yield* Effect.flip(rpc.notify('hello', {}))).message, 'lost');
        }
    })
);

it.live('gives the words of a refusal only to the one who can read them', () =>
    Effect.gen(function* () {
        const seen: unknown[] = [];
        const { rpc, say } = yield* start({ toError: error => (seen.push(error), lost) });
        const asking = yield* Effect.forkChild(Effect.flip(rpc.request('one', {})), { startImmediately: true });
        yield* say({ id: 1, error: { code: -32000, message: 'secret words' } });
        assert.strictEqual(yield* Fiber.join(asking), lost);
        assert.deepStrictEqual(seen, [{ code: -32000, message: 'secret words' }]);
    })
);
