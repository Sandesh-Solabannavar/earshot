import { existsSync, readFileSync, statSync } from 'node:fs';
import { connect as connectPlain, createServer } from 'node:net';
import { join } from 'node:path';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import type { EditorState } from '@earshot/contracts';
import { LINK_TLS, makeLineReader, type Pairing, readCode, readMessage, type TypeResult, writeMessage } from '@earshot/contracts/editorLink';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Stream from 'effect/Stream';
import { storage, until, withFolder } from '../../test/storage.ts';
import * as Settings from '../storage/Settings.ts';
import * as Editors from './Editors.ts';

const KEY = 'A'.repeat(43);
const OTHER_KEY = 'B'.repeat(43);

const withEditors = <A, E>(
    folder: string,
    test: Effect.Effect<A, E, Editors.Editors | Settings.Settings>,
    options: Parameters<typeof Editors.make>[0] = {}
) =>
    test.pipe(
        Effect.provide(Layer.effect(Editors.Editors, Editors.make({ port: 0, retryMs: 20, ...options })).pipe(Layer.provideMerge(storage(folder))))
    );

interface Window {
    readonly socket: TLSSocket;
    readonly got: Record<string, unknown>[];
    readonly pings: () => number;
}
/** Undefined when it was refused. */
const connect = ({ id, key, port }: Pick<Pairing, 'id' | 'key' | 'port'>, host = '127.0.0.1') =>
    Effect.callback<Window | undefined>(resume => {
        const socket = connectTls({
            ...LINK_TLS,
            host,
            port,
            pskCallback: () => ({ identity: id, psk: Buffer.from(key, 'base64url') }),
            checkServerIdentity: () => undefined,
        });
        const got: Record<string, unknown>[] = [];
        let pings = 0;
        const read = (line: string) => (line ? got.push(readMessage(line)!) : pings++);
        socket.setEncoding('utf8').on('data', makeLineReader(1e6, read, assert.fail));
        socket.on('error', () => {});
        socket.on('close', () => resume(Effect.succeed(undefined)));
        socket.on('secureConnect', () => resume(Effect.succeed({ socket, got, pings: () => pings })));
    });
const connected = (pairing: Pick<Pairing, 'id' | 'key' | 'port'>) => Effect.map(connect(pairing), window => (assert.isDefined(window), window!));

/** Pairs a computer, and gives what it connects with from then on. */
const pairAs = Effect.fnUntraced(function* (name: string, key = KEY) {
    const code = readCode(yield* (yield* Editors.Editors).pair)!;
    const { socket, got } = yield* connected(code);
    socket.write(writeMessage({ type: 'pair', name, key }));
    yield* until(() => socket.destroyed);
    assert.deepStrictEqual(got, [{ type: 'paired' }]);
    return { ...code, key };
});
/** Follows the state. */
const watch = Effect.gen(function* () {
    let state: EditorState = { computers: [], error: '' };
    yield* Effect.forkChild(Stream.runForEach((yield* Editors.Editors).state, now => Effect.sync(() => void (state = now))));
    return () => state;
});
const areConnected = (state: EditorState) => state.computers.map(({ isConnected }) => isConnected);
const isOpen = (port: number, host = '127.0.0.1') =>
    Effect.callback<boolean>(resume => {
        const socket = connectPlain({ port, host });
        socket.on('connect', () => (socket.destroy(), resume(Effect.succeed(true))));
        socket.on('error', () => resume(Effect.succeed(false)));
    });

it.live(
    'pairs once with a code, and then types with a key that was never in it',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const state = yield* watch;
                const pairing = yield* pairAs('Laptop');
                assert.deepStrictEqual(state(), { computers: [{ id: pairing.id, name: 'Laptop', isConnected: false }], error: '' });

                const window = yield* connected(pairing);
                yield* until(() => areConnected(state())[0] === true);
                const typing = yield* Effect.forkChild(editors.type('const a = "ä";\n'));
                yield* until(() => window.got.length === 1);
                assert.deepStrictEqual(window.got, [{ type: 'type', id: 1, text: 'const a = "ä";\n' }]);
                assert.isUndefined(typing.pollUnsafe());
                window.socket.write(writeMessage({ type: 'result', id: 1, result: 'done' }));
                yield* Fiber.join(typing);

                window.socket.destroy();
                yield* until(() => areConnected(state())[0] === false);
            })
        )
    )
);

