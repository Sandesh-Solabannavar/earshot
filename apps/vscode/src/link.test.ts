import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createServer, type TLSSocket } from 'node:tls';
import {
    LINK_TLS,
    makeLineReader,
    type OpenFile,
    type Pairing,
    readCode,
    readMessage,
    type TypeResult,
    writeCode,
    writeMessage,
} from '@earshot/contracts/editorLink';
import { afterEach, expect, it, vi } from 'vitest';
import { follow, type Link, pair } from './link.ts';

const ID = '0123456789abcdef';
const KEY = 'A'.repeat(43);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Stands in for Earshot. */
async function startEarshot(key = KEY, port = 0) {
    const sockets: TLSSocket[] = [];
    const got: Record<string, unknown>[] = [];
    let answers = 0;
    const server = createServer({ ...LINK_TLS, pskCallback: (_socket, id) => (id === ID ? Buffer.from(key, 'base64url') : null) }, socket => {
        sockets.push(socket);
        socket.on('error', () => {});
        socket.setEncoding('utf8').on(
            'data',
            makeLineReader(1e6, line => (line ? got.push(readMessage(line)!) : answers++), expect.fail)
        );
    });
    server.on('tlsClientError', () => {});
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const stop = async () => {
        sockets.forEach(socket => socket.destroy());
        if (server.listening) await new Promise(resolve => server.close(resolve));
    };
    cleanups.push(stop);
    const pairing: Pairing = { id: ID, key: KEY, port: (server.address() as AddressInfo).port, addresses: ['127.0.0.1'] };
    return { pairing, sockets, got, stop, answers: () => answers };
}

function connect(
    getPairing: () => Pairing,
    type: (text: string, version?: string) => Promise<TypeResult> = async () => 'done',
    read: () => OpenFile | TypeResult = () => 'noFile'
) {
    const states: boolean[] = [];
    const link: Link = follow(getPairing, { isFocused: () => true, onChange: isConnected => states.push(isConnected), type, read }, 20);
    cleanups.push(link.dispose);
    return { link, states };
}

it('pairs, with a new key that was not in the code', async () => {
    const { pairing, sockets, got } = await startEarshot();
    // Most of the addresses can be wrong.
    const pairingDone = pair(` ${writeCode({ ...pairing, addresses: ['nowhere.invalid', '127.0.0.1'] })}\n`);
    await vi.waitFor(() => expect(got).toHaveLength(1));
    sockets[0]!.write(writeMessage({ type: 'paired' }));
    const { key, ...rest } = await pairingDone;
    expect(got).toEqual([{ type: 'pair', name: expect.any(String), key }]);
    expect(key).toHaveLength(43);
    expect(key).not.toBe(KEY);
    expect(rest).toEqual({ id: ID, port: pairing.port, addresses: ['nowhere.invalid', '127.0.0.1'] });
});

it('says why it could not pair', async () => {
    const { pairing, sockets, stop } = await startEarshot();
    const code = writeCode(pairing);
    for (const wrong of ['', 'hello', code.slice(0, 40), `${code},a b`, code.replace('earshot1', 'earshot2')])
        await expect(pair(wrong)).rejects.toThrow('not a whole code');
    await expect(pair(writeCode({ ...pairing, key: 'B'.repeat(43) }))).rejects.toThrow('did not answer');
    const refused = expect(pair(code)).rejects.toThrow('did not accept');
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.destroy();
    await refused;
    await stop();
    await expect(pair(code)).rejects.toThrow('did not answer');
});

it('never talks to a program that does not have the key', async () => {
    const { pairing, sockets, got } = await startEarshot('B'.repeat(43));
    const { states } = connect(() => pairing);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect([sockets, got, states]).toEqual([[], [], []]);
});

