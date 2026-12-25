import { AppError } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as FiberHandle from 'effect/FiberHandle';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Result from 'effect/Result';
import * as Stream from 'effect/Stream';
import { describeUnexpected, Log } from '../log.ts';
import { atomic, Session, type SessionConfig } from '../session/Session.ts';
import { Settings } from '../storage/Settings.ts';
import { LocalSpeech } from './LocalSpeech.ts';
import { isQuestion } from './question.ts';
import { makeSegmenter, type Piece } from './segmenter.ts';
import { makeChunker, SystemAudio } from './SystemAudio.ts';
import { checkTranscriber, openTranscriber } from './transcriber.ts';

// Each source has these for itself. When more sentences wait, the oldest ones are dropped: their answers would come far too late.
const MAX_TRANSCRIPTIONS = 4;
const MAX_WAITING = 16;
/** Longer than it takes to know whether the speaker goes on, unless the sound breaks off. */
const GOES_ON_LIMIT = '2 seconds';
/** So long a question waits for its rest. Then it is asked, also while the others go on talking. */
const MAX_HOLD_MS = 10_000;
/** A typed question or a screenshot goes without what takes longer to turn into text. */
const HEARD_LIMIT = '3 seconds';

interface Sentence {
    /** Without it, `use` only waits for its turn. */
    pcm?: Uint8Array | undefined;
    /** Only when `use` has to know it. */
    readonly goesOn?: Piece['goesOn'] | undefined;
    /** Only with sound, for the log: when it ended, and whether the user said it. */
    readonly said?: { readonly endedAt: number; readonly isOwn: boolean };
    /** The text is empty when nothing was understood. */
    readonly use: (text: string, goesOn: boolean) => Effect.Effect<unknown, AppError>;
}

export class Listener extends Context.Service<
    Listener,
    {
        /** Starts a session and returns when the call can be heard. Goes on when the caller goes away, and ends without an error when `stop` ends it. */
        readonly start: Effect.Effect<void, AppError>;
        /** 24 kHz mono PCM16. Dropped when the open session does not listen to the microphone. */
        readonly micAudio: (pcm: Uint8Array) => Effect.Effect<void>;
        /** Ends the sentence that is being said. When not everything is answered, it then asks what waits. */
        readonly answerNow: Effect.Effect<void>;
        /** Like the one of the session. When not everything is answered, it takes along what was said until now. */
        readonly ask: Session['Service']['ask'];
        /** Like the one of the session. When the user asks for each answer, it waits for what was said until now. */
        readonly recap: Session['Service']['recap'];
    }
>()('earshot/speech/Listener') {}

