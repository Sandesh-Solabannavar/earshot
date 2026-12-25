import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AppError, type SpeechModel } from '@earshot/contracts';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { vi } from 'vitest';
import { isWindows } from '../../test/programs.ts';
import { settle, storage, until, withFolder } from '../../test/storage.ts';
import { Log, type LogEntry } from '../log.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import * as LocalSpeech from './LocalSpeech.ts';
import type { SpeechRequest } from './speechProcess.ts';

/** Stands in for Electron's process.parentPort. */
const desktop = vi.hoisted(() => {
    const asked: number[] = [];
    const listeners: ((event: { data: unknown; ports: unknown[] }) => void)[] = [];
    const parentPort = {
        postMessage: ({ id }: { id: number }) => void asked.push(id),
        on: (_: 'message', listener: (typeof listeners)[number]) => void listeners.push(listener),
    };
    Object.assign(process, { parentPort });
    return { asked, listeners };
});

const FILE = Buffer.alloc(3_000_000, 'speech');
/** The real name: `storage` has a second one of the service, which deletes the files of other models. */
const NAME = 'cohere-transcribe-2.0-nano-Q4_K_M.gguf';

/** Where the model comes from. The test sends the parts of the file. */
const serve = Effect.gen(function* () {
    const requests: ServerResponse[] = [];
    const server = createServer((_, reply) => void requests.push(reply));
    yield* Effect.acquireRelease(
        Effect.promise(() => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))),
        () => Effect.sync(() => (server.closeAllConnections(), server.close()))
    );
    const address = server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' ? address?.port : ''}/`;
    return { requests, model: { url, file: NAME, bytes: FILE.length, sha256: createHash('sha256').update(FILE).digest('hex') } };
});

/** The process of the model. The test answers what it is asked. */
function makeProcess() {
    const sent: SpeechRequest[] = [];
    const listeners = { message: (_: { data: unknown }) => {}, close: () => {} };
    let kills = 0;
    const port = {
        postMessage: (message: unknown) => void sent.push(message as SpeechRequest),
        on: (name: 'message' | 'close', listener: () => void) => void Object.assign(listeners, { [name]: listener }),
        start() {},
        close() {},
    } as LocalSpeech.SpeechProcess['port'];
    return {
        speech: { port, kill: () => void kills++ },
        kills: () => kills,
        sent,
        reply: (id: number, text: string | null) =>
            Effect.andThen(
                Effect.sync(() => listeners.message({ data: { id, text } })),
                settle
            ),
        crash: Effect.andThen(
            Effect.sync(() => listeners.close()),
            settle
        ),
    };
}

type Model = Effect.Success<typeof serve>['model'];
const withSpeech = <A, E>(
    folder: string,
    test: Effect.Effect<A, E, LocalSpeech.LocalSpeech | JsonFiles | Scope.Scope>,
    { model, speech = makeProcess().speech, gpu }: { model: Model; speech?: LocalSpeech.SpeechProcess; gpu?: LocalSpeech.SpeechProcess }
) =>
    test.pipe(
        Effect.scoped,
        Effect.provide(
            Layer.effect(
                LocalSpeech.LocalSpeech,
                LocalSpeech.make({
                    model,
                    startProcess: isCpuOnly =>
                        isCpuOnly ? Effect.succeed(speech) : gpu ? Effect.succeed(gpu) : Effect.fail(new AppError({ message: 'No graphics card' })),
                })
            ).pipe(Layer.provideMerge(storage(folder)))
        )
    );

/** Begins a download, and keeps the states that a page would see. */
const beginDownload = Effect.gen(function* () {
    const { model, download } = yield* LocalSpeech.LocalSpeech;
    const seen: SpeechModel[] = [];
    yield* Effect.forkChild(Stream.runForEach(model, state => Effect.sync(() => void seen.push(state))));
    yield* settle;
    yield* download;
    return seen;
});
const last = (seen: SpeechModel[]) => seen.at(-1)!;
const listOf = (folder: string) => (existsSync(join(folder, 'speech')) ? readdirSync(join(folder, 'speech')) : []);
const saveModel = (folder: string) => {
    mkdirSync(join(folder, 'speech'), { recursive: true });
    writeFileSync(join(folder, 'speech', NAME), FILE);
};

