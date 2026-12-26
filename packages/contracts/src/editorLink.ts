// What Earshot and its extension for VS Code say to each other. The extension brings it along, so it imports nothing.
// VS Code calls Earshot, never the other way round. Each message is a line of JSON, and an empty line only shows that the other end is there.

/** Not one that systems give out by themselves. */
export const EDITOR_PORT = 27429;

/** TLS where both ends prove that they have the same secret key, without a certificate. A key that gets out later opens no old recording. */
export const LINK_TLS = { ciphers: 'ECDHE-PSK-CHACHA20-POLY1305', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } as const;

/** How often Earshot sends an empty line, which VS Code sends back. */
export const PING_MS = 10_000;
/** After so long without a word the other end is gone, for example asleep. */
export const SILENCE_MS = 30_000;

/** In characters. */
export const MAX_LINE = 1_000_000;

/** In characters. For a change the AI writes the whole file again, so a longer one would take minutes. */
export const MAX_FILE = 20_000;

export interface OpenFile {
    readonly name: string;
    readonly text: string;
    /** Stands for this text in this file. After any change it is another one. */
    readonly version: string;
}
export const isVersion = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export type ToEditor =
    | { readonly type: 'paired' }
    /** Without a version, the text goes where the cursor is. With one, it is what the file of this version should become. */
    | { readonly type: 'type'; readonly id: number; readonly text: string; readonly version?: string | undefined }
    /** Asks for the open file. */
    | { readonly type: 'read'; readonly id: number };

const RESULTS = ['done', 'stopped', 'busy', 'noFile', 'failed', 'tooLong', 'changed'] as const;
export type TypeResult = (typeof RESULTS)[number];
export const isTypeResult = (value: unknown): value is TypeResult => RESULTS.some(result => result === value);

export type FromEditor =
    /** The only one with the key of a code. From then on only the new key counts, because the code was on a clipboard. */
    | { readonly type: 'pair'; readonly name: string; readonly key: string }
    /** The user is in this window now. */
    | { readonly type: 'focus' }
    /** Older extensions do not say it. They know neither `read` nor a version. */
    | { readonly type: 'canRead' }
    | ({ readonly type: 'file'; readonly id: number } & OpenFile)
    | { readonly type: 'result'; readonly id: number; readonly result: TypeResult };

export const writeMessage = (message: ToEditor | FromEditor) => `${JSON.stringify(message)}\n`;

/** Null for anything that is no message. */
export function readMessage(line: string): Readonly<Record<string, unknown>> | null {
    try {
        const value: unknown = JSON.parse(line);
        return typeof value === 'object' ? (value as Record<string, unknown> | null) : null;
    } catch {
        return null;
    }
}

/** Gives a function for the text as it comes in, which can end anywhere. */
export function makeLineReader(maxLength: number, onLine: (line: string) => void, onTooLong: () => void) {
    let rest = '';
    let isOver = false;
    return (text: string) => {
        if (isOver) return;
        const lines = (rest + text).split('\n');
        rest = lines.pop()!;
        isOver = rest.length > maxLength || lines.some(({ length }) => length > maxLength);
        if (isOver) return onTooLong();
        lines.forEach(onLine);
    };
}

/** What VS Code needs to find Earshot and to prove who it is. */
export interface Pairing {
    readonly id: string;
    /** 32 bytes as base64url. */
    readonly key: string;
    readonly port: number;
    /** Where Earshot can be. Only one of them has to work. */
    readonly addresses: readonly string[];
}

const KEY = /^[\w-]{43}$/;
export const isKey = (value: unknown): value is string => typeof value === 'string' && KEY.test(value);
/** The name of a computer or an IPv4 address. */
export const isAddress = (value: string) => /^[\w.-]{1,253}$/.test(value);

export const writeCode = ({ id, key, port, addresses }: Pairing) => `earshot1:${[id, key, port, ...addresses].join(',')}`;

/** Null when it is not a whole code. */
export function readCode(text: string): Pairing | null {
    const START = 'earshot1:';
    const code = text.trim();
    if (!code.startsWith(START)) return null;
    const [id = '', key, port, ...addresses] = code.slice(START.length).split(',');
    if (!/^[0-9a-f]{16}$/.test(id) || !isKey(key) || !/^\d{1,5}$/.test(port ?? '')) return null;
    return addresses.length > 0 && addresses.every(isAddress) ? { id, key, port: Number(port), addresses } : null;
}