export const make = ({ transcriptionUrl }: { readonly transcriptionUrl?: string } = {}) =>
    Effect.gen(function* () {
        const settings = yield* Settings;
        const services = { settings, localSpeech: yield* LocalSpeech };
        const session = yield* Session;
        const systemAudio = yield* SystemAudio;
        const log = yield* Log;

        let hearMicrophone: ((pcm: Uint8Array) => void) | undefined;
        let answerNow: (() => void) | undefined;
        let askInTurn: Session['Service']['ask'] | undefined;
        let recapInTurn: (() => void) | undefined;
        /** How listening began in each session. `start` can ask for it before listening has begun. */
        const beginnings = new WeakMap<SessionConfig, Deferred.Deferred<void, AppError>>();
        const beginningOf = (config: SessionConfig) => {
            const beginning = beginnings.get(config) ?? Deferred.makeUnsafe<void, AppError>();
            beginnings.set(config, beginning);
            return beginning;
        };

        const isOpen = (config: SessionConfig) => Effect.map(Stream.runHead(session.running), now => Option.getOrNull(now) === config);
        /** Does nothing when that session is over. Another one can be open before everything of the old one has ended. */
        const inSession = (config: SessionConfig, use: Effect.Effect<unknown, AppError>) =>
            atomic(Effect.flatMap(isOpen(config), isIt => (isIt ? Effect.ignore(use) : Effect.void)));

        /** Without sound from the beginning there is no session. Later it goes on for typed questions and screenshots. */
        const giveUp = (config: SessionConfig) =>
            Effect.fn('Listener.giveUp')(function* (error: AppError) {
                const beginning = beginningOf(config);
                const hasBegun = yield* Deferred.isDone(beginning);
                log({ event: 'soundFailed', hasBegun });
                // When it is over already, the start ends without an error.
                yield* inSession(config, hasBegun ? session.report(error.message) : Effect.andThen(session.stop, Deferred.fail(beginning, error)));
                // The stop interrupts listening, and `start` still has to learn why.
            }, Effect.uninterruptible);

        /** Listens until it is interrupted. */
        const listen = Effect.fn('Listener.listen')(function* (config: SessionConfig) {
            const { audioMode, answerTo } = config;
            const clock = yield* Clock.Clock;
            const transcribe = yield* openTranscriber(services, config, transcriptionUrl);
            /** A question whose rest is still being said. The next sentence always comes, so it never stays here. */
            let held: { readonly text: string; readonly since: number } | undefined;
            const useSpoken = (text: string, goesOn: boolean) =>
                Effect.suspend(() => {
                    const whole = [held?.text, text].filter(Boolean).join(' ');
                    if (!whole) return Effect.void;
                    const now = clock.currentTimeMillisUnsafe();
                    const since = held?.since ?? now;
                    held = undefined;
                    if (answerTo === 'asked' || (answerTo === 'questions' && !isQuestion(whole))) return session.addHeard(whole);
                    if (!goesOn || now - since >= MAX_HOLD_MS) return session.ask({ text: whole, source: 'speech' });
                    held = { text: whole, since };
                    return Effect.void;
                });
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

            /** Gives a function that adds to a new queue. */
            const makeQueue = Effect.gen(function* () {
                const queue = yield* Queue.unbounded<Sentence>();
                /** Those with sound that nobody has begun to transcribe. */
                const waiting: Sentence[] = [];
                tasks.push(
                    Stream.fromQueue(queue).pipe(
                        Stream.mapEffect(
                            Effect.fnUntraced(function* ({ pcm, goesOn, said, use }) {
                                if (!pcm) return { use, result: Result.succeed(''), goesOn: false };
                                waiting.shift();
                                const result = yield* Effect.result(transcribe(pcm));
                                const heardAt = clock.currentTimeMillisUnsafe();
                                const isKnown = goesOn && (yield* Effect.timeoutOption(Deferred.await(goesOn), GOES_ON_LIMIT));
                                if (said)
                                    log({
                                        event: 'sentence',
                                        isOwn: said.isOwn,
                                        // 16 kHz with 2 bytes each.
                                        soundMs: Math.round(pcm.length / 32),
                                        textMs: heardAt - said.endedAt,
                                        waitMs: clock.currentTimeMillisUnsafe() - said.endedAt,
                                        result: Result.isFailure(result) ? result.failure.reason : result.success ? 'text' : 'empty',
                                    });
                                return { use, result, goesOn: isKnown ? Option.getOrElse(isKnown, () => false) : false };
                            }),
                            { concurrency: MAX_TRANSCRIPTIONS }
                        ),
                        Stream.runForEach(({ use, result, goesOn }) =>
                            inSession(
                                config,
                                Result.isFailure(result)
                                    ? // A question that was held hides the message.
                                      Effect.ensuring(use('', goesOn), session.report(result.failure.message))
                                    : use(result.success, goesOn)
                            )
                        )
                    )
                );
                return (sentence: Sentence) => {
                    if (sentence.pcm) waiting.push(sentence);
                    // Only the sound: a request between the sentences keeps its place.
                    if (waiting.length > MAX_WAITING) {
                        waiting.shift()!.pcm = undefined;
                        log({ event: 'sentenceDropped' });
                    }
                    Queue.offerUnsafe(queue, sentence);
                };
            });
            /** One for both sources when not everything is answered: what was said stays in order, and a request waits for all of it. */
            const addShared = answerTo !== 'everything' ? yield* makeQueue : undefined;
            /** The sources whose sentence a request ends. */
            const sources: { readonly cut: () => Piece | null; readonly add: (piece: Piece | null) => void }[] = [];

            /** Gives a function that takes the chunks of one source. */
            const hear = Effect.fnUntraced(function* (use: Sentence['use'], isOwn: boolean) {
                const isAsked = use === useSpoken;
                // Only where the questions come from: the user's own voice would hide that the call is silent.
                const segment = makeSegmenter(isAsked ? isSpeech => Queue.offerUnsafe(speech, isSpeech) : undefined);
                const addSentence = addShared ?? (yield* makeQueue);
                const add = (piece: Piece | null) => {
                    if (!piece) return;
                    const timestamp = clock.currentTimeMillisUnsafe();
                    // Kept last: a question hides the message about a save that failed.
                    addSentence({
                        pcm: piece.pcm,
                        said: { endedAt: timestamp, isOwn },
                        goesOn: isAsked && answerTo !== 'asked' ? piece.goesOn : undefined,
                        use: (text, goesOn) => Effect.ensuring(use(text, goesOn), text ? session.keep({ timestamp, isOwn, text }) : Effect.void),
                    });
                };
                if (isAsked || addShared) sources.push({ cut: () => segment(), add });
                return (chunk: Uint8Array) => add(segment(chunk));
            });
            const endSentences = () =>
                sources
                    .map(({ cut, add }) => ({ piece: cut(), add }))
                    // All end now, so the longest one began first.
                    .sort((one, other) => (other.piece?.pcm.length ?? 0) - (one.piece?.pcm.length ?? 0))
                    .forEach(({ piece, add }) => add(piece));
            answerNow = () => {
                endSentences();
                addShared?.({ use: () => session.answerHeard });
            };
            if (addShared) {
                // A question that ends right then would be answered in place of the recap.
                if (answerTo === 'asked')
                    recapInTurn = () => {
                        endSentences();
                        addShared({ use: () => session.recap });
                    };
                askInTurn = Effect.fnUntraced(function* (question) {
                    endSentences();
                    const sent = Deferred.makeUnsafe<void, AppError>();
                    let isSent = false;
                    const send = Effect.suspend(() => {
                        if (isSent) return Effect.void;
                        isSent = true;
                        return Deferred.into(session.ask(question), sent);
                    });
                    addShared({ use: () => send });
                    const sendLate = Effect.sleep(HEARD_LIMIT).pipe(Effect.andThen(inSession(config, send)), Effect.andThen(Effect.never));
                    // Nobody waits for the answer any more when the session has ended in the meantime.
                    const isOver = Stream.runHead(Stream.filter(session.running, now => now !== config));
                    yield* Effect.raceFirst(Deferred.await(sent), Effect.raceFirst(isOver, sendLate));
                });
            }

            if (audioMode !== 'speaker_only') {
                const cut = makeChunker();
                const hearChunk = yield* hear(audioMode === 'both' ? text => (text ? session.addOwnWords(text) : Effect.void) : useSpoken, true);
                // Half a sample at the end would shift everything after it.
                hearMicrophone = pcm => cut(pcm.subarray(0, pcm.length - (pcm.length % 2))).forEach(hearChunk);
            }
            const begun = Deferred.succeed(beginningOf(config), undefined);
            if (audioMode === 'mic_only') yield* begun;
            else {
                const hearChunk = yield* hear(useSpoken, false);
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
                    answerNow = undefined;
                    askInTurn = undefined;
                    recapInTurn = undefined;
                    // Waits for the end of the old recorder.
                    yield* FiberHandle.clear(listening);
                    if (last) yield* Deferred.succeed(beginningOf(last), undefined);
                    last = config;
                    // It can have ended during that wait.
                    if (!config || !(yield* isOpen(config))) return;
                    const listenSafely = listen(config).pipe(
                        Effect.scoped,
                        // An unexpected exception. Its text is not made for the user.
                        Effect.catchDefect(defect => {
                            log(describeUnexpected('listening', defect));
                            return new AppError({ message: 'Listening stopped unexpectedly. Start a new session.' });
                        }),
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
                yield* checkTranscriber(services, yield* settings.get);
                yield* session.start;
                const config = Option.getOrNull(yield* Stream.runHead(session.running));
                if (config) yield* Deferred.await(beginningOf(config));
            }).pipe(Effect.withSpan('Listener.start')),
            answerNow: Effect.sync(() => answerNow?.()),
            ask: question => Effect.suspend(() => (askInTurn ?? session.ask)(question)),
            recap: Effect.suspend(() => (recapInTurn ? Effect.sync(recapInTurn) : session.recap)),
            micAudio: pcm => Effect.sync(() => hearMicrophone?.(pcm)),
        });
    });

export const layer = Layer.effect(Listener, make());
