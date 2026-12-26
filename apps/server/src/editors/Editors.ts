// VS Code connects to it, on this computer or, when the user allows it, on another one. The extension is in apps/vscode.
import { constants, randomBytes } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import { AppError, type EditorState } from '@earshot/contracts';
import {
    EDITOR_PORT,
    isAddress,
    isKey,
    isTypeResult,
    isVersion,
    LINK_TLS,
    makeLineReader,
    MAX_FILE,
    type OpenFile,
    PING_MS,
    readMessage,
    SILENCE_MS,
    type ToEditor,
    type TypeResult,
    writeCode,
    writeMessage,
} from '@earshot/contracts/editorLink';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { ServerConfig } from '../config.ts';
import { JsonFiles, toAppError } from '../storage/jsonFile.ts';
import * as Settings from '../storage/Settings.ts';

/** VS Code only sends a few words, and the open file. In JSON a letter can take six. */
const MAX_RECEIVED = 6 * MAX_FILE + 10_000;
const MAX_NAME = 60;
/** The question waits for the file. */
const READ_LIMIT = '2 seconds';
const CODE_MS = 10 * 60_000;

type Reply = TypeResult | OpenFile | 'lost';
const OLD_EXTENSION = 'The Earshot extension in VS Code is too old for this. Install the one from the newest version of Earshot.';
const PROBLEMS: Partial<Record<TypeResult | 'lost', string>> = {
    busy: 'VS Code is still typing. Press Esc there to stop it.',
    noFile: 'No file is open in VS Code. Open the one the code belongs in, click where it should go, and try again.',
    failed: 'VS Code could not change the open file. It may be read-only.',
    changed: 'The open file is not the one the AI has read: it was changed since, or another one is open. Ask again, and press the keys then.',
    lost: 'The connection to VS Code broke. Look there how far it came.',
};
/** Why there is no file for the AI. That none is open is no problem. */
const READ_PROBLEMS: Partial<Record<TypeResult | 'lost', string>> = {
    busy: 'VS Code is still typing, so the AI did not get the open file.',
    lost: 'The connection to VS Code broke, so the AI did not get the open file.',
    tooLong: `The open file is too long for the AI. It can have up to ${MAX_FILE.toLocaleString('en-US')} characters.`,
};

const Computer = Schema.Struct({ id: Schema.String, name: Schema.String, key: Schema.String.check(Schema.makeFilter(isKey)) });
type Computer = typeof Computer.Type;
const Saved = Schema.Struct({ computers: Schema.Array(Computer) });

/** One window of VS Code. */
interface Connection {
    readonly computer: string;
    readonly socket: TLSSocket;
    /** Who waits for what came of a request, by its number. */
    readonly waiting: Map<number, (reply: Reply) => void>;
    /** False for an older extension. Unknown until it says so, or does not answer. */
    canRead?: boolean;
}

export class Editors extends Context.Service<
    Editors,
    {
        /** Begins with the current one. */
        readonly state: Stream.Stream<EditorState>;
        /** Gives a new code. The one before it no longer works. */
        readonly pair: Effect.Effect<string, AppError>;
        /** Ends its connections too. */
        readonly remove: (id: string) => Effect.Effect<void, AppError>;
        /** Types in the window of VS Code that the user was in last. Ends with the typing. With a version, it turns that file into the text. */
        readonly type: (text: string, version?: string) => Effect.Effect<void, AppError>;
        /** What is open in the same window, or undefined without one. */
        readonly read: Effect.Effect<OpenFile | undefined, AppError>;
        /** For an erase: ends all connections. */
        readonly stop: Effect.Effect<void>;
    }
>()('earshot/editors/Editors') {}

/** Other computers find this one by its name or by one of its addresses, which can change. */
const findAddresses = () => {
    const found = Object.values(networkInterfaces()).flatMap(addresses => addresses ?? []);
    const others = found.filter(({ family, internal }) => family === 'IPv4' && !internal).map(({ address }) => address);
    return [hostname(), ...others].filter(isAddress);
};

