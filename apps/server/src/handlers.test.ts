import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppError } from '@earshot/contracts';
import { afterEach, assert, it } from '@effect/vitest';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Scheduler from 'effect/Scheduler';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { beforeEach, vi } from 'vitest';
import * as Editors from './editors/Editors.ts';
import * as Log from './log.ts';
import { noSoundTest } from '../test/speech.ts';
import { settle, storage, until, withFolder } from '../test/storage.ts';
import type { Provider } from './provider/Provider.ts';
import * as Providers from './provider/Providers.ts';
import * as Session from './session/Session.ts';
import * as Summary from './session/Summary.ts';
import type { SoundTest } from './speech/SoundTest.ts';
import * as History from './storage/History.ts';
import { JsonFiles } from './storage/jsonFile.ts';
import * as Settings from './storage/Settings.ts';

/** What the desktop is told. */
const told = vi.hoisted(() => {
    const messages: unknown[] = [];
    Object.assign(process, { parentPort: { postMessage: (message: unknown) => messages.push(message), on: () => {} } });
    return messages;
});
const { deletePastCalls, eraseAll } = await import('./handlers.ts');

beforeEach(() => void (told.length = 0));
afterEach(() => void vi.unstubAllEnvs());

const REFUSED = 'All data is being deleted, so nothing can be saved or started any more.';

/** Like the real ones, it makes its folder before it does anything. `check` and `close` run after that. */
const makeFake = (
    folder: string,
    options: { check?: Effect.Effect<void>; close?: Effect.Effect<void>; ask?: Stream.Stream<string> } = {}
): Provider => {
    const write = (name: string) =>
        Effect.sync(() => {
            mkdirSync(join(folder, 'providers', 'claude'), { recursive: true });
            writeFileSync(join(folder, 'providers', 'claude', name), '');
        });
    return {
        id: 'claude',
        name: 'Fake',
        usage: () => Effect.succeed(null),
        signInCommand: 'fake login',
        remembersInterrupted: true,
        signIn: write('signIn'),
        check: Effect.as(Effect.andThen(write('check'), options.check ?? Effect.void), []),
        open: () =>
            Effect.gen(function* () {
                yield* Effect.addFinalizer(() => options.close ?? Effect.void);
                yield* write('open');
                return { ask: () => options.ask ?? Stream.make('An answer.'), interrupt: Effect.succeed(true) };
            }),
    };
};

const withServer = <A, E>(
    folder: string,
    provider: Provider,
    test: Effect.Effect<
        A,
        E,
        Editors.Editors | Session.Session | Summary.Summary | Providers.Providers | SoundTest | Layer.Success<ReturnType<typeof storage>>
    >
) =>
    test.pipe(
        Effect.provide(
            Layer.mergeAll(Session.layer, Summary.layer, noSoundTest).pipe(
                Layer.provideMerge(Layer.effect(Editors.Editors, Editors.make({ port: 0 }))),
                Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([provider]))),
                // It writes in the same folder.
                Layer.provideMerge(Log.layer),
                Layer.provideMerge(storage(folder))
            )
        )
    );

const record = {
    ...{ sessionId: '1', createdAt: 1, lastUpdated: 1, profile: null, customPrompt: null, screenAnalysisHistory: [] },
    conversationHistory: [{ timestamp: 1, transcription: 'What is a process?', ai_response: 'A running program.' }],
};
type Services = Editors.Editors | History.History | Session.Session | Summary.Summary | Providers.Providers | Settings.Settings;
const WRITERS: [string, Effect.Effect<unknown, AppError, Services>][] = [
    ['settings.update', Effect.flatMap(Settings.Settings, settings => settings.update({ profile: 'exam' }))],
    ['settings.setKey', Effect.flatMap(Settings.Settings, settings => settings.setKey('openai', 'sk-made-up'))],
    ['settings.restoreDefaults', Effect.flatMap(Settings.Settings, settings => settings.restoreDefaults)],
    ['editors.pair', Effect.flatMap(Editors.Editors, editors => editors.pair)],
    ['editors.remove', Effect.flatMap(Editors.Editors, editors => editors.remove('1'))],
    ['providers.refresh', Effect.flatMap(Providers.Providers, providers => providers.refresh)],
    ['providers.signIn', Effect.flatMap(Providers.Providers, providers => providers.signIn('claude'))],
    ['history.save', Effect.flatMap(History.History, history => history.save(record))],
    ['history.summarize', Effect.flatMap(Summary.Summary, summary => summary.write('1'))],
    ['session.start', Effect.flatMap(Session.Session, session => session.start)],
];
const listOf = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
/** Real files are written in the meantime, if anything still writes. */
const aMoment = Effect.promise(() => new Promise(resolve => setTimeout(resolve, 50)));

