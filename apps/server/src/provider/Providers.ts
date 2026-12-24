import { join, resolve } from 'node:path';
import { AppError, Model, type ModelChoice, ProviderId, type ProviderInfo, ProviderState, type Usage } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { ServerConfig } from '../config.ts';
import { STOP_LIMIT } from '../process/lineProcess.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import { makeAntigravity } from './Antigravity.ts';
import { makeClaude } from './Claude.ts';
import { makeCodex } from './Codex.ts';
import { type Provider, ProviderError } from './Provider.ts';

export class Providers extends Context.Service<
    Providers,
    {
        /** What is known now. The models come from the last start until the check has finished. */
        readonly list: Effect.Effect<ReadonlyArray<ProviderInfo>>;
        /** Checks all of them. A second call joins the check that is running. Refused once an erase has begun. */
        readonly refresh: Effect.Effect<ReadonlyArray<ProviderInfo>, AppError>;
        /** Only for a provider with `signIn`. Ends one that is still running. What is known changes with the next `refresh`. */
        readonly signIn: (id: ProviderId) => Effect.Effect<void, AppError>;
        /** Null when it cannot be found out, also once an erase has begun. */
        readonly usage: (choice: Pick<ModelChoice, 'provider' | 'model'>) => Effect.Effect<Usage | null>;
        /** For an erase: what is running here writes nothing any more. Returns after 2.5 s even if a provider does not stop. */
        readonly stop: Effect.Effect<void>;
        readonly get: (id: ProviderId) => Provider;
    }
>()('earshot/provider/Providers') {}

/** Only the models. A message can hold the path of a login. */
const Cache = Schema.Struct({ models: Schema.Record(ProviderId, Schema.Array(Model)) });
const isState = Schema.is(ProviderState);

interface Check {
    readonly state: ProviderState;
    readonly message: string;
    readonly models: ReadonlyArray<Model>;
}

