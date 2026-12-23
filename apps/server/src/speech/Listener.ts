import { AppError } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as FiberHandle from 'effect/FiberHandle';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Result from 'effect/Result';
import * as Stream from 'effect/Stream';
import { atomic, Session, type SessionConfig } from '../session/Session.ts';
import { Settings } from '../storage/Settings.ts';
import { makeSegmenter } from './segmenter.ts';
import { makeChunker, SystemAudio } from './SystemAudio.ts';
import { transcribe } from './transcribe.ts';

// Each source has these for itself. When more sentences wait, the oldest ones are dropped: their answers would come far too late.
const MAX_TRANSCRIPTIONS = 4;
const MAX_WAITING = 16;
const KEYS = { openai: 'an OpenAI key', groq: 'a Groq key' };

export class Listener extends Context.Service<
    Listener,
    {
        /** Starts a session and returns when the call can be heard. Goes on when the caller goes away, and ends without an error when `stop` ends it. */
        readonly start: Effect.Effect<void, AppError>;
        /** 24 kHz mono PCM16. Dropped when the open session does not listen to the microphone. */
        readonly micAudio: (pcm: Uint8Array) => Effect.Effect<void>;
    }
>()('earshot/speech/Listener') {}

export const make = ({ transcriptionUrl }: { readonly transcriptionUrl?: string } = {}) =>
    Effect.gen(function* () {
        const settings = yield* Settings;
        const session = yield* Session;
        const systemAudio = yield* SystemAudio;

        let hearMicrophone: ((pcm: Uint8Array) => void) | undefined;
        /** How listening began in each session. `start` can ask for it before listening has begun. */
        const beginnings = new WeakMap<SessionConfig, Deferred.Deferred<void, AppError>>();
        const beginningOf = (config: SessionConfig) => {
            const beginning = beginnings.get(config) ?? Deferred.makeUnsafe<void, AppError>();
            beginnings.set(config, beginning);
            return beginning;
        };

        const keyOf = Effect.fn('Listener.keyOf')(function* (provider: SessionConfig['transcriptionProvider']) {
            const key = yield* settings.key(provider);
            return key ?? (yield* new AppError({ message: `Listening needs ${KEYS[provider]}. Save one, then start again.` }));
        });

        const isOpen = (config: SessionConfig) => Effect.map(Stream.runHead(session.running), now => Option.getOrNull(now) === config);
        /** Does nothing when that session is over. Another one can be open before everything of the old one has ended. */
        const inSession = (config: SessionConfig, use: Effect.Effect<unknown, AppError>) =>
            atomic(Effect.flatMap(isOpen(config), isIt => (isIt ? Effect.ignore(use) : Effect.void)));

        /** Without sound from the beginning there is no session. Later it goes on for typed questions and screenshots. */
        const giveUp = (config: SessionConfig) =>
            Effect.fn('Listener.giveUp')(function* (error: AppError) {
                const beginning = beginningOf(config);
                const hasBegun = yield* Deferred.isDone(beginning);
                // When it is over already, the start ends without an error.
                yield* inSession(config, hasBegun ? session.report(error.message) : Effect.andThen(session.stop, Deferred.fail(beginning, error)));
                // The stop interrupts listening, and `start` still has to learn why.
            }, Effect.uninterruptible);

        /** Listens until it is interrupted. */
        const listen = Effect.fn('Listener.listen')(function* (config: SessionConfig) {
            const { audioMode, language, names, transcriptionProvider: provider } = config;
            const key = yield* keyOf(provider);
            const askSpoken = (text: string) => session.ask({ text, source: 'speech' });
            // Ended together, so that nothing is transcribed any more while the recorder still ends.
            const tasks: Effect.Effect<void>[] = [];

            const speech = yield* Queue.sliding<boolean>(1);
            tasks.push(
                Queue.take(speech).pipe(
                    // The sound can break off in the middle of a sentence.
                    Effect.timeoutOrElse({ duration: '1 second', orElse: () => Effect.succeed(false) }),
                    Effect.flatMap(isHeard => inSession(config, session.showSound(isHeard))),
                    Effect.forever
                )
            );

            /** Gives a function that takes the chunks of one source. */
            const hear = Effect.fnUntraced(function* (use: (text: string) => Effect.Effect<void, AppError>) {
                // Only where the questions come from: the user's own voice would hide that the call is silent.
                const segment = makeSegmenter(use === askSpoken ? isSpeech => Queue.offerUnsafe(speech, isSpeech) : undefined);
                const sentences = yield* Queue.sliding<Uint8Array>(MAX_WAITING);
                tasks.push(
                    Stream.fromQueue(sentences).pipe(
                        Stream.mapEffect(pcm => Effect.result(transcribe(pcm, { provider, key, language, names, url: transcriptionUrl })), {
                            concurrency: MAX_TRANSCRIPTIONS,
                        }),
                        Stream.runForEach(result => {
                            if (Result.isFailure(result)) return inSession(config, session.report(result.failure.message));
                            return result.success ? inSession(config, use(result.success)) : Effect.void;
                        })
                    )
                );
                return (chunk: Uint8Array) => {
                    const sentence = segment(chunk);
                    if (sentence) Queue.offerUnsafe(sentences, sentence);
                };
            });

            if (audioMode !== 'speaker_only') {
                const cut = makeChunker();
                const hearChunk = yield* hear(audioMode === 'both' ? session.addOwnWords : askSpoken);
                // Half a sample at the end would shift everything after it.
                hearMicrophone = pcm => cut(pcm.subarray(0, pcm.length - (pcm.length % 2))).forEach(hearChunk);
            }
            const begun = Deferred.succeed(beginningOf(config), undefined);
            if (audioMode === 'mic_only') yield* begun;
            else {
                const hearChunk = yield* hear(askSpoken);
                const record = Stream.runForEach(systemAudio.chunks, chunk =>
                    Effect.andThen(
                        Effect.sync(() => hearChunk(chunk)),
                        begun
                    )
                );
                tasks.push(Effect.catch(record, giveUp(config)));
            }
            yield* Effect.all(tasks, { concurrency: 'unbounded', discard: true });
        });

        const listening = yield* FiberHandle.make<void>();
        const isWatching = yield* Deferred.make<void>();
        let last: SessionConfig | null = null;
        yield* session.running.pipe(
            Stream.runForEach(config =>
                Effect.gen(function* () {
                    yield* Deferred.succeed(isWatching, undefined);
                    hearMicrophone = undefined;
                    // Waits for the end of the old recorder.
                    yield* FiberHandle.clear(listening);
                    if (last) yield* Deferred.succeed(beginningOf(last), undefined);
                    last = config;
                    // It can have ended during that wait.
                    if (!config || !(yield* isOpen(config))) return;
                    const listenSafely = listen(config).pipe(
                        // An unexpected exception. Its text is not made for the user.
                        Effect.catchDefect(() => new AppError({ message: 'Listening stopped unexpectedly. Start a new session.' })),
                        Effect.catch(giveUp(config))
                    );
                    yield* FiberHandle.run(listening, listenSafely);
                })
            ),
            Effect.forkScoped
        );
        // From here on it misses no session: the first element is the state without one.
        yield* Deferred.await(isWatching);

        return Listener.of({
            start: Effect.gen(function* () {
                yield* keyOf((yield* settings.get).transcriptionProvider);
                yield* session.start;
                const config = Option.getOrNull(yield* Stream.runHead(session.running));
                if (config) yield* Deferred.await(beginningOf(config));
            }).pipe(Effect.withSpan('Listener.start')),
            micAudio: pcm => Effect.sync(() => hearMicrophone?.(pcm)),
        });
    });

export const layer = Layer.effect(Listener, make());
