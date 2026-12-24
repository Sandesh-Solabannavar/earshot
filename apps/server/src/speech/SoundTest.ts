import { type AppError, SOUND_TEST_SECONDS, type SoundTest as Progress, type TestedSource } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Stream from 'effect/Stream';
import { STOP_LIMIT } from '../process/lineProcess.ts';
import { Session } from '../session/Session.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import { Settings } from '../storage/Settings.ts';
import { LocalSpeech } from './LocalSpeech.ts';
import { makeSegmenter } from './segmenter.ts';
import { makeChunker, SystemAudio } from './SystemAudio.ts';
import { openTranscriber } from './transcriber.ts';

export class SoundTest extends Context.Service<
    SoundTest,
    {
        /** Ends when every source was understood, when the time is over or when a session starts. Fails during an erase. Nothing of it is saved. */
        readonly run: Stream.Stream<Progress, AppError>;
        /** 24 kHz mono PCM16. Dropped when no test listens to the microphone. */
        readonly micAudio: (pcm: Uint8Array) => Effect.Effect<void>;
        /** For an erase: nothing is recorded or sent any more. Returns after 2.5 s even if the recorder does not stop. */
        readonly stop: Effect.Effect<void>;
    }
>()('earshot/speech/SoundTest') {}

export const make = ({ transcriptionUrl }: { readonly transcriptionUrl?: string } = {}) =>
    Effect.gen(function* () {
        const settings = yield* Settings;
        const services = { settings, localSpeech: yield* LocalSpeech };
        const { refusal } = yield* JsonFiles;
        const session = yield* Session;
        const systemAudio = yield* SystemAudio;
        /** Those that listen, or turn the rest into text. */
        const tests = yield* FiberSet.make();

        let hearMicrophone: ((pcm: Uint8Array) => void) | undefined;
        const microphone = Stream.callback<Uint8Array>(queue =>
            Effect.gen(function* () {
                const cut = makeChunker();
                // Half a sample at the end would shift everything after it.
                const mine = (pcm: Uint8Array) => void Queue.offerAllUnsafe(queue, cut(pcm.subarray(0, pcm.length - (pcm.length % 2))));
                hearMicrophone = mine;
                yield* Effect.addFinalizer(() => Effect.sync(() => void (hearMicrophone === mine && (hearMicrophone = undefined))));
            })
        );

        const run = Effect.gen(function* () {
            const saved = yield* settings.get;
            const { audioMode } = saved;
            const transcribe = yield* openTranscriber(services, { ...saved, names: [] }, transcriptionUrl);
            const startedAt = yield* Clock.currentTimeMillis;

            const makeTest = (chunks: Stream.Stream<Uint8Array, AppError>) => {
                let source: TestedSource = { loudness: 0, hasSound: false, text: '', error: '' };
                const change = (change: Partial<TestedSource>) => void (source = { ...source, ...change });
                const segment = makeSegmenter((isSpeech, loudness) => change({ loudness, hasSound: source.hasSound || isSpeech }));
                const listen = chunks.pipe(
                    // The page tells apart what cannot be heard and what cannot be understood.
                    Stream.tapError(() => Effect.sync(() => change({ hasSound: false }))),
                    Stream.interruptWhen(Effect.sleep(`${SOUND_TEST_SECONDS} seconds`)),
                    Stream.map(chunk => segment(chunk)),
                    // What is still being said at the end.
                    Stream.concat(Stream.sync(() => segment())),
                    Stream.filter(piece => piece !== null),
                    // Goes on listening while a sentence is turned into text.
                    Stream.buffer({ capacity: 'unbounded' }),
                    Stream.mapEffect(({ pcm }) => transcribe(pcm)),
                    Stream.takeUntil(text => text !== ''),
                    Stream.runForEach(text => Effect.sync(() => change({ text }))),
                    Effect.catch(({ message }) => Effect.sync(() => change({ error: message })))
                );
                return { now: () => source, listen };
            };
            const call = audioMode === 'mic_only' ? null : makeTest(systemAudio.chunks);
            const me = audioMode === 'speaker_only' ? null : makeTest(microphone);

            const progress = Effect.gen(function* () {
                const refused = refusal();
                if (refused) return yield* refused;
                const now = yield* Clock.currentTimeMillis;
                return {
                    secondsLeft: Math.max(0, Math.ceil(SOUND_TEST_SECONDS - (now - startedAt) / 1000)),
                    call: call?.now() ?? null,
                    me: me?.now() ?? null,
                };
            });
            const listening = Effect.all([call?.listen ?? Effect.void, me?.listen ?? Effect.void], { concurrency: 'unbounded' });
            const sessionStarts = Stream.runHead(Stream.filter(session.running, config => config !== null));
            const testing = yield* Effect.acquireRelease(
                // Asks in its own fiber: either `stop` finds it in the set, or it finds the erase.
                FiberSet.run(
                    tests,
                    Effect.suspend(() => (refusal() ? Effect.void : Effect.raceFirst(listening, sessionStarts)))
                ),
                fiber => Fiber.interrupt(fiber)
            );
            return Stream.tick('100 millis').pipe(
                Stream.mapEffect(() => progress),
                Stream.interruptWhen(Fiber.await(testing)),
                Stream.concat(Stream.fromEffect(progress))
            );
        }).pipe(Stream.unwrap);

        return SoundTest.of({
            run,
            micAudio: pcm => Effect.sync(() => hearMicrophone?.(pcm)),
            stop: FiberSet.clear(tests).pipe(Effect.timeoutOption(STOP_LIMIT), Effect.asVoid),
        });
    });

export const layer = Layer.effect(SoundTest, make());
