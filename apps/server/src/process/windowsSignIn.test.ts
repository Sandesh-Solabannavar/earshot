import type { ChildProcess, spawn as Spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { afterEach, beforeEach, vi } from 'vitest';
import { isWindows, writeProgram } from '../../test/programs.ts';
import { makeAntigravity } from '../provider/Antigravity.ts';
import { windowsSignIn } from './windowsSignIn.ts';

/** No test may open a real browser. */
const opened: (readonly string[])[] = [];
const started: ChildProcess[] = [];
vi.mock('node:child_process', async importOriginal => {
    const original = await importOriginal<typeof import('node:child_process')>();
    const spawn = (command: string, args: readonly string[], options: Parameters<typeof Spawn>[2]) => {
        if (command.endsWith('rundll32.exe')) {
            opened.push(args);
            return { once() {} };
        }
        const child = original.spawn(command, args, options);
        started.push(child);
        return child;
    };
    return { ...original, spawn };
});

let folder = '';
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'sign-in-test-'))));
afterEach(() => {
    opened.length = 0;
    started.length = 0;
    // Windows keeps the folder until a program that was just stopped is gone.
    rmSync(folder, { recursive: true, maxRetries: 10 });
});
const dataDir = () => join(folder, 'new', 'data');
const run = (script: string, link?: RegExp) =>
    windowsSignIn({
        name: 'Fake',
        program: process.execPath,
        args: ['-e', script],
        dataDir: dataDir(),
        env: { DATA: dataDir(), Path: 'x', PATH: 'only this' },
        ...(link && { link }),
    });
const LINK = /https:\/\/a\.example\/\S+(?=\s)/;

it.live.skipIf(!isWindows)('runs in a folder that it does not keep in use, with the given variables', () =>
    Effect.gen(function* () {
        yield* run(`require('fs').writeFileSync(process.env.DATA + '/result', process.env.PATH + '|' + process.cwd())`);
        assert.strictEqual(readFileSync(join(dataDir(), 'result'), 'utf8'), `only this|${process.env.SystemRoot}`);
        assert.deepStrictEqual(opened, []);
    })
);

it.live.skipIf(!isWindows)('opens the link once, and only when all of it is there', () =>
    Effect.gen(function* () {
        const write = (text: string) => `process.stdout.write(${JSON.stringify(text)})`;
        yield* run(
            `${write('Visit https://a.exam')}; setTimeout(() => ${write('ple/x?y=1')}, 50); setTimeout(() => ${write('&z=2\n https://a.example/other \n')}, 100)`,
            LINK
        );
        assert.deepStrictEqual(opened, [['url.dll,FileProtocolHandler', 'https://a.example/x?y=1&z=2']]);
    })
);

it.live.skipIf(!isWindows)('says when it did not work, without what the program wrote', () =>
    Effect.gen(function* () {
        for (const effect of [
            run(`console.log('a secret'); process.exitCode = 1`, LINK),
            windowsSignIn({ name: 'Fake', program: join(folder, 'missing.exe'), args: [], dataDir: dataDir(), env: {} }),
        ]) {
            const { kind, message } = yield* Effect.flip(effect);
            assert.deepStrictEqual([kind, message], ['failed', 'The Fake sign-in did not work. Try again.']);
        }
    })
);

it.live.skipIf(!isWindows)('an interrupt ends the program, but not a browser that it started', () =>
    Effect.gen(function* () {
        const browser = `setTimeout(() => require('fs').writeFileSync(process.env.DATA + '/browser', ''), 700)`;
        const signingIn = yield* Effect.forkChild(
            run(
                `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(browser)}], { stdio: 'ignore', detached: true }).once('spawn', () => require('fs').writeFileSync(process.env.DATA + '/started', '')); setInterval(() => {}, 1000)`
            )
        );
        yield* Effect.promise(() => vi.waitUntil(() => existsSync(join(dataDir(), 'started')), { timeout: 5000 }));
        yield* Fiber.interrupt(signingIn);
        assert.isNotNull(started[0]!.signalCode);
        assert.isFalse(existsSync(join(dataDir(), 'browser')));
        yield* Effect.promise(() => vi.waitUntil(() => existsSync(join(dataDir(), 'browser')), { timeout: 5000 }));
        // Until the "browser" has ended too.
        yield* Effect.sleep(100);
    })
);

it.live.skipIf(!isWindows)('opens the link of agy, without what a terminal would show as colours', () =>
    Effect.gen(function* () {
        const link = 'https://accounts.google.com/o/oauth2/auth?a=b-_.~&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fx&scope=c+d';
        const text = `If the browser doesn't open automatically, visit:\n\n  \u001b[4m${link}\u001b[0m\n\nWaiting...\n`;
        const command = writeProgram(folder, 'agy', `fs.writeSync(1, ${JSON.stringify(text)})`);
        yield* makeAntigravity({ command, dataDir: dataDir() }).signIn!;
        assert.deepStrictEqual(opened, [['url.dll,FileProtocolHandler', link]]);
    })
);

it.live.skipIf(!isWindows)('opens nothing after a cancel', () =>
    Effect.gen(function* () {
        const signingIn = yield* Effect.forkChild(run('setInterval(() => {}, 1000)', LINK), { startImmediately: true });
        const { stdout } = started[0]!;
        yield* Fiber.interrupt(signingIn);
        // What was still on its way.
        stdout!.emit('data', 'https://a.example/x \n');
        assert.deepStrictEqual(opened, []);
    })
);
