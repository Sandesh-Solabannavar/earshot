import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { connect, type TLSSocket } from 'node:tls';
import {
    isVersion,
    LINK_TLS,
    makeLineReader,
    MAX_LINE,
    type OpenFile,
    type Pairing,
    readCode,
    readMessage,
    SILENCE_MS,
    type TypeResult,
    writeMessage,
} from '@earshot/contracts/editorLink';

const OPEN_MS = 5000;
const RETRY_MS = 5000;

/** Fails when Earshot is not there, or does not have the same key. */
const openAt = (host: string, { id, key, port }: Pairing) =>
    new Promise<TLSSocket>((resolve, reject) => {
        const socket = connect({
            ...LINK_TLS,
            host,
            port,
            pskCallback: () => ({ identity: id, psk: Buffer.from(key, 'base64url') }),
            // There is no certificate. That it has the key shows who it is.
            checkServerIdentity: () => undefined,
        });
        socket.on('error', reject);
        socket.on('close', () => reject(new Error('Closed.')));
        socket.on('secureConnect', () => resolve(socket));
        socket.setTimeout(OPEN_MS, () => socket.destroy());
    });

/** Tries all addresses together, because most of them can be wrong. */
async function open(pairing: Pairing) {
    const tries = pairing.addresses.map(host => openAt(host, pairing));
    const first = await Promise.any(tries);
    for (const each of tries)
        void each.then(
            socket => socket !== first && socket.destroy(),
            () => {}
        );
    return first;
}

const listen = (socket: TLSSocket, onLine: (line: string) => void) =>
    socket.setEncoding('utf8').on(
        'data',
        makeLineReader(MAX_LINE, onLine, () => socket.destroy())
    );

/** Uses up a code, and gives what this computer connects with from then on. The message of an error is for the user. */
export async function pair(text: string): Promise<Pairing> {
    const code = readCode(text);
    if (!code) throw new Error('This is not a whole code from Earshot. Copy it again in the settings of Earshot, under VS Code.');
    const socket = await open(code).catch(() => {
        throw new Error(
            'Earshot did not answer. Check that it is open, get a new code there, and on another computer check that both are in the same network and that Earshot allows other computers.'
        );
    });
    const key = randomBytes(32).toString('base64url');
    await new Promise<void>((resolve, reject) => {
        listen(socket, line => readMessage(line)?.type === 'paired' && resolve());
        socket.on('close', () => reject(new Error('Earshot did not accept the code. Get a new one there.')));
        socket.write(writeMessage({ type: 'pair', name: hostname(), key }));
    }).finally(() => socket.destroy());
    return { ...code, key };
}

export interface Link {
    /** The user is in this window now. */
    focus(): void;
    dispose(): void;
}

/** Stays connected, and comes back by itself. */
export function follow(
    /** Read again for each try, because the settings can change. */
    getPairing: () => Pairing,
    {
        isFocused,
        onChange,
        type,
        read,
    }: {
        isFocused: () => boolean;
        onChange: (isConnected: boolean) => void;
        type: (text: string, version?: string) => Promise<TypeResult>;
        /** The open file, or why there is none. */
        read: () => OpenFile | TypeResult;
    },
    retryMs = RETRY_MS
): Link {
    const ended = new AbortController();
    let current: TLSSocket | undefined;

    async function talk(socket: TLSSocket) {
        current = socket;
        // Earshot sends an empty line often enough.
        socket.setTimeout(SILENCE_MS);
        listen(socket, line => {
            if (!line) return void socket.write('\n');
            const { type: kind, id, text, version } = readMessage(line) ?? {};
            if (typeof id !== 'number') return;
            if (kind === 'read') {
                const file = read();
                socket.write(writeMessage(typeof file === 'string' ? { type: 'result', id, result: file } : { type: 'file', id, ...file }));
            }
            // A version it cannot read must not turn a change into something new at the cursor.
            if (kind !== 'type' || typeof text !== 'string' || (version !== undefined && !isVersion(version))) return;
            void type(text, version).then(result => socket.writable && socket.write(writeMessage({ type: 'result', id, result })));
        });
        socket.write(writeMessage({ type: 'canRead' }));
        if (isFocused()) socket.write(writeMessage({ type: 'focus' }));
        onChange(true);
        // It can be gone already.
        if (!socket.destroyed) await new Promise(resolve => socket.on('close', resolve));
        current = undefined;
        onChange(false);
    }

    async function run() {
        while (!ended.signal.aborted) {
            const socket = await open(getPairing()).catch(() => undefined);
            if (ended.signal.aborted) return void socket?.destroy();
            if (socket) await talk(socket);
            await setTimeout(retryMs, undefined, { signal: ended.signal }).catch(() => {});
        }
    }
    void run();

    return {
        focus: () => current?.write(writeMessage({ type: 'focus' })),
        dispose() {
            ended.abort();
            current?.destroy();
        },
    };
}