it.effect(
    'downloads the model once, says how far it is, and finds it again after a restart',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model, requests } = yield* serve;
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const { download, check } = yield* LocalSpeech.LocalSpeech;
                    const seen = yield* beginDownload;
                    assert.deepStrictEqual(last(seen), { status: 'loading', megabytes: 0, error: '' });
                    yield* download;
                    yield* until(() => requests.length === 1);
                    requests[0]!.write(FILE.subarray(0, 2_000_000));
                    yield* until(() => last(seen).megabytes === 2);
                    assert.strictEqual(
                        (yield* Effect.flip(check('en-US'))).message,
                        'Listening needs the speech model. Download it in Settings, then start again.'
                    );
                    requests[0]!.end(FILE.subarray(2_000_000));
                    yield* until(() => last(seen).status === 'ready');
                    yield* download;
                    yield* check('en-US');
                }),
                { model }
            );
            assert.lengthOf(requests, 1);
            assert.isTrue(readFileSync(join(folder, 'speech', NAME)).equals(FILE));
            if (!isWindows) assert.strictEqual(statSync(join(folder, 'speech', NAME)).mode & 0o777, 0o600);

            // Left of a crash, or of an older version with another model.
            writeFileSync(join(folder, 'speech', `${NAME}.part`), 'half');
            writeFileSync(join(folder, 'speech', 'old.gguf'), 'old');
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const state = Option.getOrThrow(yield* Stream.runHead((yield* LocalSpeech.LocalSpeech).model));
                    assert.strictEqual(state.status, 'ready');
                    assert.deepStrictEqual(listOf(folder), [NAME]);
                }),
                { model }
            );
        }).pipe(Effect.scoped)
    )
);

const STOPPED = 'The download stopped. Check your internet connection and try again.';
const WRONG = 'The downloaded file is not the right one, so it was deleted. Try again later.';
const FAILURES: [string, string, (reply: ServerResponse) => void][] = [
    ['an error of the server', STOPPED, reply => void reply.writeHead(503).end()],
    ['a lost connection', STOPPED, reply => void reply.write(FILE.subarray(0, 1000), () => reply.destroy())],
    ['an end before all of it', STOPPED, reply => void reply.end(FILE.subarray(0, 1000))],
    ['another file of the same size', WRONG, reply => void reply.end(Buffer.alloc(FILE.length, 'x'))],
    ['a file that is too long', WRONG, reply => void reply.end(Buffer.concat([FILE, Buffer.from('x')]))],
];
it.effect.each(FAILURES)('%s is reported, leaves nothing, and can be tried again', ([, message, answer]) =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { model, requests } = yield* serve;
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const seen = yield* beginDownload;
                    yield* until(() => requests.length === 1);
                    answer(requests[0]!);
                    yield* until(() => last(seen).status === 'missing');
                    assert.deepStrictEqual(last(seen), { status: 'missing', megabytes: 0, error: message });
                    assert.deepStrictEqual(listOf(folder), []);

                    yield* (yield* LocalSpeech.LocalSpeech).download;
                    yield* until(() => requests.length === 2);
                    requests[1]!.end(FILE);
                    yield* until(() => last(seen).status === 'ready');
                }),
                { model }
            );
        }).pipe(Effect.scoped)
    )()
);

