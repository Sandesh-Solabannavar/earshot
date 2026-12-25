// Speech to text on this computer: the download of its model, and the process that runs it.
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, languageCode, type SpeechModel, worksOnComputer } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as FiberHandle from 'effect/FiberHandle';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Scope from 'effect/Scope';
import * as Semaphore from 'effect/Semaphore';
import type * as Stream from 'effect/Stream';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { ServerConfig } from '../config.ts';
import { Log } from '../log.ts';
import { parentPort, type Port } from '../parentPort.ts';
import { STOP_LIMIT } from '../process/lineProcess.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import type { SpeechReply, SpeechRequest } from './speechProcess.ts';
import { TranscriptionError } from './transcribe.ts';

/** One fixed version, so that nobody can put another file in its place. */
const MODEL = {
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q4_K_M.gguf',
    file: 'cohere-transcribe-2.0-nano-Q4_K_M.gguf',
    bytes: 334_728_224,
    sha256: '96685bb54510d43e6cd7c729d02931a232466721cc4de3cec5d5d4f3438bcf81',
};
const STOPPED = 'The download stopped. Check your internet connection and try again.';
const NOT_SAVED = 'The speech model could not be saved. Check the free disk space and try again.';
/** A slow disk needs a while for the model. */
const START_LIMIT = '30 seconds';
/** The first time, its driver has to compile a lot. Nobody waits for it. */
const GPU_START_LIMIT = '3 minutes';
/** For a process that no longer reacts. It has a shorter limit of its own for each sentence. */
const ANSWER_LIMIT = '30 seconds';
/** One that was faster than the processor needs about a second. One that takes this long most likely hangs. */
const GPU_ANSWER_LIMIT = '5 seconds';
const NOT_STARTED = new AppError({
    message: 'Speech recognition on this computer did not start. Remove the speech model in Settings and download it again.',
});

const isReply = Schema.is(Schema.Struct({ id: Schema.Finite, text: Schema.NullOr(Schema.String) }) satisfies Schema.Schema<SpeechReply>);

type Transcribe = (pcm16k: Uint8Array) => Effect.Effect<string, TranscriptionError>;

export class LocalSpeech extends Context.Service<
    LocalSpeech,
    {
        /** Begins with the current state. */
        readonly model: Stream.Stream<SpeechModel>;
        /** Returns at once and goes on by itself. Does nothing while the model is there or on its way. */
        readonly download: Effect.Effect<void, AppError>;
        /** Deletes the model, or stops its download. */
        readonly remove: Effect.Effect<void, AppError>;
        /** Fails when a call in this language cannot be heard. */
        readonly check: (language: string) => Effect.Effect<void, AppError>;
        /** Starts the model, which stays in memory until the scope ends. */
        readonly open: (language: string, useGraphicsCard: boolean) => Effect.Effect<Transcribe, AppError, Scope.Scope>;
        /** For an erase: ends the download and lets go of the model. */
        readonly stop: Effect.Effect<void>;
    }
>()('earshot/speech/LocalSpeech') {}

/** The process that runs the model. */
export interface SpeechProcess {
    readonly port: Port;
    /** At once, also when it no longer reacts. */
    readonly kill: () => void;
}

/** By the number of the request. */
const waiting = new Map<unknown, (speech: SpeechProcess) => void>();
let lastRequest = 0;
let isListening = false;
function listen() {
    if (isListening) return;
    isListening = true;
    parentPort?.on('message', ({ data, ports: [port] }) => {
        const { type, id, pid } = (data ?? {}) as { type?: unknown; id?: unknown; pid?: unknown };
        if (type !== 'speech' || !port || typeof pid !== 'number') return;
        const kill = () => {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // It has ended already.
            }
        };
        const use = waiting.get(id);
        if (use) use({ port, kill });
        // Nobody waits for it any more.
        else kill();
    });
}

/** Asks the desktop for it, because only that can start one. With `isCpuOnly` it leaves the graphics card alone. */
export const startProcess = (isCpuOnly: boolean) =>
    Effect.callback<SpeechProcess, AppError>(resume => {
        if (!parentPort) return resume(Effect.fail(NOT_STARTED));
        // Not earlier: the first listener lets the messages in, and an erase could come before `main.ts` listens for it.
        listen();
        const id = ++lastRequest;
        waiting.set(id, speech => (waiting.delete(id), resume(Effect.succeed(speech))));
        parentPort.postMessage({ type: 'speech', id, isCpuOnly });
        return Effect.sync(() => void waiting.delete(id));
    });

