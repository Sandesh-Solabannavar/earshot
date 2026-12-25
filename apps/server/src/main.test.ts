import { fork } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

// Stands in for Electron's process.parentPort.
const PARENT_PORT = `process.parentPort = {
    on: (name, listener) => process.on(name, data => listener({ data })),
    postMessage: message => process.send(message),
};`;

let stop = async () => {};
afterEach(() => stop());

/** Starts the real server, with a home folder of its own, and asks it to erase everything. */
function erase(configFolder: string) {
    const home = mkdtempSync(join(tmpdir(), 'earshot-main-'));
    const folder = join(home, configFolder);
    mkdirSync(join(folder, 'history'), { recursive: true });
    writeFileSync(join(folder, 'credentials.json'), '{"openaiKey":"sk-test"}');
    const server = fork(fileURLToPath(new URL('main.ts', import.meta.url)), {
        execArgv: ['--import', `data:text/javascript,${encodeURIComponent(PARENT_PORT)}`],
        // Without a PATH the system's default one is used, and a real provider could be found there.
        env: {
            PATH: home,
            HOME: home,
            USERPROFILE: home,
            TOKEN: 'a'.repeat(64),
            EARSHOT_CONFIG_DIR: folder,
            SANDBOX_PROGRAM: process.env.SANDBOX_PROGRAM,
        },
        silent: true,
    });
    stop = async () => {
        const closed = once(server, 'exit');
        // What the desktop does. A signal would end it at once on Windows.
        if (process.platform === 'win32') server.send({ type: 'stop' });
        else server.kill('SIGTERM');
        await closed;
        rmSync(home, { recursive: true });
    };
    const messages: unknown[] = [];
    server.on('message', message => messages.push(message));
    let output = '';
    for (const stream of [server.stdout, server.stderr]) stream?.on('data', data => (output += data));
    server.send({ type: 'eraseAll' });
    return { folder, messages, output: () => output, send: (message: object) => server.send(message) };
}

it('tells the desktop that everything is erased', async () => {
    const { folder, messages } = erase('config');
    await expect.poll(() => messages, { timeout: 4000 }).toContainEqual({ type: 'erased' });
    expect(readdirSync(folder)).toEqual([]);
});

it('writes in the log what the window noticed, and when', async () => {
    // Refused, so that the log goes on.
    const { folder, output, send } = erase('.');
    await expect.poll(output, { timeout: 4000 }).toContain('nothing was deleted');
    send({ type: 'log', time: 0, entry: { event: 'pageGone', reason: 'crashed' } });
    send({ type: 'log', time: 0, entry: { event: 'pageGone', words: 'not an entry' } });
    send({ type: 'log', time: 1000, entry: { event: 'pageBack' } });
    const read = () => (existsSync(join(folder, 'log')) ? readFileSync(join(folder, 'log', 'new.jsonl'), 'utf8') : '');
    await expect.poll(read, { timeout: 4000 }).toContain('pageBack');
    expect(read()).toBe(
        '{"time":"1970-01-01T00:00:00.000Z","event":"pageGone","reason":"crashed"}\n{"time":"1970-01-01T00:00:01.000Z","event":"pageBack"}\n'
    );
});

it('says nothing to the desktop when erasing fails', async () => {
    // The home folder itself, which is refused.
    const { folder, messages, output } = erase('.');
    await expect.poll(output, { timeout: 4000 }).toContain('nothing was deleted');
    await expect.poll(() => messages, { timeout: 4000 }).toContainEqual({ type: 'listening', port: expect.any(Number) });
    expect(messages).toHaveLength(1);
    expect(existsSync(join(folder, 'credentials.json'))).toBe(true);
});