it('types what it is told, says what came of it, and does nothing else', async () => {
    const { pairing, sockets, got, answers } = await startEarshot();
    const type = vi.fn(async (): Promise<TypeResult> => 'stopped');
    const { link } = connect(() => pairing, type);
    await vi.waitFor(() => expect(got).toEqual([{ type: 'canRead' }, { type: 'focus' }]));
    const [socket] = sockets;
    socket!.write(
        '{"type":"run","command":"ls"}\nnull\nnot json\n{"type":"type","id":"1","text":"a"}\n{"type":"type","id":1}\n{"type":"type","id":1,"text":"a","version":"1"}\n\n'
    );
    // An empty line is answered with one.
    await vi.waitFor(() => expect(answers()).toBe(1));
    expect(type).not.toHaveBeenCalled();
    // In two pieces, in the middle of a letter.
    const bytes = Buffer.from(writeMessage({ type: 'type', id: 7, text: 'const ä = 1;\n' }));
    const middle = bytes.indexOf('ä') + 1;
    socket!.write(bytes.subarray(0, middle));
    await new Promise(resolve => setTimeout(resolve, 20));
    socket!.write(bytes.subarray(middle));
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ type: 'result', id: 7, result: 'stopped' }));
    expect(type).toHaveBeenCalledExactlyOnceWith('const ä = 1;\n', undefined);
    link.focus();
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ type: 'focus' }));
});

it('comes back by itself, also at another address, and goes on typing in between', async () => {
    const first = await startEarshot();
    let { pairing } = first;
    const typing = Promise.withResolvers<TypeResult>();
    const { link, states } = connect(
        () => pairing,
        () => typing.promise
    );
    await vi.waitFor(() => expect(first.got).toHaveLength(2));
    first.sockets[0]!.write(writeMessage({ type: 'type', id: 1, text: 'a' }));
    await first.stop();
    await vi.waitFor(() => expect(states).toEqual([true, false]));
    const second = await startEarshot();
    ({ pairing } = second);
    await vi.waitFor(() => expect(states).toEqual([true, false, true]));
    // Nobody waits for it any more.
    typing.resolve('done');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(second.got).toEqual([{ type: 'canRead' }, { type: 'focus' }]);
    link.dispose();
    await vi.waitFor(() => expect(second.sockets[0]!.destroyed).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(second.sockets).toHaveLength(1);
});

it('leaves when it is sent too much', async () => {
    const { pairing, sockets } = await startEarshot();
    const { states } = connect(() => pairing);
    await vi.waitFor(() => expect(states).toEqual([true]));
    sockets[0]!.write('x'.repeat(1_100_000));
    await vi.waitFor(() => expect(states.slice(0, 2)).toEqual([true, false]));
});

it('reads a code only when it is whole', () => {
    const pairing = { id: ID, key: KEY, port: 27429, addresses: ['127.0.0.1', 'my-pc', '100.64.0.1'] };
    expect(readCode(writeCode(pairing))).toEqual(pairing);
    expect(readCode(writeCode({ ...pairing, addresses: [] }))).toBe(null);
    expect(readCode(writeCode({ ...pairing, addresses: ['http://a'] }))).toBe(null);
});

it('gives the open file only when it is asked, and passes on for which version a text is', async () => {
    const { pairing, sockets, got } = await startEarshot();
    const type = vi.fn(async (): Promise<TypeResult> => 'changed');
    const file = { name: 'demo.ts', text: 'a\n"ä"', version: 'a'.repeat(64) };
    const read = vi.fn<() => OpenFile | TypeResult>(() => file);
    connect(() => pairing, type, read);
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(read).not.toHaveBeenCalled();
    sockets[0]!.write(writeMessage({ type: 'read', id: 1 }));
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ type: 'file', id: 1, ...file }));
    read.mockReturnValue('tooLong');
    sockets[0]!.write(writeMessage({ type: 'read', id: 2 }));
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ type: 'result', id: 2, result: 'tooLong' }));
    sockets[0]!.write(writeMessage({ type: 'type', id: 3, text: 'b', version: file.version }));
    await vi.waitFor(() => expect(got.at(-1)).toEqual({ type: 'result', id: 3, result: 'changed' }));
    expect(type).toHaveBeenCalledExactlyOnceWith('b', file.version);
});
