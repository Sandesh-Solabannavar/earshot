import { AppError, NO_NOTES, type SessionEvent, type SettingsPatch } from '@earshot/contracts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Scheduler from 'effect/Scheduler';
import * as Stream from 'effect/Stream';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import * as TestClock from 'effect/testing/TestClock';
import type { Editors } from '../editors/Editors.ts';
import { noEditors, noSoundTest, noSummary, sentence, serve, silence, sound } from '../../test/speech.ts';
import { settle, storage, until, withFolder } from '../../test/storage.ts';
import { eraseAll } from '../handlers.ts';
import * as Log from '../log.ts';
import type { Provider } from '../provider/Provider.ts';
import * as Providers from '../provider/Providers.ts';
import * as Session from '../session/Session.ts';
import * as History from '../storage/History.ts';
import * as Settings from '../storage/Settings.ts';
import * as Listener from './Listener.ts';
import * as LocalSpeech from './LocalSpeech.ts';
import type { Summary } from '../session/Summary.ts';
import type { SoundTest } from './SoundTest.ts';
import { SystemAudio } from './SystemAudio.ts';

/** Everything but the CLI, `parec` and the transcription service is the real thing. */
const setUp = Effect.fnUntraced(function* (
    options: { settings?: SettingsPatch; hasKey?: boolean; open?: Effect.Effect<void>; closeRecorder?: Effect.Effect<void> } = {}
) {
    const { url, requests, reply } = yield* serve;
    const asked: string[] = [];
    const counts = { opened: 0, recording: 0, recordings: 0 };
    const provider: Provider = {
        id: 'claude',
        name: 'Fake',
        usage: () => Effect.succeed(null),
        signInCommand: 'fake login',
        remembersInterrupted: true,
        check: Effect.succeed([]),
        open: () =>
            Effect.gen(function* () {
                counts.opened++;
                yield* options.open ?? Effect.void;
                return {
                    ask: ({ text }) => Stream.suspend(() => (asked.push(text), Stream.make('An answer.'))),
                    interrupt: Effect.succeed(false),
                };
            }),
    };
    let recorder = yield* Queue.unbounded<Uint8Array, AppError | Cause.Done>();
    const chunks = Stream.unwrap(
        Effect.gen(function* () {
            counts.recording++;
            counts.recordings++;
            recorder = yield* Queue.unbounded<Uint8Array, AppError | Cause.Done>();
            yield* Effect.addFinalizer(() => Effect.map(options.closeRecorder ?? Effect.void, () => void counts.recording--));
            return Stream.fromQueue(recorder);
        })
    );
    const play = (...chunks: ReadonlyArray<Uint8Array>) => Effect.suspend(() => Effect.andThen(Queue.offerAll(recorder, chunks), settle));
    return {
        requests,
        reply,
        asked,
        counts,
        play,
        /** Ends the recording with a reason. */
        failRecording: (message: string) => Effect.suspend(() => Effect.andThen(Queue.fail(recorder, new AppError({ message })), settle)),
        /** An exception nobody expects. */
        dieRecording: Effect.suspend(() => Effect.andThen(Queue.failCause(recorder, Cause.die(new Error('a private detail'))), settle)),
        run: <A, E>(
            folder: string,
            test: Effect.Effect<
                A,
                E,
                Editors | Listener.Listener | Session.Session | Providers.Providers | SoundTest | Summary | Layer.Success<ReturnType<typeof storage>>
            >,
            localSpeech?: LocalSpeech.LocalSpeech['Service'],
            log: typeof Log.layer | Layer.Layer<never> = Layer.empty
        ) =>
            Effect.gen(function* () {
                const settings = yield* Settings.Settings;
                yield* settings.update({ audioMode: 'speaker_only', transcriptionProvider: 'openai', ...options.settings });
                if (options.hasKey !== false) yield* settings.setKey('openai', 'secret-key');
                return yield* test;
            }).pipe(
                Effect.provide(
                    Layer.effect(Listener.Listener, Listener.make({ transcriptionUrl: url })).pipe(
                        Layer.provide(Layer.succeed(SystemAudio, { chunks })),
                        localSpeech ? Layer.provide(Layer.succeed(LocalSpeech.LocalSpeech, localSpeech)) : layer => layer,
                        Layer.merge(Layer.mergeAll(noSoundTest, noSummary)),
                        Layer.provideMerge(Session.layer),
                        Layer.provideMerge(noEditors),
                        Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([provider]))),
                        Layer.provideMerge(log),
                        Layer.provideMerge(storage(folder))
                    )
                )
            ),
        /** Starts a session in which the call can be heard. */
        start: Effect.gen(function* () {
            const { start } = yield* Listener.Listener;
            const count = counts.recordings;
            const starting = yield* Effect.forkChild(start);
            yield* until(() => counts.recordings === count + 1);
            yield* play(silence[0]!);
            yield* Fiber.join(starting);
        }),
    };
});

const currentState = Effect.gen(function* () {
    const first = yield* Stream.runHead((yield* Session.Session).events);
    return first._tag === 'Some' && first.value.type === 'snapshot' ? first.value.state : assert.fail('no snapshot');
});
const stop = Effect.flatMap(Session.Session, session => session.stop);
/** Shows an error only in what follows, as a page would. */
const follow = Effect.gen(function* () {
    const errors: string[] = [];
    const add = (event: SessionEvent) =>
        Effect.sync(() => {
            const { message, isError } = event.type === 'snapshot' ? event.state : event.type === 'status' ? event : { message: '', isError: false };
            if (isError) errors.push(message);
        });
    yield* Effect.forkChild(Stream.runForEach((yield* Session.Session).events, add));
    yield* settle;
    return errors;
});
/** Lets the other fibers run after every step. */
const inSmallSteps = Effect.provideService(Scheduler.MaxOpsBeforeYield, 1);