it.live(
    'a code works once, only the newest one does, and not for long',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const old = readCode(yield* editors.pair)!;
                const code = readCode(yield* editors.pair)!;
                assert.isUndefined(yield* connect(old));
                // Two that were quick: only one of them gets in.
                const windows = [yield* connected(code), yield* connected(code)];
                windows.forEach(({ socket }, index) => socket.write(writeMessage({ type: 'pair', name: `${index}`, key: index ? OTHER_KEY : KEY })));
                yield* until(() => windows.every(({ socket }) => socket.destroyed));
                assert.strictEqual(windows.flatMap(({ got }) => got).length, 1);
                assert.isUndefined(yield* connect(code));

                const late = readCode(yield* editors.pair)!;
                yield* until(() => false).pipe(Effect.timeoutOption(300));
                assert.isUndefined(yield* connect(late));
            }),
            { codeMs: 200 }
        )
    )
);

it.live(
    'with the key of a code nothing but pairing works',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const { socket } = yield* connected(readCode(yield* editors.pair)!);
                socket.write(writeMessage({ type: 'focus' }));
                socket.write(`${JSON.stringify({ type: 'pair', name: 'Laptop', key: 'short' })}\n`);
                assert.include((yield* Effect.flip(editors.type('a'))).message, 'not connected');
                assert.isFalse(existsSync(join(folder, 'editors.json')));
            })
        )
    )
);

it.live(
    'refuses a wrong key, an unknown computer, and whatever is no VS Code, and goes on for the others',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const pairing = yield* pairAs('Laptop');
                assert.isUndefined(yield* connect({ ...pairing, key: OTHER_KEY }));
                assert.isUndefined(yield* connect({ ...pairing, id: '0'.repeat(16) }));
                // The website of an attacker, or a scan of the network.
                const strange = connectPlain({ port: pairing.port, host: '127.0.0.1' }).on('error', () => {});
                strange.write('GET / HTTP/1.1\r\n\r\n');
                const noKey = connectTls({ port: pairing.port, host: '127.0.0.1', rejectUnauthorized: false }).on('error', () => {});
                yield* until(() => strange.destroyed && noKey.destroyed);
                yield* connected(pairing);
            })
        )
    )
);

it.live(
    'throws out who sends too much, and does not mind words it does not know',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const state = yield* watch;
                const pairing = yield* pairAs('Laptop');
                const strange = yield* connected(pairing);
                strange.socket.write(
                    'null\n[]\n{"type":"run","command":"ls"}\nnot json\n{"type":"result","id":7,"result":"done"}\n{"type":"pair"}\n'
                );
                const flood = yield* connected(pairing);
                flood.socket.write('x'.repeat(200_000));
                yield* until(() => flood.socket.destroyed);
                assert.isFalse(strange.socket.destroyed);
                assert.deepStrictEqual(areConnected(state()), [true]);
            })
        )
    )
);

it.live(
    'types in the window the user was in last, on whichever computer',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const state = yield* watch;
                const windows = [yield* connected(yield* pairAs('One')), yield* connected(yield* pairAs('Two', OTHER_KEY))];
                yield* until(() => areConnected(state()).every(Boolean));
                for (const [turn, index] of [1, 0, 1].entries()) {
                    windows[index]!.socket.write(writeMessage({ type: 'focus' }));
                    yield* Effect.sleep(50);
                    const typing = yield* Effect.forkChild(editors.type(`${turn}`));
                    yield* until(() => windows[index]!.got.at(-1)?.text === `${turn}`);
                    windows[index]!.socket.write(writeMessage({ type: 'result', id: turn + 1, result: 'done' }));
                    yield* Fiber.join(typing);
                }
            })
        )
    )
);