/** Uses the files until the returned effect runs, so that everything else that needs them waits in order. */
const holdFiles = Effect.gen(function* () {
    const isFree = yield* Deferred.make<void>();
    yield* Effect.forkChild((yield* JsonFiles).exclusive(Deferred.await(isFree)));
    yield* settle;
    return Deferred.succeed(isFree, undefined);
});

it.effect.each(WRITERS)('%s cannot bring files back: before, during and after an erase', ([, write]) =>
    withFolder(folder =>
        withServer(
            folder,
            makeFake(folder),
            Effect.gen(function* () {
                yield* (yield* Providers.Providers).refresh;
                yield* (yield* Settings.Settings).setKey('openai', 'sk-made-up');

                const free = yield* holdFiles;
                // This one waits for its turn at the files when the erase begins.
                const before = yield* Effect.forkChild(Effect.exit(write));
                yield* settle;
                const erasing = yield* Effect.forkChild(eraseAll);
                yield* settle;
                const during = yield* Effect.forkChild(Effect.flip(write));
                yield* settle;
                assert.isUndefined(erasing.pollUnsafe());
                yield* free;
                yield* Fiber.join(erasing);
                yield* Fiber.join(before);
                assert.strictEqual((yield* Fiber.join(during)).message, REFUSED);
                assert.deepStrictEqual(listOf(folder), []);

                assert.strictEqual((yield* Effect.flip(write)).message, REFUSED);
                yield* aMoment;
                assert.deepStrictEqual(listOf(folder), []);
                assert.deepStrictEqual(told, [{ type: 'erased' }]);
            })
        )
    )()
);

it.effect(
    'an erase deletes the log, and nothing that happens later brings it back',
    withFolder(folder =>
        Effect.gen(function* () {
            yield* withServer(
                folder,
                makeFake(folder),
                Effect.gen(function* () {
                    const log = yield* Log.Log;
                    log({ event: 'pageBack' });
                    assert.include(listOf(folder), 'log');
                    yield* eraseAll;
                    log({ event: 'pageBack' });
                    assert.deepStrictEqual(listOf(folder), []);
                })
            );
            // The end of the app writes an entry too.
            assert.deepStrictEqual(listOf(folder), []);
        })
    )
);

it.effect(
    'looking at the history cannot bring files back: during and after an erase',
    withFolder(folder =>
        withServer(
            folder,
            makeFake(folder),
            Effect.gen(function* () {
                mkdirSync(join(folder, 'history'), { recursive: true });
                writeFileSync(join(folder, 'history', '1.json'), JSON.stringify(record));
                const history = yield* History.History;
                const free = yield* holdFiles;
                const during = yield* Effect.forkChild(Effect.flip(history.list));
                const erasing = yield* Effect.forkChild(eraseAll);
                yield* settle;
                yield* free;
                assert.strictEqual((yield* Fiber.join(during)).message, REFUSED);
                yield* Fiber.join(erasing);
                assert.deepStrictEqual(yield* history.list, []);
                assert.deepStrictEqual(listOf(folder), []);
            })
        )
    )
);

it.effect(
    'waits longer for a process that has to be killed than the 2 s until that, but not without end',
    withFolder(folder =>
        Effect.gen(function* () {
            const isGone = yield* Deferred.make<void>();
            // A stuck CLI can write until it is gone.
            const late = Effect.andThen(
                Effect.sleep('2100 millis'),
                Effect.sync(() => writeFileSync(join(folder, 'late'), ''))
            );
            const stuck = Effect.onInterrupt(Effect.never, () => late);
            yield* withServer(
                folder,
                makeFake(folder, { check: stuck, close: late }),
                Effect.gen(function* () {
                    yield* until(() => listOf(folder).length > 0);
                    yield* (yield* Session.Session).start;
                    const erasing = yield* Effect.forkChild(eraseAll);
                    yield* settle;
                    yield* TestClock.adjust('2099 millis');
                    yield* aMoment;
                    assert.notDeepEqual(listOf(folder), []);
                    yield* TestClock.adjust('1 millis');
                    yield* Fiber.join(erasing);
                    assert.deepStrictEqual(listOf(folder), []);
                })
            );
            yield* withServer(
                folder,
                makeFake(folder, { close: Deferred.await(isGone) }),
                Effect.gen(function* () {
                    yield* (yield* Session.Session).start;
                    const erasing = yield* Effect.forkChild(eraseAll);
                    yield* settle;
                    // The desktop waits 3 s, and the files still have to be deleted.
                    yield* TestClock.adjust('2500 millis');
                    yield* Fiber.join(erasing);
                    assert.deepStrictEqual(listOf(folder), []);
                    yield* Deferred.succeed(isGone, undefined);
                })
            );
        })
    )
);