it.effect(
    'system speech becomes a question',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sentence());
                    yield* reply(5000, 'What is a closure?');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['What is a closure?']);
                    assert.strictEqual(requests[0]!.auth, 'Bearer secret-key');

                    // Silence or invented words: nothing is asked.
                    yield* play(...sentence(5001), ...sentence(5002));
                    yield* reply(5001, '');
                    yield* reply(5002, 'And a promise?');
                    yield* until(() => asked.length === 2);
                    assert.deepStrictEqual(asked, ['What is a closure?', 'And a promise?']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'the log of a call holds its times and results, and no word of it',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked, failRecording } = yield* setUp({
                settings: { audioMode: 'both', customPrompt: 'My name is Quillfeather.' },
            });
            const path = join(folder, 'log', 'new.jsonl');
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sentence());
                    yield* TestClock.adjust('300 millis');
                    yield* reply(5000, 'What is a marmalade?');
                    yield* until(() => asked.length === 1);
                    yield* play(...sentence(5001));
                    yield* reply(5001, 'Bad key zeppelin', 401);
                    yield* until(() => readFileSync(path, 'utf8').includes('"key"'));
                    yield* TestClock.adjust('1 minute');
                    yield* failRecording('The recorder of Quillfeather broke');
                    yield* (yield* Session.Session).stop;
                }),
                undefined,
                Log.layer
            );
            const text = readFileSync(path, 'utf8');
            for (const word of ['Quillfeather', 'marmalade', 'zeppelin', 'An answer', 'secret-key', 'recorder']) assert.notInclude(text, word);
            const entries = text
                .trim()
                .split('\n')
                .map(line => JSON.parse(line) as Record<string, unknown>);
            const heard = { event: 'sentence', isOwn: false };
            assert.containSubset(entries, [
                { event: 'callStart', provider: 'claude', transcriptionProvider: 'openai', audioMode: 'both', isFallback: false },
                { ...heard, textMs: 300, waitMs: 300, result: 'text' },
                { event: 'answer', kind: 'question', isManual: false, result: 'answered' },
                { ...heard, result: 'key' },
                { event: 'soundFailed', hasBegun: true },
                { event: 'callEnd', ms: 60_300, answers: 1, isError: false },
                { event: 'end' },
            ]);
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'names from the notes go to the service only while the setting is on, from the next session on',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, requests } = yield* setUp({
                settings: {
                    customPrompt: 'I run Kafka at work.',
                    notes: { ...NO_NOTES, interview: 'We meet Zerodha today.', sales: 'We sell Grafana now.' },
                },
            });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { update } = yield* Settings.Settings;
                    yield* start;
                    yield* update({ hearNames: true });
                    yield* play(...sentence());
                    yield* until(() => requests.length === 1);
                    yield* stop;
                    yield* start;
                    yield* play(...sentence());
                    yield* until(() => requests.length === 2);
                    assert.deepStrictEqual(
                        requests.map(({ text }) => ['Kafka', 'Zerodha', 'Grafana'].filter(name => text.includes(name))),
                        // Only from the notes for this kind of call.
                        [[], ['Kafka', 'Zerodha']]
                    );
                    assert.notInclude(requests[1]!.text, 'at work');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'transcripts are used in the order spoken, also when the second returns first',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sentence(5001), ...sentence(5002), ...sentence(5003), ...sentence(5004), ...sentence(5005));
                    yield* until(() => requests.length === 4);
                    yield* reply(5002, 'two');
                    yield* reply(5003, 'three');
                    yield* settle;
                    // The fifth one waits, because four are on their way until the first one is used.
                    assert.lengthOf(requests, 4);
                    assert.deepStrictEqual(asked, []);
                    yield* reply(5001, 'one');
                    yield* until(() => asked.join().includes('three'));
                    yield* reply(5005, 'five');
                    yield* reply(5004, 'four');
                    yield* until(() => asked.join().includes('five'));
                    // The session joins what comes while an answer is still running.
                    assert.deepStrictEqual(asked.join('\n').split(/\s+/), ['one', 'two', 'three', 'four', 'five']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'in "both" mode microphone words are own words, in "mic_only" they are questions',
    withFolder(folder =>
        Effect.gen(function* () {
            const both = yield* setUp({ settings: { audioMode: 'both' } });
            yield* both.run(
                folder,
                Effect.gen(function* () {
                    yield* both.start;
                    const { micAudio } = yield* Listener.Listener;
                    yield* Effect.forEach(sentence(5001), micAudio);
                    yield* both.reply(5001, 'I think so.');
                    yield* settle;
                    assert.deepStrictEqual(both.asked, []);
                    yield* both.play(...sentence(5002));
                    yield* both.reply(5002, 'Why?');
                    yield* until(() => both.asked.length === 1);
                    assert.deepStrictEqual(both.asked, ['[I said]: I think so.\n\nWhy?']);
                })
            );

            const micOnly = yield* setUp({ settings: { audioMode: 'mic_only' } });
            yield* micOnly.run(
                folder,
                Effect.gen(function* () {
                    const { start, micAudio } = yield* Listener.Listener;
                    yield* start;
                    yield* Effect.forEach(sentence(5001), micAudio);
                    yield* micOnly.reply(5001, 'What is a closure?');
                    yield* until(() => micOnly.asked.length === 1);
                    assert.deepStrictEqual(micOnly.asked, ['What is a closure?']);
                    assert.strictEqual(micOnly.counts.recordings, 0);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect.each([
    ['both', 'everything'],
    ['both', 'asked'],
    ['mic_only', 'questions'],
] as const)('with "%s" and "%s", all that is heard is kept with who said it and when', ([audioMode, answerTo]) =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply } = yield* setUp({ settings: { audioMode, answerTo, fullText: true } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const listener = yield* Listener.Listener;
                    yield* audioMode === 'mic_only' ? listener.start : start;
                    yield* Effect.forEach(sentence(5001), listener.micAudio);
                    yield* TestClock.adjust('2 seconds');
                    yield* audioMode === 'mic_only' ? Effect.forEach(sentence(5002), listener.micAudio) : play(...sentence(5002));
                    yield* TestClock.adjust('2 seconds');
                    yield* Effect.forEach(sentence(5003), listener.micAudio);
                    // Not in the order it was said. Silence is no sentence.
                    yield* reply(5002, 'We have one.');
                    yield* reply(5003, '');
                    yield* reply(5001, 'I think so.');
                    yield* settle;
                    yield* stop;
                    const history = yield* History.History;
                    const [call] = yield* history.list;
                    assert.deepStrictEqual((yield* history.get(call!.id)).fullText, [
                        { timestamp: 0, isOwn: true, text: 'I think so.' },
                        { timestamp: 2000, isOwn: audioMode === 'mic_only', text: 'We have one.' },
                    ]);
                })
            );
        }).pipe(Effect.scoped)
    )()
);

/** As the hotkey does it. */
const answerNow = Effect.flatMap(Listener.Listener, listener => Effect.andThen(listener.answerNow, settle));

it.effect(
    'answers only when it is asked to, and waits for the sentence that is still being said',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    // Without a session it does nothing.
                    yield* answerNow;
                    yield* start;
                    yield* play(...sentence(5001));
                    yield* reply(5001, 'We use Kafka.');
                    yield* settle;
                    assert.deepStrictEqual(asked, []);

                    // No pause yet.
                    yield* play(...sound(5002, 5));
                    yield* answerNow;
                    // Said after the request, so it is for the next one.
                    yield* play(...silence, ...sentence(5003));
                    yield* until(() => requests.length === 3);
                    yield* reply(5003, 'Hello?');
                    yield* settle;
                    assert.deepStrictEqual(asked, []);
                    yield* reply(5002, 'Do you know it?');
                    yield* until(() => asked.length === 1);
                    yield* settle;
                    assert.deepStrictEqual(asked, ['We use Kafka.\nDo you know it?']);

                    yield* answerNow;
                    yield* until(() => asked.length === 2);
                    assert.strictEqual(asked[1], 'Hello?');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'can answer only questions: the rest goes along with the next one, or is asked on request',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { audioMode: 'both', answerTo: 'questions' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const { micAudio } = yield* Listener.Listener;
                    const hear = Effect.fnUntraced(function* (level: number, text: string, isOwn = false) {
                        const before = requests.length;
                        yield* isOwn ? Effect.forEach(sentence(level), micAudio) : play(...sentence(level));
                        yield* until(() => requests.length === before + 1);
                        yield* reply(level, text);
                        yield* settle;
                    });
                    yield* hear(5001, 'We use Kafka.');
                    // The user asks the others, not the app.
                    yield* hear(5002, 'Since when?', true);
                    assert.deepStrictEqual(asked, []);
                    yield* hear(5003, 'Do you know it? Take your time.');
                    assert.deepStrictEqual(asked, ['[Heard]: We use Kafka.\n[I said]: Since when?\n\nDo you know it? Take your time.']);

                    // Other languages have marks of their own.
                    yield* hear(5004, '你会用吗？');
                    yield* hear(5005, 'هل تعرفه؟');
                    // Whisper leaves the mark out here.
                    yield* hear(5008, 'これが読めますか');
                    yield* hear(5009, '可以用这个卡吗。');
                    assert.lengthOf(asked, 5);

                    yield* hear(5006, 'We are twelve people.');
                    assert.lengthOf(asked, 5);
                    yield* answerNow;
                    yield* until(() => asked.length === 6);
                    assert.strictEqual(asked[5], 'We are twelve people.');

                    // The words of a question, but in the middle or in a plain sentence.
                    yield* hear(5010, 'はい、読めます。');
                    yield* hear(5011, '你吃了嗎');
                    yield* until(() => asked.length === 7);
                    assert.strictEqual(asked[6], '[Heard]: はい、読めます。\n\n你吃了嗎');

                    // No pause yet. It is a question itself, so the request finds nothing more.
                    yield* play(...sound(5007, 5));
                    yield* answerNow;
                    yield* reply(5007, 'Can you start now?');
                    yield* until(() => asked.length === 8);
                    yield* settle;
                    assert.deepStrictEqual(asked.slice(7), ['Can you start now?']);

                    // The recap does not get lost when that is a question.
                    yield* play(...sentence(5012));
                    yield* (yield* Listener.Listener).recap;
                    yield* until(() => asked.length === 9);
                    assert.include(asked[8], 'recap of the call');
                    yield* reply(5012, 'What about June?');
                    yield* until(() => asked.length === 10);
                    assert.strictEqual(asked[9], 'What about June?');

                    // A request without a question mark.
                    yield* hear(5013, 'Tell me about yourself.');
                    assert.deepStrictEqual(asked.slice(10), ['Tell me about yourself.']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

/** Too short for the end of a question. */
const shortPause = sound(0, 9);

it.effect.each(['everything', 'questions'] as const)('with "%s", a question with a short pause in it is asked once and whole', answerTo =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp({ settings: { answerTo, fullText: true } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sound(5001, 5), ...shortPause);
                    yield* reply(5001, 'How would you design a system?');
                    yield* settle;
                    // Nobody knows yet whether more follows.
                    assert.deepStrictEqual(asked, []);
                    yield* play(...sound(5002, 5), ...shortPause, ...sentence(5003));
                    yield* reply(5003, 'Take your time.');
                    yield* reply(5002, 'That handles 10,000 orders per second.');
                    yield* until(() => asked.length === 1);
                    yield* settle;
                    assert.deepStrictEqual(asked, ['How would you design a system? That handles 10,000 orders per second. Take your time.']);

                    // What follows after a real pause is a question of its own.
                    yield* play(...sentence(5004));
                    yield* reply(5004, 'Why?');
                    yield* until(() => asked.length === 2);
                    assert.strictEqual(asked[1], 'Why?');
                    yield* settle;
                    yield* stop;
                    const history = yield* History.History;
                    const [call] = yield* history.list;
                    assert.deepStrictEqual(
                        (yield* history.get(call!.id)).fullText?.map(({ text }) => text),
                        ['How would you design a system?', 'That handles 10,000 orders per second.', 'Take your time.', 'Why?']
                    );
                })
            );
        }).pipe(Effect.scoped)
    )()
);