it.effect(
    'remove stops a download, and deletes the model',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model, requests } = yield* serve;
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const { download, remove } = yield* LocalSpeech.LocalSpeech;
                    const seen = yield* beginDownload;
                    yield* until(() => requests.length === 1);
                    requests[0]!.write(FILE.subarray(0, 2_000_000));
                    yield* until(() => last(seen).megabytes === 2);
                    yield* remove;
                    yield* settle;
                    assert.deepStrictEqual(last(seen), { status: 'missing', megabytes: 0, error: '' });
                    assert.deepStrictEqual(listOf(folder), []);
                    yield* until(() => requests[0]!.destroyed);

                    yield* download;
                    yield* until(() => requests.length === 2);
                    requests[1]!.end(FILE);
                    yield* until(() => last(seen).status === 'ready');
                    yield* remove;
                    yield* settle;
                    assert.strictEqual(last(seen).status, 'missing');
                    assert.deepStrictEqual(listOf(folder), []);
                }),
                { model }
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'an erase stops a download, and no other can begin',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model, requests } = yield* serve;
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const { download, stop } = yield* LocalSpeech.LocalSpeech;
                    const { erase } = yield* JsonFiles;
                    const seen = yield* beginDownload;
                    yield* until(() => requests.length === 1);
                    requests[0]!.write(FILE.subarray(0, 2_000_000));
                    yield* until(() => last(seen).megabytes === 2);
                    yield* erase(stop);
                    assert.deepStrictEqual(listOf(folder), []);
                    assert.include((yield* Effect.flip(download)).message, 'All data is being deleted');
                    yield* settle;
                    assert.strictEqual(last(seen).status, 'missing');
                    assert.lengthOf(requests, 1);
                }),
                { model }
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'the process gets the model and then the sentences, and is killed with the scope',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model } = yield* serve;
            const { speech, kills, sent, reply, crash } = makeProcess();
            saveModel(folder);
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const { open } = yield* LocalSpeech.LocalSpeech;
                    const scope = yield* Scope.make();
                    const opening = yield* Effect.forkChild(Scope.provide(open('cmn-CN', true), scope));
                    yield* until(() => sent.length === 1);
                    assert.deepStrictEqual(sent, [{ id: 1, work: { model: join(folder, 'speech', NAME) } }]);
                    yield* reply(1, 'cpu');
                    const transcribe = yield* Fiber.join(opening);

                    // A part of a larger buffer, as the sound comes.
                    const first = yield* Effect.forkChild(transcribe(new Uint8Array([9, 1, 2, 9]).subarray(1, 3)));
                    const second = yield* Effect.forkChild(transcribe(new Uint8Array([3, 4])));
                    yield* settle;
                    assert.strictEqual(sent.length, 2);
                    yield* reply(2, 'One.');
                    yield* until(() => sent.length === 3);
                    assert.deepStrictEqual(
                        sent.slice(1).map(({ id, work }) => [id, 'pcm16k' in work && [work.language, [...new Uint8Array(work.pcm16k.buffer)]]]),
                        [
                            [2, ['zh', [1, 2]]],
                            [3, ['zh', [3, 4]]],
                        ]
                    );
                    yield* reply(3, null);
                    assert.strictEqual(yield* Fiber.join(first), 'One.');
                    assert.strictEqual((yield* Effect.flip(Fiber.join(second))).message, 'This computer took too long to turn speech into text');

                    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
                    yield* until(() => kills() === 1);
                    // Still there, so that its file cannot be deleted on Windows.
                    assert.isUndefined(closing.pollUnsafe());
                    yield* crash;
                    yield* Fiber.join(closing);
                }),
                { model, speech }
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a process that crashes is reported, at its start and later',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model } = yield* serve;
            saveModel(folder);
            const atStart = makeProcess();
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const opening = yield* Effect.forkChild((yield* LocalSpeech.LocalSpeech).open('en', true));
                    yield* until(() => atStart.sent.length === 1);
                    yield* atStart.crash;
                    assert.include((yield* Effect.flip(Fiber.join(opening))).message, 'did not start');
                }),
                { model, speech: atStart.speech }
            );
            const later = makeProcess();
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const opening = yield* Effect.forkChild((yield* LocalSpeech.LocalSpeech).open('en', true));
                    yield* until(() => later.sent.length === 1);
                    yield* later.reply(1, 'cpu');
                    const transcribe = yield* Fiber.join(opening);
                    const waiting = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
                    yield* settle;
                    yield* later.crash;
                    const message = 'Speech recognition stopped unexpectedly. Start a new session.';
                    assert.strictEqual((yield* Effect.flip(Fiber.join(waiting))).message, message);
                    assert.strictEqual((yield* Effect.flip(transcribe(new Uint8Array(2)))).message, message);
                }),
                { model, speech: later.speech }
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a process that no longer reacts does not hold up a sentence or a start for ever',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model } = yield* serve;
            saveModel(folder);
            const { speech, kills, sent, reply, crash } = makeProcess();
            // As the system does it.
            const killable = { ...speech, kill: () => (speech.kill(), void Effect.runFork(crash)) };
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const { open } = yield* LocalSpeech.LocalSpeech;
                    const opening = yield* Effect.forkChild(Effect.scoped(open('en', true)));
                    yield* until(() => sent.length === 1);
                    yield* TestClock.adjust('30 seconds');
                    assert.include((yield* Effect.flip(Fiber.join(opening))).message, 'did not start');
                    assert.strictEqual(kills(), 1);

                    const again = yield* Effect.forkChild(open('en', true));
                    yield* until(() => sent.length === 2);
                    yield* reply(1, 'cpu');
                    const transcribe = yield* Fiber.join(again);
                    // The limit is for one sentence, not for those before it.
                    const slow = yield* Effect.forkChild(
                        Effect.all(
                            Array.from({ length: 4 }, () => transcribe(new Uint8Array(2))),
                            { concurrency: 'unbounded' }
                        )
                    );
                    for (const id of [2, 3, 4, 5]) {
                        yield* until(() => sent.at(-1)?.id === id);
                        yield* TestClock.adjust('9 seconds');
                        yield* reply(id, `${id}`);
                    }
                    assert.deepStrictEqual(yield* Fiber.join(slow), ['2', '3', '4', '5']);

                    const stuck = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
                    yield* until(() => sent.at(-1)?.id === 6);
                    const behind = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
                    yield* settle;
                    yield* TestClock.adjust('30 seconds');
                    assert.strictEqual((yield* Effect.flip(Fiber.join(stuck))).message, 'This computer took too long to turn speech into text');
                    assert.include((yield* Effect.flip(Fiber.join(behind))).message, 'stopped unexpectedly');
                    assert.strictEqual(kills(), 2);
                }),
                { model, speech: killable }
            );
            assert.strictEqual(kills(), 2);
        }).pipe(Effect.scoped)
    )
);