it.live.each([
    ['done', undefined],
    ['stopped', undefined],
    ['busy', 'still typing'],
    ['noFile', 'No file is open'],
    ['failed', 'could not change'],
    ['changed', 'not the one the AI has read'],
    ['lost', 'connection to VS Code broke'],
] as [TypeResult | 'lost', string | undefined][])('says what came of it: %s', ([result, message]) =>
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const { socket, got } = yield* connected(yield* pairAs('Laptop'));
                yield* until(() => socket.authorized);
                yield* Effect.sleep(50);
                const typing = yield* Effect.forkChild(Effect.exit((yield* Editors.Editors).type('a')));
                yield* until(() => got.length === 1);
                if (result === 'lost') socket.destroy();
                else socket.write(writeMessage({ type: 'result', id: 1, result }));
                const exit = yield* Fiber.join(typing);
                if (message === undefined) assert.strictEqual(exit._tag, 'Success');
                else assert.include(JSON.stringify(exit), message);
            })
        )
    )()
);

it.live(
    'a computer that is removed is thrown out at once and cannot come back, and the others stay',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const state = yield* watch;
                const pairings = [yield* pairAs('One'), yield* pairAs('Two', OTHER_KEY)];
                const windows = [yield* connected(pairings[0]!), yield* connected(pairings[1]!)];
                yield* editors.remove(pairings[0]!.id);
                yield* until(() => windows[0]!.socket.destroyed);
                assert.isUndefined(yield* connect(pairings[0]!));
                yield* until(() => state().computers.length === 1 && state().computers[0]!.isConnected);
                assert.isFalse(windows[1]!.socket.destroyed);
                assert.notInclude(readFileSync(join(folder, 'editors.json'), 'utf8'), KEY);

                // Without anybody who could connect it does not listen.
                yield* editors.remove(pairings[1]!.id);
                assert.isFalse(yield* isOpen(pairings[0]!.port));
            })
        )
    )
);

it.live(
    'knows its computers again after a restart, in a file that only the user can read',
    withFolder(folder =>
        Effect.gen(function* () {
            const { id, key } = yield* withEditors(folder, pairAs('Laptop'));
            const path = join(folder, 'editors.json');
            if (process.platform !== 'win32') assert.strictEqual(statSync(path).mode & 0o777, 0o600);
            yield* withEditors(
                folder,
                Effect.gen(function* () {
                    const { port } = readCode(yield* (yield* Editors.Editors).pair)!;
                    yield* connected({ id, key, port });
                })
            );
        })
    )
);

it.live(
    'only this computer can connect until the user allows others, and again after that',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const settings = yield* Settings.Settings;
                // Also this computer, but not the address it listens at.
                const other = '127.0.0.2';
                const own = readCode(yield* editors.pair)!;
                assert.deepStrictEqual(own.addresses, ['127.0.0.1']);
                assert.isFalse(yield* isOpen(own.port, other));

                yield* settings.update({ otherComputers: true });
                yield* Effect.sleep(100);
                const all = readCode(yield* editors.pair)!;
                assert.strictEqual(all.addresses[0], '127.0.0.1');
                assert.isTrue(yield* isOpen(all.port, other));

                yield* settings.update({ otherComputers: false });
                yield* Effect.sleep(100);
                const again = readCode(yield* editors.pair)!;
                assert.isFalse(yield* isOpen(again.port, other));
            })
        )
    )
);

it.live(
    'says so when another program has the port, and connects as soon as it is free',
    withFolder(folder =>
        Effect.gen(function* () {
            yield* withEditors(folder, pairAs('Laptop'));
            const other = createServer().listen(0, '127.0.0.1');
            yield* until(() => other.listening);
            const { port } = other.address() as { port: number };
            yield* withEditors(
                folder,
                Effect.gen(function* () {
                    const state = yield* watch;
                    yield* until(() => state().error.includes(`another program uses port ${port}`));
                    assert.include((yield* Effect.flip((yield* Editors.Editors).pair)).message, 'another program');
                    other.close();
                    yield* until(() => state().error === '');
                    assert.isTrue(yield* isOpen(port));
                }),
                { port }
            );
        })
    )
);