it.effect(
    'a question that waits for its rest is asked too when nothing usable follows, or no sound at all',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp({ settings: { answerTo: 'questions' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    // A cough.
                    yield* play(...sound(5001, 5), ...shortPause, ...sentence(5002));
                    yield* reply(5001, 'One?');
                    yield* reply(5002, '');
                    yield* until(() => asked.length === 1);

                    const errors = yield* follow;
                    yield* play(...sound(5003, 5), ...shortPause, ...sentence(5004));
                    yield* reply(5003, 'Two?');
                    yield* reply(5004, 'wrong', 401);
                    yield* until(() => asked.length === 2);
                    yield* until(() => errors.length > 0);
                    assert.strictEqual(errors[0], 'OpenAI rejected the API key');

                    // The user does not want to wait.
                    yield* play(...sound(5005, 5), ...shortPause);
                    yield* answerNow;
                    yield* reply(5005, 'Three?');
                    yield* until(() => asked.length === 3);

                    // The sound breaks off.
                    yield* play(...sound(5006, 5), ...shortPause);
                    yield* reply(5006, 'Four?');
                    yield* settle;
                    assert.lengthOf(asked, 3);
                    yield* TestClock.adjust('2 seconds');
                    yield* until(() => asked.length === 4);
                    assert.deepStrictEqual(asked, ['One?', 'Two?', 'Three?', 'Four?']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a question does not wait for ever while the others go on talking',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp({ settings: { answerTo: 'questions' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sound(5001, 5), ...shortPause, ...sound(5002, 5));
                    yield* reply(5001, 'Why?');
                    yield* settle;
                    yield* TestClock.adjust('10 seconds');
                    yield* play(...shortPause, ...sound(5003, 5));
                    yield* reply(5002, 'We had that once.');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['Why? We had that once.']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a recap waits for the sentence that is still being said, which stays for the next answer',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    // No pause yet.
                    yield* play(...sound(5001, 5));
                    yield* Effect.forkChild((yield* Listener.Listener).recap);
                    yield* until(() => requests.length === 1);
                    // Longer than a typed question waits.
                    yield* TestClock.adjust('4 seconds');
                    yield* settle;
                    assert.deepStrictEqual(asked, []);
                    yield* reply(5001, 'When can you start?');
                    yield* until(() => asked.length === 1);
                    assert.include(asked[0], '[Heard]: When can you start?');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a request holds what both sides said before it, in that order, and nothing from after it',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { audioMode: 'both', answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const { micAudio } = yield* Listener.Listener;
                    yield* play(...sentence(5001));
                    // No pause yet.
                    yield* Effect.forEach(sound(5002, 5), micAudio);
                    yield* answerNow;
                    yield* Effect.forEach([...silence, ...sentence(5003)], micAudio);
                    yield* until(() => requests.length === 3);
                    // The other way round.
                    yield* reply(5003, 'After it.');
                    yield* reply(5002, 'Hm.');
                    yield* settle;
                    assert.deepStrictEqual(asked, []);
                    yield* reply(5001, 'Why?');
                    yield* until(() => asked.length === 1);
                    yield* settle;
                    assert.deepStrictEqual(asked, ['Why?\n[I said]: Hm.']);

                    yield* play(...sentence(5004));
                    yield* answerNow;
                    yield* reply(5004, 'And then?');
                    yield* until(() => asked.length === 2);
                    assert.strictEqual(asked[1], '[I said]: After it.\nAnd then?');
                })
            );
        }).pipe(Effect.scoped)
    )
);