/** A call that has begun on the processor, while a graphics card gets ready. */
const withGpu = (
    test: (call: {
        readonly folder: string;
        readonly cpu: ReturnType<typeof makeProcess>;
        readonly gpu: ReturnType<typeof makeProcess>;
        /** Ends when `by` has answered. */
        readonly hear: (sound: number, by: 'cpu' | 'gpu') => Effect.Effect<void>;
        readonly transcribe: Effect.Success<ReturnType<LocalSpeech.LocalSpeech['Service']['open']>>;
        /** The graphics card gets ready, and is the first one to be done with the next sentence. */
        readonly takeOver: Effect.Effect<void>;
    }) => Effect.Effect<void, unknown, LocalSpeech.LocalSpeech | Scope.Scope>
) =>
    withFolder(folder =>
        Effect.gen(function* () {
            const { model } = yield* serve;
            saveModel(folder);
            const [cpu, gpu] = [makeProcess(), makeProcess()];
            // As the system does it.
            const killable = ({ speech, crash }: typeof cpu) => ({ ...speech, kill: () => (speech.kill(), void Effect.runFork(crash)) });
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const opening = yield* Effect.forkChild((yield* LocalSpeech.LocalSpeech).open('de', true));
                    yield* until(() => cpu.sent.length === 1);
                    // One after the other: together they would make the start slower.
                    assert.lengthOf(gpu.sent, 0);
                    yield* cpu.reply(1, 'cpu');
                    const transcribe = yield* Fiber.join(opening);
                    yield* until(() => gpu.sent.length === 1);
                    assert.deepStrictEqual(gpu.sent[0]!.work, { model: join(folder, 'speech', NAME) });
                    const hear = Effect.fnUntraced(function* (sound: number, by: 'cpu' | 'gpu') {
                        const { sent, reply } = by === 'cpu' ? cpu : gpu;
                        const before = sent.length;
                        const hearing = yield* Effect.forkChild(transcribe(new Uint8Array([sound, sound])));
                        yield* until(() => sent.length > before);
                        const { id, work } = sent.at(-1)!;
                        assert.deepStrictEqual('pcm16k' in work && [work.language, ...work.pcm16k], ['de', sound, sound]);
                        yield* reply(id, `${sound}`);
                        assert.strictEqual(yield* Effect.orDie(Fiber.join(hearing)), `${sound}`);
                    });
                    const takeOver = Effect.gen(function* () {
                        yield* gpu.reply(1, 'gpu');
                        yield* hear(0, 'gpu');
                        yield* until(() => cpu.kills() === 1);
                    });
                    yield* test({ folder, cpu, gpu, hear, transcribe, takeOver });
                }),
                { model, speech: killable(cpu), gpu: killable(gpu) }
            );
        }).pipe(Effect.scoped)
    );