it.live(
    'notices a VS Code that fell silent, and keeps one that answers',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const pairing = yield* pairAs('Laptop');
                const silent = yield* connected(pairing);
                const awake = yield* connected(pairing);
                const answering = setInterval(() => awake.socket.write('\n'), 20);
                yield* until(() => silent.socket.destroyed);
                yield* until(() => awake.pings() > 10);
                clearInterval(answering);
                assert.isFalse(awake.socket.destroyed);
            }),
            { pingMs: 50, silenceMs: 300 }
        )
    )
);

const VERSION = 'a'.repeat(64);
const FILE = { name: 'demo.ts', text: 'const a = "ä";\n', version: VERSION };

it.live(
    'reads the open file, and says for which version a text is',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                assert.isUndefined(yield* editors.read);
                const { socket, got } = yield* connected(yield* pairAs('Laptop'));
                socket.write(writeMessage({ type: 'canRead' }));
                yield* Effect.sleep(50);
                /** What comes of a reading when VS Code sends this. */
                const readWith = Effect.fnUntraced(function* (...replies: ((id: number) => object)[]) {
                    const count = got.length;
                    const reading = yield* Effect.forkChild(Effect.result(editors.read));
                    yield* until(() => got.length === count + 1);
                    const { type, id } = got.at(-1)!;
                    assert.strictEqual(type, 'read');
                    for (const reply of replies) socket.write(`${JSON.stringify(reply(id as number))}\n`);
                    const result = yield* Fiber.join(reading);
                    return result._tag === 'Success' ? result.success : result.failure.message;
                });
                // Those that are no file do not count.
                const wrong = [{ version: '1' }, { text: 1 }, { name: undefined }, { text: 'x'.repeat(20_001) }];
                const file =
                    (change = {}) =>
                    (id: number) => ({ type: 'file', id, ...FILE, ...change });
                assert.deepStrictEqual(yield* readWith(...wrong.map(file), file()), FILE);
                const result = (result: TypeResult) => (id: number) => ({ type: 'result', id, result });
                assert.isUndefined(yield* readWith(result('noFile')));
                assert.include(yield* readWith(result('tooLong')), 'up to 20,000 characters');
                assert.include(yield* readWith(result('busy')), 'still typing');
                // It sends nothing.
                assert.include(yield* readWith(), 'in time');
                // The question can come before the first words of an extension that has just connected.
                const early = yield* connected(yield* pairAs('New', OTHER_KEY));
                early.socket.write(writeMessage({ type: 'focus' }));
                yield* Effect.sleep(50);
                const reading = yield* Effect.forkChild(editors.read);
                yield* until(() => early.got.length === 1);
                early.socket.write(writeMessage({ type: 'canRead' }));
                early.socket.write(writeMessage({ type: 'file', id: early.got[0]!.id as number, ...FILE }));
                assert.deepStrictEqual(yield* Fiber.join(reading), FILE);
                const cut = yield* Effect.forkChild(Effect.flip(editors.read));
                yield* until(() => early.got.length === 2);
                early.socket.destroy();
                assert.include((yield* Fiber.join(cut)).message, 'broke');

                const typing = yield* Effect.forkChild(editors.type('b', VERSION));
                yield* until(() => got.at(-1)!.type === 'type');
                const { id, ...rest } = got.at(-1)!;
                assert.deepStrictEqual(rest, { type: 'type', text: 'b', version: VERSION });
                socket.write(writeMessage({ type: 'result', id: id as number, result: 'done' }));
                yield* Fiber.join(typing);
            })
        )
    )
);

it.live(
    'an older extension gets nothing it would take for something else',
    withFolder(folder =>
        withEditors(
            folder,
            Effect.gen(function* () {
                const editors = yield* Editors.Editors;
                const { got } = yield* connected(yield* pairAs('Laptop'));
                yield* Effect.sleep(50);
                assert.include((yield* Effect.flip(editors.read)).message, 'too old');
                assert.include((yield* Effect.flip(editors.type('all of the file', VERSION))).message, 'too old');
                // The next question does not wait for it again.
                assert.include((yield* Effect.flip(editors.read)).message, 'too old');
                // It does not know this word, and does nothing.
                assert.deepStrictEqual(got, [{ type: 'read', id: 1 }]);
            })
        )
    )
);