const ask = (text: string) => Effect.flatMap(Listener.Listener, listener => listener.ask({ text, source: 'screen' }));

it.effect(
    'a typed question or a screenshot waits for what was said before it, but not longer than 3 seconds',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp({ settings: { answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    assert.strictEqual((yield* Effect.flip(ask('Too early'))).message, 'No session is running.');
                    yield* start;
                    yield* play(...sentence(5001), ...sound(5002, 5));
                    const asking = yield* Effect.forkChild(ask('Explain that.'));
                    yield* reply(5001, 'We use Kafka.');
                    yield* settle;
                    assert.deepStrictEqual(asked, []);
                    yield* reply(5002, 'It is slow.');
                    yield* Fiber.join(asking);
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['[Heard]: We use Kafka.\n[Heard]: It is slow.\n\nExplain that.']);

                    yield* play(...sentence(5003));
                    const late = yield* Effect.forkChild(ask('And this?'));
                    yield* settle;
                    yield* TestClock.adjust('2900 millis');
                    yield* settle;
                    assert.lengthOf(asked, 1);
                    yield* TestClock.adjust('100 millis');
                    yield* Fiber.join(late);
                    yield* until(() => asked.length === 2);
                    assert.strictEqual(asked[1], 'And this?');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a question that still waits when its session ends is dropped, without an error and not in the next session',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, requests, asked } = yield* setUp({ settings: { answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sentence());
                    yield* until(() => requests.length === 1);
                    const asking = yield* Effect.forkChild(ask('Explain that.'));
                    yield* settle;
                    yield* stop;
                    yield* start;
                    yield* Fiber.join(asking);
                    yield* settle;
                    assert.deepStrictEqual(asked, []);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect.each(['speaker_only', 'mic_only', 'both'] as const)('with "%s", what is said after a typed question is not in it', audioMode =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { audioMode, answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const listener = yield* Listener.Listener;
                    yield* audioMode === 'mic_only' ? listener.start : start;
                    const say = (chunks: ReadonlyArray<Uint8Array>) =>
                        audioMode === 'mic_only' ? Effect.forEach(chunks, listener.micAudio) : play(...chunks);
                    yield* say(sentence(5001));
                    yield* until(() => requests.length === 1);
                    const asking = yield* Effect.forkChild(ask('Explain that.'));
                    yield* settle;
                    yield* say(sentence(5002));
                    yield* until(() => requests.length === 2);
                    yield* reply(5002, 'After it.');
                    yield* reply(5001, 'We use Kafka.');
                    yield* Fiber.join(asking);
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['[Heard]: We use Kafka.\n\nExplain that.']);
                })
            );
        }).pipe(Effect.scoped, inSmallSteps)
    )()
);