it.effect(
    'without the graphics card nothing is started for it',
    withFolder(folder =>
        Effect.gen(function* () {
            const { model } = yield* serve;
            saveModel(folder);
            const [cpu, gpu] = [makeProcess(), makeProcess()];
            yield* withSpeech(
                folder,
                Effect.gen(function* () {
                    const opening = yield* Effect.forkChild((yield* LocalSpeech.LocalSpeech).open('en', false));
                    yield* until(() => cpu.sent.length === 1);
                    yield* cpu.reply(1, 'cpu');
                    yield* Fiber.join(opening);
                    yield* settle;
                    assert.lengthOf(gpu.sent, 0);
                    yield* cpu.crash;
                }),
                { model, speech: cpu.speech, gpu: gpu.speech }
            );
        }).pipe(Effect.scoped)
    )
);

it.effect(
    'a call begins on the processor, and a graphics card that is done first with a sentence takes over',
    withGpu(({ cpu, gpu, hear, transcribe }) =>
        Effect.gen(function* () {
            yield* hear(1, 'cpu');
            const during = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
            yield* until(() => cpu.sent.length === 3);
            // The first time it takes long.
            yield* TestClock.adjust('9 seconds');
            yield* gpu.reply(1, 'gpu');
            assert.strictEqual(cpu.kills(), 0);
            yield* cpu.reply(3, 'Whole.');
            assert.strictEqual(yield* Effect.orDie(Fiber.join(during)), 'Whole.');
            assert.strictEqual(cpu.kills(), 0);
            yield* hear(2, 'gpu');
            // Both had it.
            assert.deepStrictEqual(cpu.sent.at(-1)!.work, gpu.sent.at(-1)!.work);
            yield* until(() => cpu.kills() === 1);
            yield* hear(3, 'gpu');
            assert.strictEqual(gpu.kills(), 0);
            assert.lengthOf(cpu.sent, 4);
        })
    )
);

it.effect(
    'the call stays on the processor when that is done first, and the graphics card is given back',
    withGpu(({ cpu, gpu, hear }) =>
        Effect.gen(function* () {
            yield* gpu.reply(1, 'igpu');
            yield* hear(1, 'cpu');
            assert.lengthOf(gpu.sent, 2);
            yield* until(() => gpu.kills() === 1);
            yield* hear(2, 'cpu');
            assert.lengthOf(gpu.sent, 2);
            assert.strictEqual(cpu.kills(), 0);
        })
    )
);

it.effect(
    'the graphics card takes over when the processor fails while they are compared',
    withGpu(({ cpu, gpu, hear, transcribe }) =>
        Effect.gen(function* () {
            yield* gpu.reply(1, 'gpu');
            const hearing = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
            yield* until(() => gpu.sent.length === 2);
            yield* cpu.crash;
            yield* gpu.reply(2, 'Heard.');
            assert.strictEqual(yield* Effect.orDie(Fiber.join(hearing)), 'Heard.');
            yield* hear(1, 'gpu');
        })
    )
);

const NOT_READY: [string, (gpu: ReturnType<typeof makeProcess>) => Effect.Effect<void>][] = [
    ['there is no graphics card', gpu => gpu.reply(1, 'cpu')],
    ['it refuses the model', gpu => gpu.reply(1, null)],
    ['it crashes', gpu => gpu.crash],
    ['it hangs', () => TestClock.adjust('3 minutes')],
];
/** What a test wrote in the log. */
const logged = <A, E, R>(test: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const entries: LogEntry[] = [];
        yield* Effect.provideService(test, Log, entry => void entries.push(entry));
        return entries;
    });