export const make = Effect.fn('Providers.make')(function* (providers: ReadonlyArray<Provider>) {
    const path = join((yield* ServerConfig).configDir, 'providers.json');
    const { readJson, writeJson, keepConfigVersion, exclusive, refusal } = yield* JsonFiles;
    const running = yield* FiberHandle.make<void, never>();
    const signingIn = yield* FiberHandle.make<void, AppError>();
    const readings = yield* FiberSet.make<Usage | null, never>();
    /** Held until a sign-in has really ended. `signingIn` forgets it as soon as the next one begins. */
    const signInLock = Semaphore.makeUnsafe(1);

    const file = yield* exclusive(Effect.orElseSucceed(readJson(path), () => null));
    const cached = Option.getOrUndefined(Schema.decodeUnknownOption(Cache)(file))?.models;
    const checks = new Map<ProviderId, Check>(
        providers.map(({ id }) => [id, { state: 'checking', message: 'Checking...', models: cached?.[id] ?? [] }])
    );
    const get = (id: ProviderId) => providers.find(provider => provider.id === id)!;
    const set = (id: ProviderId, change: Partial<Check>) => checks.set(id, { ...checks.get(id)!, ...change });

    const check = Effect.fn('Providers.check')(function* ({ id, name, check }: Provider) {
        set(id, { state: 'checking', message: 'Checking...' });
        yield* check.pipe(
            // An unexpected exception. Its text is not made for the user.
            Effect.catchDefect(() => new ProviderError({ kind: 'failed', message: `Could not check ${name}. Try again.` })),
            Effect.matchEffect({
                onSuccess: models => Effect.sync(() => set(id, { state: 'ready', message: 'Ready', models })),
                onFailure: ({ kind, message }) => Effect.sync(() => set(id, { state: isState(kind) ? kind : 'failed', message })),
            }),
            Effect.onInterrupt(() => Effect.sync(() => set(id, { state: 'failed', message: 'The check was stopped. Refresh to try again.' })))
        );
    });

    const save = Effect.suspend(() => {
        const models = Object.fromEntries([...checks].map(([id, { models }]) => [id, models]));
        return Effect.andThen(keepConfigVersion, writeJson(path, { models }));
    });
    const checkAll = Effect.forEach(providers, check, { concurrency: 'unbounded', discard: true }).pipe(
        Effect.andThen(exclusive(save)),
        // It only saves time at the next start.
        Effect.catch(error => Effect.logWarning(error.message))
    );
    // Decided in the running check, where `stop` ends whatever comes after that.
    const start = FiberHandle.run(
        running,
        Effect.suspend(() => (refusal() ? Effect.void : checkAll)),
        { onlyIfMissing: true }
    );

    const list = Effect.sync(() => providers.map(({ id, name, signInCommand }) => ({ id, name, signInCommand, ...checks.get(id)! })));

    const signIn = Effect.fn('Providers.signIn')(function* (id: ProviderId) {
        const { name, signIn = Effect.void } = get(id);
        const failed = (message: string) => new AppError({ message });
        // Decided in there for the same reason as above.
        const run = Effect.suspend((): Effect.Effect<void, AppError | ProviderError> => refusal() ?? signIn).pipe(
            signInLock.withPermit,
            Effect.catchTag('ProviderError', ({ message }) => failed(message)),
            Effect.catchDefect(() => failed(`Could not sign in to ${name}. Try again.`))
        );
        // An interrupt between the two would leave it running.
        const exit = yield* Effect.uninterruptibleMask(restore =>
            Effect.flatMap(FiberHandle.run(signingIn, restore(run)), fiber =>
                Effect.onInterrupt(restore(Fiber.await(fiber)), () => Fiber.interrupt(fiber))
            )
        );
        if (Exit.hasInterrupts(exit)) return yield* failed(`The ${name} sign-in was stopped.`);
        yield* exit;
        // It may have looked before the sign-in was there, and `refresh` would join it.
        yield* FiberHandle.awaitEmpty(running);
    });

    /** In a fiber that `stop` can end: a provider can make its folder for this. */
    const usage = Effect.fn('Providers.usage')(function* ({ provider, model }: Pick<ModelChoice, 'provider' | 'model'>) {
        const read = Effect.suspend(() => (refusal() ? Effect.succeed(null) : get(provider).usage(model))).pipe(
            Effect.catch(() => Effect.succeed(null)),
            Effect.catchDefect(() => Effect.succeed(null))
        );
        const exit = yield* Effect.uninterruptibleMask(restore =>
            Effect.flatMap(FiberSet.run(readings, restore(read)), fiber =>
                Effect.onInterrupt(restore(Fiber.await(fiber)), () => Fiber.interrupt(fiber))
            )
        );
        return Exit.isSuccess(exit) ? exit.value : null;
    });

    yield* start;
    return Providers.of({
        list,
        signIn,
        usage,
        refresh: start.pipe(Effect.andThen(FiberHandle.awaitEmpty(running)), Effect.andThen(Effect.suspend(() => refusal() ?? list))),
        stop: Effect.all(
            [FiberHandle.clear(running), FiberSet.clear(readings), Effect.andThen(FiberHandle.clear(signingIn), signInLock.withPermit(Effect.void))],
            { concurrency: 'unbounded' }
        ).pipe(Effect.timeoutOption(STOP_LIMIT), Effect.asVoid),
        get,
    });
});

/** One of each for the whole server: Antigravity counts its open sessions. */
export const layer = Layer.effect(
    Providers,
    Effect.flatMap(ServerConfig, ({ configDir }) => {
        const folder = (id: ProviderId) => resolve(configDir, 'providers', id);
        return make([
            makeClaude({ workDir: folder('claude') }),
            makeCodex({ dataDir: folder('codex') }),
            makeAntigravity({ dataDir: folder('antigravity') }),
        ]);
    })
);