it.effect.each([
    [5001, 5002, 'One.\n[I said]: Two.'],
    [5002, 5001, '[I said]: One.\nTwo.'],
] as const)('when both sides are still talking, the one who began first comes first (%s)', ([call, me, expected]) =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp({ settings: { audioMode: 'both', answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const { micAudio } = yield* Listener.Listener;
                    // Both are cut at the same moment, so the longer one began first.
                    yield* play(...sound(call, call === 5001 ? 8 : 5));
                    yield* Effect.forEach(sound(me, me === 5001 ? 8 : 5), micAudio);
                    yield* answerNow;
                    yield* reply(5001, 'One.');
                    yield* reply(5002, 'Two.');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, [expected]);
                })
            );
        }).pipe(Effect.scoped)
    )()
);

it.effect(
    'when too many sentences wait, the oldest are dropped, but never the request for an answer',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { answerTo: 'asked' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const first = [5001, 5002, 5003, 5004];
                    yield* play(...first.flatMap(sentence));
                    yield* until(() => requests.length === 4);
                    yield* answerNow;
                    for (let index = 1; index <= 18; index++) yield* play(...sentence(6000 + index));
                    for (const loudness of first) yield* reply(loudness, `${loudness}`);
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['5001\n5002\n5003\n5004']);
                    yield* until(() => requests.length === 8);
                    // 16 of the 18 are left. These four are sent together, so any of them can arrive first.
                    const next = requests.slice(4).map(({ samples }) => samples.find(sample => sample > 6000));
                    assert.sameMembers(next, [6003, 6004, 6005, 6006]);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'when everything is answered, asking only saves the wait for the pause',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* answerNow;
                    assert.strictEqual((yield* currentState).message, 'Listening...');
                    yield* play(...sound(5000, 5));
                    yield* answerNow;
                    yield* reply(5000, 'Why?');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['Why?']);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'shows whether the sound that questions come from is heard',
    withFolder(folder =>
        Effect.gen(function* () {
            const loud = sound(5000, 5);
            const heard = Effect.map(currentState, state => state.sound);
            const both = yield* setUp({ settings: { audioMode: 'both' } });
            yield* both.run(
                folder,
                Effect.gen(function* () {
                    yield* both.start;
                    assert.isNull(yield* heard);
                    // It would hide that the call is silent.
                    const { micAudio } = yield* Listener.Listener;
                    yield* micAudio(Buffer.concat(loud));
                    yield* settle;
                    assert.isNull(yield* heard);

                    yield* both.play(...loud);
                    assert.isTrue(yield* heard);
                    yield* both.play(...silence, silence[0]!);
                    assert.isFalse(yield* heard);

                    // The sound can also break off in the middle of a sentence.
                    yield* both.play(...loud);
                    assert.isTrue(yield* heard);
                    yield* TestClock.adjust('1 second');
                    yield* settle;
                    assert.isFalse(yield* heard);
                    yield* stop;

                    yield* (yield* Settings.Settings).update({ audioMode: 'mic_only' });
                    const { start } = yield* Listener.Listener;
                    yield* start;
                    yield* micAudio(Buffer.concat(loud));
                    yield* settle;
                    assert.isTrue(yield* heard);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'system audio and microphone never mix',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests } = yield* setUp({ settings: { audioMode: 'both' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const { micAudio } = yield* Listener.Listener;
                    const own = sentence(-3000);
                    for (const [index, chunk] of sentence(5000).entries()) {
                        yield* play(chunk);
                        yield* micAudio(own[index]!);
                    }
                    yield* until(() => requests.length === 2);
                    assert.deepStrictEqual(requests.map(({ samples }) => [...new Set(samples)].sort((a, b) => a - b).join()).sort(), [
                        '-3000,0',
                        '0,5000',
                    ]);
                    yield* reply(5000, '');
                    yield* reply(-3000, '');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'microphone audio of any size keeps its samples and its pauses',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, requests, reply } = yield* setUp({ settings: { audioMode: 'mic_only' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { start, micAudio } = yield* Listener.Listener;
                    yield* start;
                    // The half sample at the end of a message must not shift the next message by one byte.
                    yield* micAudio(new Uint8Array([...sound(5000, 1)[0]!, 7]));
                    yield* micAudio(new Uint8Array(1));
                    yield* micAudio(new Uint8Array(0));
                    yield* micAudio(Buffer.concat([...sound(5000, 4), ...sound(0, 5)]));
                    assert.lengthOf(requests, 0);
                    yield* micAudio(Buffer.concat(sound(0, 2)));
                    yield* until(() => requests.length === 1);
                    // 1.2 s at 16 kHz.
                    assert.lengthOf(requests[0]!.samples, 19_200);
                    assert.deepStrictEqual([...new Set(requests[0]!.samples)], [5000, 0]);
                    yield* reply(5000, '');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a transcription error is reported and the next sentence still works',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, asked } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    const errors = yield* follow;
                    yield* play(...sentence(5001));
                    yield* reply(5001, 'wrong', 401);
                    yield* until(() => errors.length === 1);
                    assert.deepStrictEqual(errors, ['OpenAI rejected the API key']);
                    assert.strictEqual((yield* currentState).status, 'listening');
                    yield* play(...sentence(5002));
                    yield* reply(5002, 'Why?');
                    yield* until(() => asked.length === 1);
                    assert.isFalse((yield* currentState).isError);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a missing key stops the session from starting, naming the provider',
    withFolder(folder =>
        Effect.gen(function* () {
            for (const audioMode of ['speaker_only', 'mic_only', 'both'] as const) {
                const { run, counts } = yield* setUp({ hasKey: false, settings: { audioMode } });
                yield* run(
                    folder,
                    Effect.gen(function* () {
                        const { start } = yield* Listener.Listener;
                        assert.strictEqual((yield* Effect.flip(start)).message, 'Listening needs an OpenAI key. Save one, then start again.');
                        yield* (yield* Settings.Settings).update({ transcriptionProvider: 'groq' });
                        assert.strictEqual((yield* Effect.flip(start)).message, 'Listening needs a Groq key. Save one, then start again.');
                        yield* (yield* Settings.Settings).update({ transcriptionProvider: 'openai' });
                        assert.strictEqual((yield* currentState).status, 'idle');
                        assert.deepStrictEqual(counts, { opened: 0, recording: 0, recordings: 0 });
                    })
                );
            }
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'speech is turned into text on this computer, without a key',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, asked, requests } = yield* setUp({
                hasKey: false,
                settings: { transcriptionProvider: 'local', language: 'de-DE', useGraphicsCard: false },
            });
            const used: string[] = [];
            const localSpeech = LocalSpeech.LocalSpeech.of({
                ...(yield* LocalSpeech.LocalSpeech.pipe(Effect.provide(storage(folder)))),
                check: language => Effect.sync(() => void used.push(`check ${language}`)),
                open: (language, useGraphicsCard) =>
                    Effect.acquireRelease(
                        Effect.sync(() => {
                            used.push(`open ${language}, graphics card ${useGraphicsCard}`);
                            return pcm => Effect.succeed(`Heard ${new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).includes(5001)}`);
                        }),
                        () => Effect.sync(() => void used.push('closed'))
                    ),
            });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* play(...sentence(5001));
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['Heard true']);
                    yield* stop;
                    yield* until(() => used.length === 3);
                    assert.deepStrictEqual(used, ['check de-DE', 'open de-DE, graphics card false', 'closed']);
                    assert.lengthOf(requests, 0);
                }),
                localSpeech
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'without the speech model a session does not start, and nothing goes to another service',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, counts } = yield* setUp({ settings: { transcriptionProvider: 'local' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { start } = yield* Listener.Listener;
                    assert.strictEqual(
                        (yield* Effect.flip(start)).message,
                        'Listening needs the speech model. Download it in Settings, then start again.'
                    );
                    yield* (yield* Settings.Settings).update({ language: 'hi-IN' });
                    assert.include((yield* Effect.flip(start)).message, 'does not work on this computer');
                    assert.deepStrictEqual(counts, { opened: 0, recording: 0, recordings: 0 });
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a key that is removed while the provider opens ends the start as well',
    withFolder(folder =>
        Effect.gen(function* () {
            const canOpen = Deferred.makeUnsafe<void>();
            const { run, counts } = yield* setUp({ open: Deferred.await(canOpen) });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild(Effect.flip((yield* Listener.Listener).start));
                    yield* until(() => counts.opened === 1);
                    yield* (yield* Settings.Settings).setKey('openai', '');
                    yield* Deferred.succeed(canOpen, undefined);
                    assert.include((yield* Fiber.join(starting)).message, 'an OpenAI key');
                    assert.strictEqual((yield* currentState).status, 'idle');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a transcript that arrives after the session ended is dropped',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, play, reply, requests, asked } = yield* setUp({ settings: { audioMode: 'both' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { micAudio } = yield* Listener.Listener;
                    yield* start;
                    yield* play(...sentence(5001));
                    yield* Effect.forEach(sentence(5002), micAudio);
                    yield* until(() => requests.length === 2);
                    yield* stop;
                    yield* until(() => requests.every(({ isClosed }) => isClosed));

                    yield* start;
                    const errors = yield* follow;
                    yield* play(...sentence(5003));
                    yield* reply(5003, 'Why?');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['Why?']);
                    assert.deepStrictEqual(errors, []);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'while the old recorder is slow to end, the next session gets nothing of the one before and no second recorder',
    withFolder(folder =>
        Effect.gen(function* () {
            const hasEnded = Deferred.makeUnsafe<void>();
            const { run, start, play, requests, asked, counts, reply } = yield* setUp({
                settings: { audioMode: 'both' },
                closeRecorder: Deferred.await(hasEnded),
            });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { start: startAgain, micAudio } = yield* Listener.Listener;
                    yield* start;
                    yield* play(...sentence(5001));
                    yield* Effect.forEach(sentence(5002), micAudio);
                    yield* until(() => requests.length === 2);
                    yield* stop;
                    const starting = yield* Effect.forkChild(startAgain);
                    yield* until(() => counts.opened === 2);
                    // The transcriptions do not wait for the recorder.
                    yield* until(() => requests.every(({ isClosed }) => isClosed));
                    yield* settle;
                    assert.strictEqual((yield* currentState).status, 'listening');
                    assert.isUndefined(starting.pollUnsafe());
                    assert.deepStrictEqual(counts, { opened: 2, recording: 1, recordings: 1 });

                    yield* Deferred.succeed(hasEnded, undefined);
                    yield* until(() => counts.recordings === 2);
                    yield* play(...sentence(5003));
                    yield* Fiber.join(starting);
                    yield* reply(5003, 'Why?');
                    yield* until(() => asked.length === 1);
                    assert.deepStrictEqual(asked, ['Why?']);
                    assert.strictEqual(counts.recording, 1);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'ending the session ends parec',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, counts, asked, requests } = yield* setUp({ settings: { audioMode: 'both' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { micAudio } = yield* Listener.Listener;
                    yield* start;
                    assert.strictEqual(counts.recording, 1);
                    yield* stop;
                    yield* settle;
                    assert.strictEqual(counts.recording, 0);
                    // Nobody listens to the microphone any more.
                    yield* Effect.forEach(sentence(), micAudio);
                    yield* settle;
                    assert.lengthOf(requests, 0);
                    assert.deepStrictEqual(asked, []);

                    yield* start;
                })
            );
            // The end of the server does the same.
            assert.strictEqual(counts.recording, 0);

            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    assert.strictEqual(counts.recording, 1);
                    yield* eraseAll;
                    assert.strictEqual(counts.recording, 0);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a start without sound ends the session and gives the reason',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, failRecording, start, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild(Effect.flip((yield* Listener.Listener).start));
                    yield* until(() => counts.recordings === 1);
                    yield* settle;
                    assert.isUndefined(starting.pollUnsafe());
                    yield* failRecording('no sound');
                    assert.strictEqual((yield* Fiber.join(starting)).message, 'no sound');
                    assert.strictEqual((yield* currentState).status, 'idle');
                    // The page shows the reason of the call, and it must not stay after the next one.
                    assert.isFalse((yield* currentState).isError);
                    yield* start;
                    assert.strictEqual((yield* currentState).status, 'listening');
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a recording that fails later is reported, and the microphone still works',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, failRecording, reply, requests, counts } = yield* setUp({ settings: { audioMode: 'both' } });
            yield* run(
                folder,
                Effect.gen(function* () {
                    yield* start;
                    yield* failRecording('no sound');
                    const { status, message, isError } = yield* currentState;
                    assert.deepStrictEqual([status, message, isError], ['listening', 'no sound', true]);
                    yield* Effect.forEach(sentence(), (yield* Listener.Listener).micAudio);
                    yield* until(() => requests.length === 1);
                    yield* reply(5000, '');
                    assert.strictEqual(counts.recordings, 1);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a failure at any step of the end shows nothing after it',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, start, failRecording } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    // Either one comes first, by a few steps.
                    for (let steps = -60; steps < 60; steps++) {
                        yield* start;
                        const wait = (steps: number) => Effect.repeat(Effect.yieldNow, { times: Math.max(0, steps) });
                        const failing = Effect.andThen(wait(-steps), failRecording('no sound'));
                        yield* Effect.all([failing, Effect.andThen(wait(steps), session.stop)], { concurrency: 'unbounded' });
                        yield* settle;
                        const { status, message } = yield* currentState;
                        assert.deepStrictEqual([status, message], ['idle', ''], `after ${steps} steps`);
                    }
                })
            );
        }).pipe(Effect.scoped, inSmallSteps)
    ),
    // Many sessions, each with its files. That takes almost 5 s on Windows beside the other tests.
    20_000
);

it.effect(
    'a start goes on when the caller goes away, and a second one leaves the session alone',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, play, reply, asked, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const { start } = yield* Listener.Listener;
                    const starting = yield* Effect.forkChild(start);
                    yield* until(() => counts.recordings === 1);
                    yield* Fiber.interrupt(starting);
                    assert.strictEqual((yield* Effect.flip(start)).message, 'A session is already running');
                    yield* play(...sentence());
                    yield* reply(5000, 'Why?');
                    yield* until(() => asked.length === 1);
                    assert.strictEqual(counts.recording, 1);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a stop during the start ends it without an error',
    withFolder(folder =>
        Effect.gen(function* () {
            // While the provider opens, and while the first sound is awaited.
            const never = yield* setUp({ open: Effect.never });
            yield* never.run(
                folder,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild((yield* Listener.Listener).start);
                    yield* until(() => never.counts.opened === 1);
                    yield* stop;
                    yield* Fiber.join(starting);
                    yield* settle;
                    assert.strictEqual(never.counts.recordings, 0);
                })
            );
            const { run, start, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild((yield* Listener.Listener).start);
                    yield* until(() => counts.recordings === 1);
                    yield* stop;
                    yield* Fiber.join(starting);
                    yield* settle;
                    assert.strictEqual(counts.recording, 0);
                    assert.strictEqual((yield* currentState).message, '');
                    yield* start;
                    assert.strictEqual(counts.recording, 1);
                })
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'an unexpected exception before the first sound ends the start with a plain message',
    withFolder(folder =>
        Effect.gen(function* () {
            const { run, dieRecording, counts } = yield* setUp();
            yield* run(
                folder,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild(Effect.flip((yield* Listener.Listener).start));
                    yield* until(() => counts.recordings === 1);
                    yield* dieRecording;
                    yield* until(() => starting.pollUnsafe() !== undefined);
                    assert.strictEqual((yield* Fiber.join(starting)).message, 'Listening stopped unexpectedly. Start a new session.');
                    assert.strictEqual((yield* currentState).status, 'idle');
                })
            );
        }).pipe(Effect.scoped)
    )
);

/**
 * A Listener on a session that opens and ends at once, so that a start and a stop can come before anything else has run.
 * `steps` is how many steps a fiber of the Listener makes before the others run.
 */
const makeQuick = Effect.fnUntraced(function* (steps: number) {
    const state = { key: 'secret-key' as string | null, keyReads: 0, recordings: 0 };
    const canEnd = Deferred.makeUnsafe<void>();
    const running = yield* SubscriptionRef.make<Session.SessionConfig | null>(null);
    const stop = SubscriptionRef.set(running, null);
    const session = {
        running: SubscriptionRef.changes(running),
        start: Effect.suspend(() =>
            SubscriptionRef.set(running, {
                audioMode: 'speaker_only',
                answerTo: 'everything',
                language: 'en',
                transcriptionProvider: 'openai',
                useGraphicsCard: true,
                names: [],
            } as Session.SessionConfig)
        ),
        stop,
    } as Partial<Session.Session['Service']> as Session.Session['Service'];
    const settings = {
        get: Effect.succeed({ transcriptionProvider: 'openai' }),
        key: () => Effect.sync(() => (state.keyReads++, state.key)),
    } as Partial<Record<keyof Settings.Settings['Service'], unknown>> as Settings.Settings['Service'];
    const chunks = Stream.unwrap(
        Effect.gen(function* () {
            state.recordings++;
            yield* Effect.addFinalizer(() => Deferred.await(canEnd));
            return Stream.concat(Stream.make(silence[0]!), Stream.never);
        })
    );
    const { start } = yield* Listener.make().pipe(
        Effect.provideService(Session.Session, session),
        Effect.provideService(Settings.Settings, settings),
        Effect.provideService(SystemAudio, { chunks }),
        Effect.provideService(LocalSpeech.LocalSpeech, {} as LocalSpeech.LocalSpeech['Service']),
        Effect.provideService(Scheduler.MaxOpsBeforeYield, steps)
    );
    return { state, start, stop, endRecorder: Effect.andThen(Deferred.succeed(canEnd, undefined), Effect.repeat(settle, { times: 5 })) };
});
const STEPS = [1, 2, 3, 5, 8, 13, 21, 28, 34, 43, 55, 2048];
/** `undefined` while it still waits. */
const endOf = (starting: Fiber.Fiber<void, AppError>) => {
    const exit = starting.pollUnsafe();
    return exit && (exit._tag === 'Success' ? 'no error' : String(exit.cause));
};

it.effect('a session that starts and stops straight after the Listener is made ends the start', () =>
    Effect.gen(function* () {
        for (const steps of STEPS) {
            const { start, stop, endRecorder } = yield* makeQuick(steps);
            const starting = yield* Effect.forkChild(start, { startImmediately: true });
            yield* stop;
            yield* endRecorder;
            assert.strictEqual(endOf(starting), 'no error', `with ${steps} steps`);
        }
    }).pipe(Effect.scoped)
);

it.effect.each(['a stop', 'an erase'])('a session that is over before the old recorder has ended is not listened to, after %s', how =>
    Effect.gen(function* () {
        for (const steps of STEPS) {
            const { state, start, stop, endRecorder } = yield* makeQuick(steps);
            yield* start;
            yield* stop;
            const starting = yield* Effect.forkChild(start, { startImmediately: true });
            yield* settle;
            assert.isUndefined(endOf(starting));
            yield* stop;
            if (how === 'an erase') state.key = null;
            yield* endRecorder;
            assert.strictEqual(endOf(starting), 'no error', `with ${steps} steps`);
            // Two for each start that listens: one before the session opens, one when listening begins.
            assert.deepStrictEqual([state.recordings, state.keyReads], [1, 3], `with ${steps} steps`);
        }
    }).pipe(Effect.scoped)
);

it.effect('an erase at any step of the beginning ends the start without an error', () =>
    Effect.gen(function* () {
        for (let wait = 0; wait < 60; wait++) {
            const { state, start, stop, endRecorder } = yield* makeQuick(1);
            const starting = yield* Effect.forkChild(start, { startImmediately: true });
            yield* Effect.repeat(Effect.yieldNow, { times: wait });
            yield* stop;
            state.key = null;
            yield* endRecorder;
            assert.strictEqual(endOf(starting), 'no error', `after ${wait} steps`);
        }
    }).pipe(Effect.scoped)
);