it.effect('the log says what speech to text runs on, which one was faster, and when the graphics card fails', () =>
    Effect.gen(function* () {
        const entries = yield* logged(
            withGpu(({ cpu, gpu, transcribe, takeOver }) =>
                Effect.gen(function* () {
                    yield* TestClock.adjust('9 seconds');
                    yield* takeOver;
                    const hearing = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
                    yield* until(() => gpu.sent.length === 3);
                    yield* TestClock.adjust('5 seconds');
                    yield* until(() => cpu.sent.length === 3);
                    yield* cpu.reply(1, 'cpu');
                    yield* until(() => cpu.sent.length === 4);
                    yield* cpu.reply(2, 'A secret.');
                    yield* Fiber.join(hearing);
                })
            )()
        );
        assert.deepStrictEqual(entries, [
            { event: 'speechStart', device: 'cpu', isCpuOnly: true, ms: 0 },
            { event: 'speechStart', device: 'gpu', isCpuOnly: false, ms: 9000 },
            { event: 'speechFaster', device: 'gpu' },
            { event: 'speechCardFailed', reason: 'timeout' },
            { event: 'speechStart', device: 'cpu', isCpuOnly: true, ms: 0 },
        ]);
    })
);

const notStarted = { event: 'speechStart', device: 'none', isCpuOnly: false, ms: 0 } as const;
it.effect.each<[string, (gpu: ReturnType<typeof makeProcess>) => Effect.Effect<void, unknown, LocalSpeech.LocalSpeech>, boolean]>([
    ['the call ends', () => Effect.void, false],
    ['the model is removed', () => Effect.flatMap(LocalSpeech.LocalSpeech, ({ remove }) => remove), false],
    ['it refuses the model', gpu => gpu.reply(1, null), true],
    ['it crashes', gpu => gpu.crash, true],
    ['it hangs', () => TestClock.adjust('3 minutes'), true],
])('when %s before the graphics card is ready, the log calls that a problem only if it is one', ([, happen, isProblem]) =>
    Effect.gen(function* () {
        const entries = yield* logged(withGpu(({ gpu }) => Effect.andThen(happen(gpu), settle))());
        assert.deepStrictEqual(
            entries.map(entry => ({ ...entry, ms: 0 })),
            [{ event: 'speechStart', device: 'cpu', isCpuOnly: true, ms: 0 }, ...(isProblem ? [notStarted] : [])]
        );
    })
);

it.effect.each(NOT_READY)('the call stays on the processor when %s', ([, fail]) =>
    withGpu(({ cpu, gpu, hear }) =>
        Effect.gen(function* () {
            yield* fail(gpu);
            yield* settle;
            yield* hear(1, 'cpu');
            yield* hear(2, 'cpu');
            assert.strictEqual(cpu.kills(), 0);
            assert.lengthOf(gpu.sent, 1);
        })
    )()
);

const FAILS: [string, (gpu: ReturnType<typeof makeProcess>) => Effect.Effect<void>][] = [
    ['fails', gpu => gpu.reply(3, null)],
    ['crashes', gpu => gpu.crash],
    ['hangs', () => TestClock.adjust('5 seconds')],
];
it.effect.each(FAILS)('the processor hears the same sentence again when the graphics card %s in a call, and those after it', ([, fail]) =>
    withGpu(({ cpu, gpu, hear, transcribe, takeOver }) =>
        Effect.gen(function* () {
            yield* takeOver;
            const [lost, behind] = [
                yield* Effect.forkChild(transcribe(new Uint8Array([2, 2]))),
                yield* Effect.forkChild(transcribe(new Uint8Array([3, 3]))),
            ];
            yield* until(() => gpu.sent.length === 3);
            yield* fail(gpu);
            // A new one, which gets the model first.
            yield* until(() => cpu.sent.length === 3);
            yield* cpu.reply(1, 'cpu');
            yield* until(() => cpu.sent.length === 4);
            // The processor may be slower than a graphics card.
            yield* TestClock.adjust('9 seconds');
            yield* cpu.reply(2, 'Two.');
            yield* until(() => cpu.sent.length === 5);
            yield* cpu.reply(3, 'Three.');
            assert.deepStrictEqual(yield* Effect.orDie(Effect.all([Fiber.join(lost), Fiber.join(behind)])), ['Two.', 'Three.']);
            assert.deepStrictEqual(
                cpu.sent.slice(3).map(({ work }) => 'pcm16k' in work && [...work.pcm16k]),
                [
                    [2, 2],
                    [3, 3],
                ]
            );
            yield* hear(4, 'cpu');
            assert.lengthOf(gpu.sent, 3);
        })
    )()
);