export const make = ({ port = EDITOR_PORT, codeMs = CODE_MS, pingMs = PING_MS, silenceMs = SILENCE_MS, retryMs = 5000 } = {}) =>
    Effect.gen(function* () {
        const { configDir } = yield* ServerConfig;
        const { readJson, writeJson, keepConfigVersion, exclusive, refusal } = yield* JsonFiles;
        const settings = yield* Settings.Settings;
        const run = yield* FiberSet.makeRuntime<never>();
        const path = join(configDir, 'editors.json');
        const saved = yield* exclusive(readJson(path)).pipe(
            Effect.catch(error => Effect.as(Effect.logWarning(error.message), null)),
            Effect.map(Schema.decodeUnknownOption(Saved))
        );
        let computers: readonly Computer[] = Option.match(saved, { onNone: () => [], onSome: ({ computers }) => computers });
        /** The code that waits for its VS Code. */
        let pending: { readonly id: string; readonly key: string; readonly timer: NodeJS.Timeout } | undefined;
        let forOthers = (yield* settings.get).otherComputers;
        let listening: { readonly server: Server; readonly forOthers: boolean } | undefined;
        let error = '';
        /** Also those that have proved nothing yet. */
        const sockets = new Set<Socket>();
        /** The last one is the window the user was in last. */
        let connections: readonly Connection[] = [];
        let lastId = 0;
        /** Which key each one has proved. */
        const proven = new WeakMap<object, string>();

        const currentState = (): EditorState => ({
            computers: computers.map(({ id, name }) => ({ id, name, isConnected: connections.some(({ computer }) => computer === id) })),
            error,
        });
        const state = yield* SubscriptionRef.make(currentState());
        const publish = Effect.suspend(() => SubscriptionRef.set(state, currentState()));

        const keyOf = (id: string) => (pending?.id === id ? pending.key : computers.find(computer => computer.id === id)?.key);
        function forgetCode() {
            clearTimeout(pending?.timer);
            pending = undefined;
        }
        const save = Effect.fnUntraced(function* (next: readonly Computer[]) {
            yield* keepConfigVersion;
            yield* writeJson(path, { computers: next });
            computers = next;
        });

        /** A code works once: it gives way to a key that was never on a clipboard. */
        const add = (socket: TLSSocket, id: string, name: string, key: string) =>
            Effect.gen(function* () {
                if (pending?.id !== id) return void socket.destroy();
                yield* save([...computers, { id, name, key }]);
                // Not before that, or nobody could connect for a moment, and `refresh` would hang up.
                forgetCode();
                socket.end(writeMessage({ type: 'paired' }));
                yield* publish;
            }).pipe(
                exclusive,
                Effect.catch(({ message }) =>
                    Effect.suspend(() => {
                        socket.destroy();
                        error = message;
                        return publish;
                    })
                )
            );

        function accept(socket: TLSSocket) {
            const id = proven.get(socket);
            // It can have been removed in the meantime.
            if (id === undefined || !keyOf(id)) return void socket.destroy();
            const isNew = pending?.id === id;
            const connection: Connection = { computer: id, socket, waiting: new Map() };
            const receive = (line: string) => {
                // An empty line has nothing to say.
                const message = line && readMessage(line);
                if (!message) return;
                if (isNew) {
                    const { type, name, key } = message;
                    if (type === 'pair' && typeof name === 'string' && isKey(key)) run(add(socket, id, name.slice(0, MAX_NAME) || 'VS Code', key));
                    return;
                }
                if (message.type === 'focus') connections = [...connections.filter(other => other !== connection), connection];
                if (message.type === 'canRead') connection.canRead = true;
                if (typeof message.id !== 'number') return;
                const { name, text, version } = message;
                const tell = connection.waiting.get(message.id);
                if (message.type === 'result' && isTypeResult(message.result)) tell?.(message.result);
                if (message.type === 'file' && typeof name === 'string' && typeof text === 'string' && text.length <= MAX_FILE && isVersion(version))
                    tell?.({ name, text, version });
            };
            socket.setEncoding('utf8').on(
                'data',
                makeLineReader(MAX_RECEIVED, receive, () => socket.destroy())
            );
            if (isNew) return void socket.setTimeout(silenceMs, () => socket.destroy());
            // Not setTimeout of the socket, for which the own words count as well.
            let heardAt = performance.now();
            socket.on('data', () => (heardAt = performance.now()));
            const ping = setInterval(() => {
                if (performance.now() - heardAt > silenceMs) socket.destroy();
                else socket.write('\n');
            }, pingMs);
            // In front: the user has not been in it yet.
            connections = [connection, ...connections];
            socket.on('close', () => {
                clearInterval(ping);
                connections = connections.filter(other => other !== connection);
                connection.waiting.forEach(tell => tell('lost'));
                run(publish);
            });
            run(publish);
        }

        const open = (forOthers: boolean) =>
            Effect.callback<boolean>(resume => {
                const server = createServer(
                    {
                        ...LINK_TLS,
                        // With a ticket somebody could come back without the key, also after being removed.
                        secureOptions: constants.SSL_OP_NO_TICKET,
                        handshakeTimeout: 10_000,
                        pskCallback(socket, id) {
                            const key = keyOf(id);
                            if (key === undefined) return null;
                            proven.set(socket, id);
                            return Buffer.from(key, 'base64url');
                        },
                    },
                    accept
                );
                server.maxConnections = 100;
                server.on('connection', (socket: Socket) => {
                    sockets.add(socket);
                    socket.on('close', () => sockets.delete(socket));
                });
                server.on('secureConnection', socket => socket.on('error', () => {}));
                // A wrong key, or something that is no VS Code. Node closes it.
                server.on('tlsClientError', () => {});
                server.on('error', () => resume(Effect.succeed(false)));
                server.listen({ port, ...(!forOthers && { host: '127.0.0.1' }) }, () => {
                    listening = { server, forOthers };
                    resume(Effect.succeed(true));
                });
            });
        const close = Effect.callback<void>(resume => {
            if (!listening) return resume(Effect.void);
            const { server } = listening;
            listening = undefined;
            server.close(() => resume(Effect.void));
            sockets.forEach(socket => socket.destroy());
        });

        const turn = yield* Semaphore.make(1);
        /** Listens only while somebody can connect, and to other computers only when they may. */
        const refresh = Effect.gen(function* () {
            const isNeeded = !refusal() && (computers.length > 0 || pending !== undefined);
            if (isNeeded ? listening?.forOthers === forOthers : !listening) return;
            yield* close;
            const isOpen = !isNeeded || (yield* open(forOthers));
            error = isOpen ? '' : `VS Code cannot connect, because another program uses port ${port}. Close it, or restart this computer.`;
            yield* publish;
        }).pipe(Effect.uninterruptible, turn.withPermit);

        yield* Effect.addFinalizer(() => Effect.andThen(Effect.sync(forgetCode), close));
        // Another program can let go of the port, and an erase can fail.
        yield* refresh.pipe(Effect.andThen(Effect.sleep(retryMs)), Effect.forever, Effect.forkScoped);
        yield* settings.changes.pipe(
            Stream.runForEach(({ otherComputers }) => {
                forOthers = otherComputers;
                return refresh;
            }),
            Effect.forkScoped({ startImmediately: true })
        );

        const pair = Effect.gen(function* () {
            const refused = refusal();
            if (refused) return yield* refused;
            forgetCode();
            const id = randomBytes(8).toString('hex');
            const key = randomBytes(32).toString('base64url');
            const timer = setTimeout(() => {
                forgetCode();
                run(refresh);
            }, codeMs);
            pending = { id, key, timer };
            yield* refresh;
            if (!listening) {
                forgetCode();
                return yield* new AppError({ message: error });
            }
            const { port } = listening.server.address() as AddressInfo;
            return writeCode({ id, key, port, addresses: ['127.0.0.1', ...(forOthers ? findAddresses() : [])] });
        });

        const remove = Effect.fn('Editors.remove')(
            function* (id: string) {
                yield* save(computers.filter(computer => computer.id !== id));
                connections.filter(({ computer }) => computer === id).forEach(({ socket }) => socket.destroy());
                yield* publish;
            },
            exclusive,
            Effect.mapError(toAppError),
            Effect.andThen(refresh)
        );

        const request = ({ waiting, socket }: Connection, describe: (id: number) => ToEditor) =>
            Effect.callback<Reply>(resume => {
                const id = ++lastId;
                waiting.set(id, reply => (waiting.delete(id), resume(Effect.succeed(reply))));
                socket.write(writeMessage(describe(id)));
                return Effect.sync(() => void waiting.delete(id));
            });

        const read = Effect.gen(function* () {
            const connection = connections.at(-1);
            if (!connection) return;
            if (connection.canRead === false) return yield* new AppError({ message: OLD_EXTENSION });
            const reply = yield* Effect.timeoutOption(
                request(connection, id => ({ type: 'read', id })),
                READ_LIMIT
            );
            if (Option.isNone(reply)) {
                connection.canRead ??= false;
                return yield* new AppError({ message: connection.canRead ? 'VS Code did not give the open file in time.' : OLD_EXTENSION });
            }
            if (typeof reply.value !== 'string') return reply.value;
            const message = READ_PROBLEMS[reply.value];
            if (message) return yield* new AppError({ message });
            return;
        });

        const type = Effect.fn('Editors.type')(function* (text: string, version?: string) {
            const connection = connections.at(-1);
            if (!connection) {
                const message = 'VS Code is not connected. Open it, or connect it in Settings, under VS Code.';
                return yield* new AppError({ message });
            }
            // It would type all of it at the cursor.
            if (version !== undefined && !connection.canRead) return yield* new AppError({ message: OLD_EXTENSION });
            const reply = yield* request(connection, id => ({ type: 'type', id, text, version }));
            const message = typeof reply === 'string' ? PROBLEMS[reply] : PROBLEMS.failed;
            if (message) return yield* new AppError({ message });
        });

        return Editors.of({
            state: SubscriptionRef.changes(state),
            pair,
            remove,
            type,
            read,
            stop: close.pipe(Effect.andThen(Effect.sync(forgetCode)), turn.withPermit),
        });
    });

export const layer = Layer.effect(Editors, make());