it.effect.each([
    ['an erase', eraseAll],
    ['deleting all past calls', deletePastCalls],
] as const)('%s ends a summary that is being written, and nothing of it is left', ([, remove]) =>
    withFolder(folder => {
        const steps: string[] = [];
        const add = (step: string) => Effect.sync(() => void steps.push(step));
        return withServer(
            folder,
            makeFake(folder, { ask: Stream.unwrap(Effect.as(add('asked'), Stream.never)), close: add('closed') }),
            Effect.gen(function* () {
                yield* (yield* Providers.Providers).refresh;
                yield* (yield* History.History).save(record);
                const writing = yield* Effect.forkChild(Effect.flip((yield* Summary.Summary).write('1')));
                yield* until(() => steps.length === 1);
                yield* remove;
                assert.deepStrictEqual(steps, ['asked', 'closed']);
                assert.strictEqual((yield* Fiber.join(writing)).message, 'The summary was stopped.');
                assert.deepStrictEqual(yield* (yield* History.History).list, []);
                if (remove === eraseAll) assert.deepStrictEqual(listOf(folder), []);
            })
        );
    })()
);

it.effect(
    'after an erase that failed, everything works again',
    withFolder(folder =>
        withServer(
            folder,
            makeFake(folder),
            Effect.gen(function* () {
                yield* (yield* Providers.Providers).refresh;
                // An erase refuses a folder with the home folder in it.
                const home = join(folder, 'home');
                mkdirSync(home);
                for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
                assert.include((yield* Effect.flip(eraseAll)).message, 'nothing was deleted');
                assert.deepStrictEqual(told, []);
                for (const [, write] of WRITERS) yield* write;
                assert.include(listOf(folder), 'credentials.json');
            })
        )
    )
);

it.effect(
    'an erase that fails does not open the way for writing during another one, nor after it',
    withFolder(folder =>
        withServer(
            folder,
            makeFake(folder),
            Effect.gen(function* () {
                yield* (yield* Providers.Providers).refresh;
                const home = join(folder, 'home');
                mkdirSync(home);
                const free = yield* holdFiles;
                const erases = [yield* Effect.forkChild(Effect.exit(eraseAll)), yield* Effect.forkChild(eraseAll)] as const;
                yield* settle;
                for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
                yield* free;
                const failed = yield* Fiber.join(erases[0]);
                assert.strictEqual(failed._tag, 'Failure');
                vi.unstubAllEnvs();
                const settings = yield* Settings.Settings;
                assert.strictEqual((yield* Effect.flip(settings.update({ profile: 'exam' }))).message, REFUSED);
                yield* Fiber.await(erases[1]);
            })
        )
    )
);

it.effect(
    'an erase goes on when the page that asked for it goes away',
    withFolder(folder =>
        withServer(
            folder,
            makeFake(folder),
            Effect.gen(function* () {
                yield* (yield* Providers.Providers).refresh;
                const free = yield* holdFiles;
                const asking = yield* Effect.forkChild(eraseAll);
                yield* settle;
                yield* Fiber.interrupt(asking);
                yield* free;
                yield* until(() => told.length === 1);
                assert.deepStrictEqual(listOf(folder), []);
                assert.strictEqual((yield* Effect.flip((yield* Session.Session).start)).message, REFUSED);
            })
        )
    )
);

it.effect.each(WRITERS.slice(-3))(
    '%s leaves nothing behind wherever the erase cuts into it',
    ([, write]) =>
        Effect.gen(function* () {
            for (let steps = 0; steps < 60; steps++) {
                yield* Effect.promise(
                    withFolder(folder =>
                        withServer(
                            folder,
                            makeFake(folder),
                            Effect.gen(function* () {
                                yield* (yield* Providers.Providers).refresh;
                                // Lets the others run after every step. Effect does the same by itself after 2048 steps, at any place.
                                yield* Effect.forkChild(Effect.exit(Effect.provideService(write, Scheduler.MaxOpsBeforeYield, 1)));
                                yield* Effect.repeat(Effect.yieldNow, { times: steps });
                                yield* eraseAll;
                                yield* settle;
                                assert.deepStrictEqual(listOf(folder), [], `after ${steps} steps`);
                                const state = yield* Stream.runHead((yield* Session.Session).events);
                                assert.include(state, { _tag: 'Some' });
                                if (state._tag === 'Some' && state.value.type === 'snapshot') assert.strictEqual(state.value.state.status, 'idle');
                            })
                        )
                    )().pipe(effect => () => Effect.runPromise(effect))
                );
            }
        }),
    // On Windows each of the 60 erases starts two programs.
    60_000
);
