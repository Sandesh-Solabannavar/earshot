import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderId } from '@earshot/contracts';
import { assert, it } from '@effect/vitest';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as TestClock from 'effect/testing/TestClock';
import { settle, storage, withFolder } from '../../test/storage.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import { type Provider, ProviderError } from './Provider.ts';
import * as Providers from './Providers.ts';

const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };

const fake = (id: ProviderId, check: Provider['check']): Provider => ({
    id,
    name: NAMES[id],
    usage: () => Effect.succeed(null),
    signInCommand: `${id} login`,
    remembersInterrupted: true,
    check,
    open: () => Effect.die('not opened in this test'),
});
/** Of version 0.0.4, which did not know the efforts. */
const OLD = '{"models":{"claude":[{"id":"opus","label":"Opus"}],"codex":[],"antigravity":[]}}';
const modelsOf = (id: ProviderId) => [{ id: `${id}-1`, label: `${id} one`, efforts: ['low'], defaultEffort: 'low' }];
const ready = (id: ProviderId) => fake(id, Effect.succeed(modelsOf(id)));

const withProviders = <A, E, R>(folder: string, providers: ReadonlyArray<Provider>, test: Effect.Effect<A, E, R>) =>
    test.pipe(Effect.provide(Layer.effect(Providers.Providers, Providers.make(providers)).pipe(Layer.provideMerge(storage(folder)))));

const refresh = Effect.flatMap(Providers.Providers, providers => providers.refresh);
const list = Effect.flatMap(Providers.Providers, providers => providers.list);

