import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import type { startLineProcess } from '../process/lineProcess.ts';
import { ProviderError } from './Provider.ts';

const parseMessage = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
        Schema.Struct({
            id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
            method: Schema.optional(Schema.String),
            params: Schema.optional(Schema.Unknown),
            result: Schema.optional(Schema.Unknown),
            error: Schema.optional(Schema.Unknown),
        })
    )
);

/**
 * JSON-RPC over the lines of a process, which it reads until the scope closes. A refused request fails with `failed`.
 * A process that is gone, or cannot be written to, fails it with `stopped`: that message can be raw stderr, so do not
 * show or log it. After any failed write, also of an answer or a notification, the process counts as gone: it could wait
 * for what was lost.
 *
 * Notifications are handled in order, and nothing is read meanwhile: do not wait for a request in `onNotification`.
 */
export const makeJsonRpc = Effect.fn('makeJsonRpc')(function* (
    child: Effect.Success<ReturnType<typeof startLineProcess>>,
    options: {
        /** Adds `jsonrpc: '2.0'` to every message. */
        readonly header: boolean;
        readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
        /** Without it, and when it fails, the program gets an error. */
        readonly onRequest?: (method: string, params: unknown) => Effect.Effect<unknown, ProviderError>;
        /** Makes the error of a refused request. The program's own words are for developers and could quote a question. */
        readonly toError?: (error: unknown) => ProviderError;
    }
) {
    const scope = yield* Effect.scope;
    const waiting = new Map<number | string, Deferred.Deferred<unknown, ProviderError>>();
    let gone: ProviderError | undefined;
    let lastId = 0;

    const lose = (reason: ProviderError) => {
        gone ??= reason;
        return Effect.forEach([...waiting.values()], response => Deferred.fail(response, reason), { discard: true });
    };

    const send = (message: object) =>
        Effect.suspend(() =>
            gone ? Effect.fail(gone) : Effect.tapError(child.write(JSON.stringify(options.header ? { jsonrpc: '2.0', ...message } : message)), lose)
        );

    const answer = (id: number | string, method: string, params: unknown) =>
        Effect.suspend(() => options.onRequest?.(method, params) ?? Effect.fail(undefined)).pipe(
            Effect.matchEffect({
                onSuccess: result => send({ id, result }),
                onFailure: () => send({ id, error: { code: -32601, message: 'Not supported' } }),
            }),
            Effect.ignore
        );

    const handle = Effect.fnUntraced(function* (line: string) {
        const message = yield* Effect.orElseSucceed(parseMessage(line), () => undefined);
        if (!message) return;
        const { id, method, params, result, error } = message;
        if (method !== undefined) {
            if (id === undefined) yield* options.onNotification(method, params);
            else yield* Effect.forkIn(answer(id, method, params), scope, { startImmediately: true });
            return;
        }
        const response = id === undefined ? undefined : waiting.get(id);
        if (!response) return;
        const refused = new ProviderError({ kind: 'failed', message: 'The program refused a request.' });
        if (error) yield* Deferred.fail(response, options.toError?.(error) ?? refused);
        else yield* Deferred.succeed(response, result);
    });

    const end = (exit: Exit.Exit<void, ProviderError>) => {
        const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
        return lose(error ?? new ProviderError({ kind: 'stopped', message: 'The program stopped.' }));
    };
    yield* Stream.runForEach(child.lines, handle).pipe(
        Effect.onExit(end),
        Effect.catchCause(() => Effect.void),
        Effect.forkScoped({ startImmediately: true })
    );

    const request = Effect.fnUntraced(function* (method: string, params: unknown) {
        const id = ++lastId;
        const response = yield* Deferred.make<unknown, ProviderError>();
        waiting.set(id, response);
        return yield* send({ id, method, params }).pipe(
            Effect.andThen(Deferred.await(response)),
            Effect.ensuring(Effect.sync(() => waiting.delete(id)))
        );
    });

    return { request, notify: (method: string, params: unknown) => send({ method, params }) };
});
