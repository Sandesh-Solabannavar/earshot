import { AppError, type SettingsPatch, type SoundTest as Progress } from '@earshot/contracts';
import { assert, it } from '@effect/vitest';
import type * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Scheduler from 'effect/Scheduler';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import type { Editors } from '../editors/Editors.ts';
import { noEditors, noSummary, sentence, serve, silence, sound } from '../../test/speech.ts';
import { savedSessions, settle, storage, until, withFolder } from '../../test/storage.ts';
import { eraseAll } from '../handlers.ts';
import * as Providers from '../provider/Providers.ts';
import * as Session from '../session/Session.ts';
import type { Summary } from '../session/Summary.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import * as Settings from '../storage/Settings.ts';
import * as SoundTest from './SoundTest.ts';
import { SystemAudio } from './SystemAudio.ts';

/** Everything but the CLI, `parec` and the transcription service is the real thing. */
const setUp = Effect.fnUntraced(function* (settings: SettingsPatch = { audioMode: 'both' }) {
    const { url, requests, reply } = yield* serve;
    const seen: Progress[] = [];
    const asked: string[] = [];
    const counts = { recording: 0, recordings: 0 };
    let recorder = yield* Queue.unbounded<Uint8Array, AppError | Cause.Done>();
    const chunks = Stream.unwrap(
        Effect.gen(function* () {
            counts.recording++;
            counts.recordings++;
            recorder = yield* Queue.unbounded<Uint8Array, AppError | Cause.Done>();
            yield* Effect.addFinalizer(() => Effect.sync(() => void counts.recording--));
            return Stream.fromQueue(recorder);
        })
    );
    const provider = {
        ...({ id: 'claude', name: 'Fake', signInCommand: 'fake login', remembersInterrupted: true } as const),
        usage: () => Effect.succeed(null),
        check: Effect.succeed([]),
        open: () =>
            Effect.succeed({ ask: ({ text }: { text: string }) => (asked.push(text), Stream.make('An answer.')), interrupt: Effect.succeed(false) }),
    };
    return {
        requests,
        reply,
        seen,
        asked,
        counts,
        last: () => seen.at(-1)!,
        play: (...chunks: ReadonlyArray<Uint8Array>) => Effect.suspend(() => Effect.andThen(Queue.offerAll(recorder, chunks), settle)),
        failRecording: (message: string) => Effect.suspend(() => Effect.andThen(Queue.fail(recorder, new AppError({ message })), settle)),
        speak: (...chunks: ReadonlyArray<Uint8Array>) =>
            Effect.gen(function* () {
                const { micAudio } = yield* SoundTest.SoundTest;
                for (const chunk of chunks) yield* micAudio(chunk);
                yield* settle;
            }),
        /** Begins a test, and keeps what the page would see. */
        begin: Effect.gen(function* () {
            const { run } = yield* SoundTest.SoundTest;
            const running = yield* Effect.forkChild(Stream.runForEach(run, progress => Effect.sync(() => void seen.push(progress))));
            yield* until(() => seen.length > 0);
            return running;
        }),
        run: <A, E>(
            folder: string,
            test: Effect.Effect<
                A,
                E,
                Editors | SoundTest.SoundTest | Session.Session | Summary | Providers.Providers | Layer.Success<ReturnType<typeof storage>>
            >
        ) =>
            Effect.gen(function* () {
                const saved = yield* Settings.Settings;
                yield* saved.update({ transcriptionProvider: 'openai', ...settings });
                yield* saved.setKey('openai', 'secret-key');
                return yield* test;
            }).pipe(
                Effect.provide(
                    Layer.effect(SoundTest.SoundTest, SoundTest.make({ transcriptionUrl: url })).pipe(
                        Layer.provide(Layer.succeed(SystemAudio, { chunks })),
                        Layer.merge(noSummary),
                        Layer.provideMerge(Session.layer),
                        Layer.provideMerge(noEditors),
                        Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([provider]))),
                        Layer.provideMerge(storage(folder))
                    )
                )
            ),
    };
});