it.effect(
    'checks providers in parallel and caches the result for the next start',
    withFolder(folder =>
        Effect.gen(function* () {
            let checks = 0;
            const slow = (id: ProviderId) =>
                fake(
                    id,
                    Effect.suspend(() => (checks++, Effect.as(Effect.sleep('5 seconds'), modelsOf(id))))
                );
            yield* withProviders(
                folder,
                [slow('claude'), slow('codex'), slow('antigravity')],
                Effect.gen(function* () {
                    assert.deepStrictEqual(
                        (yield* list).map(({ state, models }) => [state, models]),
                        [
                            ['checking', []],
                            ['checking', []],
                            ['checking', []],
                        ]
                    );
                    const refreshing = yield* Effect.forkChild(Effect.all([refresh, refresh], { concurrency: 'unbounded' }));
                    yield* settle;
                    yield* TestClock.adjust('5 seconds');
                    const [first, second] = yield* Fiber.join(refreshing);
                    assert.deepStrictEqual(first[0], {
                        id: 'claude',
                        name: 'Claude',
                        state: 'ready',
                        message: 'Ready',
                        signInCommand: 'claude login',
                        models: modelsOf('claude'),
                    });
                    assert.deepStrictEqual(
                        first.map(({ state }) => state),
                        ['ready', 'ready', 'ready']
                    );
                    assert.deepStrictEqual(second, first);
                    // The one at the start and both calls are the same refresh.
                    assert.strictEqual(checks, 3);
                })
            );
            // Without this a version before 0.0.1 would delete the whole folder.
            assert.strictEqual(JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8')).configVersion, 1);

            const never = (id: ProviderId) => fake(id, Effect.never);
            const cached = yield* withProviders(folder, [never('claude'), never('codex'), never('antigravity')], list);
            assert.deepStrictEqual(
                cached.map(({ state, models }) => ({ state, models })),
                (['claude', 'codex', 'antigravity'] as const).map(id => ({ state: 'checking' as const, models: modelsOf(id) }))
            );
        })
    )
);

it.effect(
    'one failing provider does not hide the others',
    withFolder(folder =>
        Effect.gen(function* () {
            const fail = (kind: ProviderError['kind']) => Effect.fail(new ProviderError({ kind, message: `message for ${kind} in /home/x/codex` }));
            yield* withProviders(
                folder,
                [ready('claude'), fake('codex', fail('signedOut')), fake('antigravity', Effect.die('a private detail'))],
                Effect.gen(function* () {
                    assert.deepStrictEqual(
                        (yield* refresh).map(({ state, message }) => [state, message]),
                        [
                            ['ready', 'Ready'],
                            ['signedOut', 'message for signedOut in /home/x/codex'],
                            ['failed', 'Could not check Antigravity. Try again.'],
                        ]
                    );
                })
            );
            const file = readFileSync(join(folder, 'providers.json'), 'utf8');
            assert.include(file, 'claude one');
            assert.notInclude(file, '/home/x');

            const states = yield* withProviders(
                folder,
                [fake('claude', fail('notInstalled')), fake('codex', fail('noSandbox')), fake('antigravity', fail('stopped'))],
                refresh
            );
            assert.deepStrictEqual(
                states.map(({ state }) => state),
                ['notInstalled', 'noSandbox', 'failed']
            );
            // The models stay, so that one can still be chosen.
            assert.deepStrictEqual(states[0]!.models, modelsOf('claude'));
        })
    )
);

it.effect(
    'ignores a cache that is broken, outdated or unreadable',
    withFolder(folder =>
        Effect.gen(function* () {
            const path = join(folder, 'providers.json');
            mkdirSync(folder);
            for (const text of ['{"models":', '[]', '{"claude":"ready"}', '{"models":{"claude":"x"}}', '{"models":{"other":[]}}', OLD]) {
                writeFileSync(path, text);
                const [claude] = yield* withProviders(folder, [ready('claude')], Effect.andThen(list, refresh));
                assert.strictEqual(claude!.state, 'ready');
            }
            chmodSync(path, 0o000);
            const [claude] = yield* withProviders(folder, [ready('claude')], refresh);
            assert.strictEqual(claude!.state, 'ready');
        })
    )
);

it.effect(
    'a refresh that was stopped writes nothing later',
    withFolder(folder =>
        Effect.gen(function* () {
            const isFree = yield* Deferred.make<void>();
            const stuck = fake('claude', Effect.as(Effect.uninterruptible(Deferred.await(isFree)), modelsOf('claude')));
            yield* withProviders(
                folder,
                [stuck],
                Effect.gen(function* () {
                    const providers = yield* Providers.Providers;
                    yield* settle;
                    const stopping = yield* Effect.forkChild(providers.stop);
                    yield* settle;
                    yield* TestClock.adjust('2500 millis');
                    yield* Fiber.join(stopping);
                    yield* Deferred.succeed(isFree, undefined);
                    yield* settle;
                    assert.deepStrictEqual(existsSync(folder) ? readdirSync(folder) : [], []);
                    assert.strictEqual((yield* list)[0]!.state, 'failed');
                })
            );
            assert.isFalse(existsSync(join(folder, 'providers.json')));
        })
    )
);

it.effect(
    'a sign-in can be cancelled, stopped by the next one or an erase, and passes on why it failed',
    withFolder(folder =>
        Effect.gen(function* () {
            const log: string[] = [];
            const waiting = Effect.onInterrupt(Effect.never, () => Effect.sync(() => void log.push('ended')));
            const errors: Effect.Effect<void, ProviderError>[] = [
                waiting,
                waiting,
                Effect.void,
                Effect.fail(new ProviderError({ kind: 'failed', message: 'It did not work.' })),
                Effect.die('a private detail'),
                waiting,
            ];
            const codex: Provider = { ...ready('codex'), signInCommand: null, signIn: Effect.suspend(() => errors.shift()!) };
            yield* withProviders(
                folder,
                [codex],
                Effect.gen(function* () {
                    const providers = yield* Providers.Providers;
                    yield* providers.refresh;
                    const messageOf = Effect.map(Effect.flip(providers.signIn('codex')), ({ message }) => message);

                    const first = yield* Effect.forkChild(messageOf);
                    yield* settle;
                    const second = yield* Effect.forkChild(messageOf);
                    yield* settle;
                    assert.strictEqual(yield* Fiber.join(first), 'The Codex sign-in was stopped.');
                    assert.deepStrictEqual(log, ['ended']);
                    // The page went away or cancelled.
                    yield* Fiber.interrupt(second);
                    assert.deepStrictEqual(log, ['ended', 'ended']);

                    yield* providers.signIn('codex');
                    assert.strictEqual(yield* messageOf, 'It did not work.');
                    assert.strictEqual(yield* messageOf, 'Could not sign in to Codex. Try again.');

                    const last = yield* Effect.forkChild(messageOf);
                    yield* settle;
                    yield* providers.stop;
                    assert.strictEqual(log.length, 3);
                    assert.strictEqual(yield* Fiber.join(last), 'The Codex sign-in was stopped.');
                })
            );
        })
    )
);

it.effect(
    'the next sign-in and an erase wait until the one before has really ended',
    withFolder(folder =>
        Effect.gen(function* () {
            const log: string[] = [];
            const isGone = yield* Deferred.make<void>();
            const signIns = [
                Effect.onInterrupt(Effect.never, () => Effect.tap(Deferred.await(isGone), () => Effect.sync(() => void log.push('first gone')))),
                Effect.sync(() => void log.push('second runs')),
            ];
            const codex: Provider = { ...ready('codex'), signInCommand: null, signIn: Effect.suspend(() => signIns.shift()!) };
            yield* withProviders(
                folder,
                [codex],
                Effect.gen(function* () {
                    const providers = yield* Providers.Providers;
                    yield* Effect.forkChild(Effect.exit(providers.signIn('codex')));
                    yield* settle;
                    const second = yield* Effect.forkChild(Effect.exit(providers.signIn('codex')));
                    yield* settle;
                    assert.deepStrictEqual(log, []);
                    const stopping = yield* Effect.forkChild(providers.stop);
                    yield* settle;
                    assert.isUndefined(stopping.pollUnsafe());
                    yield* Deferred.succeed(isGone, undefined);
                    yield* Fiber.join(stopping);
                    yield* Fiber.join(second);
                    assert.deepStrictEqual(log, ['first gone']);
                })
            );
        })
    )
);

it.effect(
    'tells what is left, or nothing when that fails, and an erase ends it',
    withFolder(folder =>
        Effect.gen(function* () {
            const log: string[] = [];
            const left = { percentLeft: 62, resetsAt: null };
            const waiting = Effect.onInterrupt(Effect.never, () => Effect.sync(() => void log.push('ended')));
            const readings: ReturnType<Provider['usage']>[] = [
                Effect.succeed(left),
                Effect.fail(new ProviderError({ kind: 'signedOut', message: 'Signed out.' })),
                Effect.die('a private detail'),
                waiting,
                waiting,
            ];
            const claude: Provider = { ...ready('claude'), usage: () => Effect.suspend(() => readings.shift()!) };
            yield* withProviders(
                folder,
                [claude],
                Effect.gen(function* () {
                    const providers = yield* Providers.Providers;
                    const usage = providers.usage({ provider: 'claude', model: 'm' });
                    assert.deepStrictEqual(yield* usage, left);
                    assert.isNull(yield* usage);
                    assert.isNull(yield* usage);

                    // The page does not need it any more.
                    const first = yield* Effect.forkChild(usage);
                    yield* settle;
                    yield* Fiber.interrupt(first);
                    assert.deepStrictEqual(log, ['ended']);

                    const last = yield* Effect.forkChild(usage);
                    yield* settle;
                    yield* (yield* JsonFiles).erase(providers.stop);
                    assert.deepStrictEqual(log, ['ended', 'ended']);
                    assert.isNull(yield* Fiber.join(last));
                    // It would make its folder again.
                    readings.push(Effect.succeed(left));
                    assert.isNull(yield* usage);
                    assert.strictEqual(readings.length, 1);
                })
            );
        })
    )
);