export const make = ({
    model = MODEL,
    startProcess,
}: {
    readonly model?: typeof MODEL;
    readonly startProcess: (isCpuOnly: boolean) => Effect.Effect<SpeechProcess, AppError>;
}) =>
    Effect.gen(function* () {
        const { configDir } = yield* ServerConfig;
        const { refusal } = yield* JsonFiles;
        const log = yield* Log;
        const folder = join(configDir, 'speech');
        const path = join(folder, model.file);
        const downloading = yield* FiberHandle.make<void>();
        /** The processes that run now, and when each is gone. */
        const running = new Map<SpeechProcess, Deferred.Deferred<void>>();
        /** How often all of them were ended on purpose. */
        let letGos = 0;

        const missing = (error = ''): SpeechModel => ({ status: 'missing', megabytes: 0, error });
        const megabytes = (bytes: number) => Math.round(bytes / 1e6);
        const loading = (bytes: number): SpeechModel => ({ status: 'loading', megabytes: megabytes(bytes), error: '' });
        const ready: SpeechModel = { status: 'ready', megabytes: megabytes(model.bytes), error: '' };
        // Only a complete file ever gets this name. The others are left of a download or belong to an older version.
        const isThere = yield* Effect.promise(async () => {
            const names = await readdir(folder).catch(() => []);
            const old = names.filter(name => name !== model.file);
            await Promise.all(old.map(name => rm(join(folder, name), { recursive: true, force: true }).catch(() => {})));
            return (await stat(path).catch(() => null))?.size === model.bytes;
        });
        const state = yield* SubscriptionRef.make<SpeechModel>(isThere ? ready : missing());

        const attempt = <A>(use: (signal: AbortSignal) => Promise<A>, message: string) =>
            Effect.tryPromise({ try: use, catch: () => new AppError({ message }) });

        const load = Effect.gen(function* () {
            const refused = refusal();
            if (refused) return yield* refused;
            const part = `${path}.part`;
            yield* Effect.addFinalizer(() => Effect.promise(() => rm(part, { force: true, maxRetries: 5 }).catch(() => {})));
            const file = yield* Effect.acquireRelease(
                attempt(async () => (await mkdir(folder, { recursive: true, mode: 0o700 }), open(part, 'w', 0o600)), NOT_SAVED),
                file => Effect.promise(() => file.close().catch(() => {}))
            );
            const reader = yield* Effect.acquireRelease(
                attempt(async signal => {
                    const { ok, body } = await fetch(model.url, { signal });
                    if (!ok || !body) throw new Error();
                    return body.getReader();
                }, STOPPED).pipe(Effect.interruptible),
                reader => Effect.promise(() => reader.cancel().catch(() => {}))
            );
            const hash = createHash('sha256');
            let bytes = 0;
            while (true) {
                const { done, value } = yield* attempt(() => reader.read(), STOPPED).pipe(
                    Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => new AppError({ message: STOPPED }) })
                );
                if (done) break;
                const before = megabytes(bytes);
                bytes += value.length;
                if (bytes > model.bytes) break;
                hash.update(value);
                yield* Effect.uninterruptible(attempt(() => file.writeFile(value), NOT_SAVED));
                if (megabytes(bytes) !== before) yield* SubscriptionRef.set(state, loading(bytes));
            }
            if (bytes < model.bytes) return yield* new AppError({ message: STOPPED });
            if (bytes > model.bytes || hash.digest('hex') !== model.sha256) {
                return yield* new AppError({ message: 'The downloaded file is not the right one, so it was deleted. Try again later.' });
            }
            // Together, so that a cancel finds either no model or one that can be removed.
            yield* Effect.uninterruptible(
                Effect.andThen(
                    attempt(async () => (await file.sync(), await file.close(), await rename(part, path)), NOT_SAVED),
                    SubscriptionRef.set(state, ready)
                )
            );
        }).pipe(
            Effect.scoped,
            Effect.catch(({ message }) => SubscriptionRef.set(state, missing(message)))
        );

        const download = Effect.gen(function* () {
            const refused = refusal();
            if (refused) return yield* refused;
            if ((yield* SubscriptionRef.get(state)).status !== 'missing') return;
            yield* SubscriptionRef.set(state, loading(0));
            yield* FiberHandle.run(downloading, load);
        }).pipe(Effect.uninterruptible);

        /** Those that did not end by themselves. */
        const ended = new WeakSet<SpeechProcess>();
        /** Waits until the process is gone: before that Windows does not delete the model. */
        const end = (speech: SpeechProcess) =>
            Effect.suspend(() => {
                const isGone = running.get(speech);
                if (!isGone) return Effect.void;
                ended.add(speech);
                speech.kill();
                return Effect.asVoid(Effect.timeoutOption(Deferred.await(isGone), STOP_LIMIT));
            });
        const letGo = Effect.suspend(() => {
            letGos++;
            return Effect.forEach([...running.keys()], end, { concurrency: 'unbounded', discard: true });
        });

        const remove = Effect.gen(function* () {
            yield* FiberHandle.clear(downloading);
            yield* letGo;
            yield* attempt(() => rm(path, { force: true, maxRetries: 5 }), `Could not delete ${path}. Check its permissions.`);
            yield* SubscriptionRef.set(state, missing());
        }).pipe(Effect.uninterruptible);

        const check = Effect.fn('LocalSpeech.check')(function* (language: string) {
            if (!worksOnComputer(language)) {
                return yield* new AppError({
                    message: 'The speech language does not work on this computer. Choose OpenAI or Groq for it in Settings, then start again.',
                });
            }
            if ((yield* SubscriptionRef.get(state)).status !== 'ready') {
                return yield* new AppError({ message: 'Listening needs the speech model. Download it in Settings, then start again.' });
            }
        });

        /** Starts a process and loads the model in it. */
        const launch = Effect.fn('LocalSpeech.launch')(function* (isCpuOnly: boolean) {
            const begun = yield* Clock.currentTimeMillis;
            const isGone = Deferred.makeUnsafe<void>();
            const waiting = new Map<number, (text: string | null) => void>();
            const speech = yield* Effect.acquireRelease(
                startProcess(isCpuOnly).pipe(
                    Effect.timeoutOrElse({ duration: START_LIMIT, orElse: () => NOT_STARTED }),
                    Effect.interruptible,
                    Effect.tap(speech =>
                        Effect.sync(() => {
                            running.set(speech, isGone);
                            speech.port.on('close', () => {
                                running.delete(speech);
                                Deferred.doneUnsafe(isGone, Effect.void);
                            });
                            speech.port.on('message', ({ data }) => {
                                if (isReply(data)) waiting.get(data.id)?.(data.text);
                            });
                            speech.port.start();
                        })
                    )
                ),
                end
            );
            let lastId = 0;
            /** Null when it failed. */
            const request = (work: SpeechRequest['work']) =>
                Effect.raceFirst(
                    Effect.callback<string | null>(resume => {
                        const id = ++lastId;
                        waiting.set(id, text => (waiting.delete(id), resume(Effect.succeed(text))));
                        speech.port.postMessage({ id, work } satisfies SpeechRequest);
                    }),
                    Effect.as(Deferred.await(isGone), null)
                );
            const device = Option.getOrNull(yield* Effect.timeoutOption(request({ model: path }), isCpuOnly ? START_LIMIT : GPU_START_LIMIT));
            // A call can end before a graphics card is ready, and that is no failure.
            if (device !== null || !ended.has(speech))
                log({ event: 'speechStart', device: device ?? 'none', isCpuOnly, ms: (yield* Clock.currentTimeMillis) - begun });
            if (device === null) {
                yield* end(speech);
                return yield* NOT_STARTED;
            }
            return { speech, request, isGone, device, isOnCpu: device === 'cpu' };
        });

        const start = Effect.fn('LocalSpeech.open')(function* (language: string, useGraphicsCard: boolean) {
            yield* check(language);
            const refused = refusal();
            if (refused) return yield* refused;
            const code = languageCode(language);
            const scope = yield* Effect.scope;
            const before = letGos;
            // The processor is ready at once, and a graphics card is not.
            let current = yield* launch(true);
            /** A graphics card that is ready, until it was compared with the processor. */
            let rival: typeof current | undefined;

            // It does one at a time, and the limit is for one.
            const turn = Semaphore.makeUnsafe(1);
            const startGpu = Effect.gen(function* () {
                const gpu = yield* launch(false);
                // There is none, or the model is being removed.
                if (gpu.isOnCpu || letGos !== before) return yield* end(gpu.speech);
                rival = gpu;
            });
            // Without a graphics card that works, the processor simply goes on.
            if (useGraphicsCard) yield* Effect.forkIn(Effect.ignore(startGpu), scope);
            const hear = ({ request, speech, isOnCpu }: typeof current, pcm16k: Uint8Array) =>
                Effect.suspend(() => {
                    // A copy: a part of a larger buffer would be sent with all of it.
                    return Effect.timeoutOption(
                        request({ pcm16k: new Uint8Array(pcm16k), language: code }),
                        isOnCpu ? ANSWER_LIMIT : GPU_ANSWER_LIMIT
                    ).pipe(
                        // Those that wait would only wait as long.
                        Effect.tap(reply => Effect.sync(() => Option.isNone(reply) && speech.kill()))
                    );
                });
            const cardFailed = (reply: Option.Option<string | null>) =>
                log({ event: 'speechCardFailed', reason: Option.isNone(reply) ? 'timeout' : 'failed' });
            /** Both hear the same sentence, and the one that is done first goes on with the call. A card that is part of the processor can be the slower one. */
            const compare = Effect.fnUntraced(function* (gpu: typeof current, pcm16k: Uint8Array) {
                const cpu = current;
                rival = undefined;
                let hasFailed = false;
                const hearBy = (by: typeof current) =>
                    Effect.flatMap(hear(by, pcm16k), reply => {
                        if (Option.getOrNull(reply) !== null) return Effect.succeed({ by, reply });
                        if (by === gpu && letGos === before) {
                            hasFailed = true;
                            cardFailed(reply);
                        }
                        return Effect.fail(reply);
                    });
                const { by, reply } = yield* Effect.race(hearBy(cpu), hearBy(gpu)).pipe(Effect.catch(reply => Effect.succeed({ by: cpu, reply })));
                current = by;
                if (letGos === before && !hasFailed) log({ event: 'speechFaster', device: by.device });
                // Nobody waits for it.
                yield* Effect.forkIn(end((by === cpu ? gpu : cpu).speech), scope);
                return reply;
            });
            /** When the graphics card fails, the processor hears the same sentence again, and all that follow. */
            const hearSafely = Effect.fnUntraced(function* (pcm16k: Uint8Array) {
                if (rival) return yield* compare(rival, pcm16k);
                const reply = yield* hear(current, pcm16k);
                if (Option.getOrNull(reply) !== null || current.isOnCpu || letGos !== before) return reply;
                cardFailed(reply);
                yield* end(current.speech);
                const cpu = yield* Effect.option(Scope.provide(launch(true), scope));
                if (Option.isNone(cpu)) return reply;
                current = cpu.value;
                return yield* hear(current, pcm16k);
            });
            const transcribe: Transcribe = Effect.fnUntraced(function* (pcm16k) {
                const reply = yield* turn.withPermit(hearSafely(pcm16k));
                const text = Option.getOrNull(reply);
                if (text !== null) return text;
                const isStopped = Option.isSome(reply) && (yield* Deferred.isDone(current.isGone));
                return yield* new TranscriptionError(
                    isStopped
                        ? { message: 'Speech recognition stopped unexpectedly. Start a new session.', reason: 'stopped' }
                        : { message: 'This computer took too long to turn speech into text', reason: 'timeout' }
                );
            });
            return transcribe;
        });

        return LocalSpeech.of({
            model: SubscriptionRef.changes(state),
            download,
            remove,
            check,
            open: start,
            stop: Effect.all([FiberHandle.clear(downloading), letGo], { concurrency: 'unbounded', discard: true }).pipe(
                // Otherwise it would show a download for ever when the erase fails.
                Effect.andThen(SubscriptionRef.update(state, now => (now.status === 'loading' ? missing() : now)))
            ),
        });
    });

export const layer = Layer.effect(LocalSpeech, make({ startProcess }));