it.effect(
    'shows how loud each side is and what it said, ends as soon as both are understood, and saves nothing',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, begin, play, speak, reply, requests, seen, asked, counts, last } = yield* setUp({
                audioMode: 'both',
                customPrompt: 'I know Kubernetes.',
                hearNames: true,
            });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const running = yield* begin;
                    const nothing = { loudness: 0, hasSound: false, text: '', error: '' };
                    assert.deepStrictEqual(seen[0], { secondsLeft: 10, call: nothing, me: nothing });

                    yield* play(...sound(5000, 5));
                    yield* TestClock.adjust('1 second');
                    assert.closeTo(last().call!.loudness, 5000 / 32768, 0.001);
                    assert.deepStrictEqual([last().secondsLeft, last().call!.hasSound, last().me!.hasSound], [9, true, false]);

                    yield* play(...silence);
                    yield* reply(5000, 'Tell me about yourself.');
                    yield* speak(...sentence(3000));
                    // Nothing more of the call is sent once it is understood.
                    yield* play(...sentence(6000));
                    yield* reply(3000, 'One two three.');
                    yield* Fiber.join(running);
                    assert.deepStrictEqual([last().call!.text, last().me!.text], ['Tell me about yourself.', 'One two three.']);
                    assert.strictEqual(requests.length, 2);
                    assert.isFalse(requests.some(({ text }) => text.includes('Kubernetes')));
                    assert.strictEqual(counts.recording, 0);
                    assert.deepStrictEqual([asked, savedSessions(folder)], [[], []]);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'ends after 10 seconds, also when one side is silent, and then understands what is still being said',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, begin, play, speak, reply, requests, counts, last } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const running = yield* begin;
                    yield* play(...silence);
                    yield* speak(...sound(3000, 20));
                    yield* TestClock.adjust('9 seconds');
                    assert.strictEqual(requests.length, 0);
                    yield* TestClock.adjust('1 second');
                    assert.strictEqual(counts.recording, 0);
                    assert.strictEqual(last().secondsLeft, 0);
                    yield* reply(3000, 'and so on');
                    yield* Fiber.join(running);
                    assert.deepStrictEqual(last(), {
                        secondsLeft: 0,
                        call: { loudness: 0, hasSound: false, text: '', error: '' },
                        me: { loudness: 3000 / 32768, hasSound: true, text: 'and so on', error: '' },
                    });
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'goes on when no words were understood, and says why a side fails while the other one goes on',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, begin, play, speak, reply, seen, last, failRecording } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const running = yield* begin;
                    yield* play(...sound(5000, 5));
                    yield* failRecording('Install parec');
                    yield* speak(...sentence(3000));
                    yield* reply(3000, '');
                    yield* speak(...sentence(3001));
                    yield* reply(3001, 'bad key', 401);
                    yield* Fiber.join(running);
                    assert.deepStrictEqual([last().call!.error, last().call!.hasSound], ['Install parec', false]);
                    assert.deepStrictEqual([last().me!.error, last().me!.hasSound, last().me!.text], ['OpenAI rejected the API key', true, '']);

                    // The next one begins again.
                    seen.length = 0;
                    const next = yield* begin;
                    assert.deepStrictEqual([last().call!.error, last().me!.error, last().me!.hasSound], ['', '', false]);
                    yield* Fiber.interrupt(next);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect.each(['speaker_only', 'mic_only'] as const)('with "%s" it tests only that', audioMode =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, begin, play, speak, reply, last, counts } = yield* setUp({ audioMode });
            const isCall = audioMode === 'speaker_only';
            yield* run(
                folder,
                Effect.gen(function* () {
                    const running = yield* begin;
                    assert.strictEqual(counts.recording, isCall ? 1 : 0);
                    yield* speak(...sentence(3000));
                    if (isCall) yield* play(...sentence(5000));
                    yield* reply(isCall ? 5000 : 3000, 'Hello.');
                    yield* Fiber.join(running);
                    const { call, me } = last();
                    assert.deepStrictEqual([call?.text, me?.text], isCall ? ['Hello.', undefined] : [undefined, 'Hello.']);
                })
            );
        }).pipe(Effect.scoped)
    )()
);

it.effect(
    'stops everything when the page goes away or a session starts',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, begin, play, requests, counts, seen } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const left = yield* begin;
                    yield* play(...sentence(5000));
                    yield* until(() => requests.length === 1);
                    yield* Fiber.interrupt(left);
                    assert.strictEqual(counts.recording, 0);
                    yield* until(() => requests[0]!.isClosed);

                    seen.length = 0;
                    const running = yield* begin;
                    assert.strictEqual(counts.recording, 1);
                    yield* (yield* Session.Session).start;
                    yield* Fiber.join(running);
                    assert.strictEqual(counts.recording, 0);
                })
            );
        }).pipe(Effect.scoped)
    )
);

const REFUSED = 'All data is being deleted, so nothing can be saved or started any more.';

it.effect.each(['reads on', 'does not read on'])('when an erase is over, nothing is recorded or sent any more, also when the page %s', how =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, play, requests, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const soundTest = yield* SoundTest.SoundTest;
                    const read = () => (how === 'reads on' ? Effect.void : Effect.never);
                    const running = yield* Effect.forkChild(Stream.runForEach(soundTest.run, read));
                    yield* until(() => counts.recording === 1);
                    yield* play(...sentence(5000));
                    yield* until(() => requests.length === 1);

                    // The clock stands still, so no further progress is shown.
                    yield* eraseAll;
                    assert.strictEqual(counts.recording, 0);
                    yield* play(...sentence(6000));
                    yield* until(() => requests[0]!.isClosed);
                    assert.strictEqual(requests.length, 1);
                    if (how === 'reads on') assert.strictEqual((yield* Effect.flip(Fiber.join(running))).message, REFUSED);
                })
            );
        }).pipe(Effect.scoped)
    )()
);

it.effect(
    'an erase at any step of the beginning stops it, also when the erase fails later',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const soundTest = yield* SoundTest.SoundTest;
                    const { erase } = yield* JsonFiles;
                    let recorded = 0;
                    for (let steps = 0; steps < 150; steps++) {
                        const running = yield* Effect.forkChild(Effect.exit(Stream.runDrain(soundTest.run)));
                        yield* Effect.repeat(Effect.yieldNow, { times: steps });
                        recorded += counts.recording;
                        yield* Effect.flip(
                            erase(
                                Effect.gen(function* () {
                                    yield* soundTest.stop;
                                    assert.strictEqual(counts.recording, 0, `after ${steps} steps`);
                                    const { recordings } = counts;
                                    // It can still have been reading the settings.
                                    yield* Fiber.join(running);
                                    assert.strictEqual(counts.recordings, recordings, `after ${steps} steps`);
                                    return yield* Effect.fail('not deleted');
                                })
                            )
                        );
                    }
                    // Some of them had begun to record.
                    assert.isAbove(recorded, 0);
                })
            );
        }).pipe(Effect.scoped, Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
    )
);

it.effect(
    'says so when there is no key',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* (yield* Settings.Settings).setKey('openai', '');
                    const error = yield* Effect.flip(Stream.runDrain((yield* SoundTest.SoundTest).run));
                    assert.strictEqual(error.message, 'Listening needs an OpenAI key. Save one, then start again.');
                    assert.strictEqual(counts.recording, 0);
                })
            );
        }).pipe(Effect.scoped)
    )
);