it.effect.each<[string, (gpu: ReturnType<typeof makeProcess>) => Effect.Effect<void>, string]>([
    ['fails', gpu => gpu.reply(2, null), 'failed'],
    ['crashes', gpu => gpu.crash, 'failed'],
    ['hangs', () => TestClock.adjust('5 seconds'), 'timeout'],
])('the call stays on the processor when the graphics card %s while they are compared', ([, fail, reason]) =>
    Effect.gen(function* () {
        const entries = yield* logged(
            withGpu(({ cpu, gpu, hear, transcribe }) =>
                Effect.gen(function* () {
                    yield* gpu.reply(1, 'gpu');
                    const hearing = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
                    yield* until(() => gpu.sent.length === 2);
                    yield* fail(gpu);
                    yield* cpu.reply(2, 'Heard.');
                    assert.strictEqual(yield* Effect.orDie(Fiber.join(hearing)), 'Heard.');
                    yield* hear(1, 'cpu');
                    assert.lengthOf(gpu.sent, 2);
                    assert.strictEqual(cpu.kills(), 0);
                })
            )()
        );
        // Not that the processor was faster.
        assert.deepStrictEqual(entries.slice(2), [{ event: 'speechCardFailed', reason }] as LogEntry[]);
    })
);

it.effect(
    'a model that is removed while they are compared is reported once, and nothing starts again',
    withGpu(({ folder, cpu, gpu, transcribe }) =>
        Effect.gen(function* () {
            yield* gpu.reply(1, 'gpu');
            const hearing = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
            yield* until(() => gpu.sent.length === 2);
            yield* (yield* LocalSpeech.LocalSpeech).remove;
            assert.include((yield* Effect.flip(Fiber.join(hearing))).message, 'stopped unexpectedly');
            assert.lengthOf(cpu.sent, 2);
            assert.deepStrictEqual(listOf(folder), []);
        })
    )
);

it.effect(
    'the processor does not start again when the model is removed during a call',
    withGpu(({ folder, cpu, gpu, transcribe, takeOver }) =>
        Effect.gen(function* () {
            yield* takeOver;
            const hearing = yield* Effect.forkChild(transcribe(new Uint8Array(2)));
            yield* until(() => gpu.sent.length === 3);
            yield* (yield* LocalSpeech.LocalSpeech).remove;
            assert.include((yield* Effect.flip(Fiber.join(hearing))).message, 'stopped unexpectedly');
            assert.lengthOf(cpu.sent, 2);
            assert.deepStrictEqual(listOf(folder), []);
        })
    )
);

it.effect('a process that never comes, or comes too late, does not take the place of the next one', () =>
    Effect.gen(function* () {
        const killed = vi.spyOn(process, 'kill').mockReturnValue(true);
        yield* Effect.addFinalizer(() => Effect.sync(() => killed.mockRestore()));
        const { port } = makeProcess().speech;
        const arrive = (id: number) =>
            desktop.listeners.forEach(listener => listener({ data: { type: 'speech', id, pid: 1000 + id }, ports: [port] }));

        const [never, late, next] = yield* Effect.all(Array.from({ length: 3 }, () => Effect.forkChild(LocalSpeech.startProcess(false))));
        yield* until(() => desktop.asked.length === 3);
        assert.deepStrictEqual(desktop.asked, [1, 2, 3]);
        yield* Fiber.interrupt(never!);
        yield* Fiber.interrupt(late!);
        arrive(3);
        const speech = yield* Fiber.join(next!);
        assert.strictEqual(killed.mock.calls.length, 0);
        arrive(2);
        assert.deepStrictEqual(killed.mock.calls, [[1002, 'SIGKILL']]);
        speech.kill();
        assert.deepStrictEqual(killed.mock.calls.at(-1), [1003, 'SIGKILL']);
    }).pipe(Effect.scoped)
);
