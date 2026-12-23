import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import { afterEach, beforeEach } from 'vitest';
import { isWindows } from '../../test/programs.ts';
import { runCommand, startLineProcess } from './lineProcess.ts';
import { sandboxed, sandboxFailure } from './sandbox.ts';

const { HOME, PATH = '' } = process.env;
let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'sandbox-test-'));
    for (const name of ['private', 'readable', 'home']) mkdirSync(join(folder, name));
});
afterEach(() => {
    process.env.HOME = HOME;
    process.env.PATH = PATH;
    rmSync(folder, { recursive: true });
});

const box = (script: string, binary = '/bin/sh') =>
    sandboxed({
        binary,
        args: ['-c', script],
        binds: [
            { from: join(folder, 'private'), to: '/private', writable: true },
            { from: join(folder, 'readable'), to: '/readable', writable: false },
        ],
        env: { GIVEN: 'given' },
    }).pipe(Effect.map(command => ({ ...command, cwd: folder, env: { PATH } })));
const run = (script: string) =>
    Effect.map(Effect.flatMap(box(script), runCommand), ({ stdout, stderr, exitCode }) => {
        assert.strictEqual(exitCode, 0, stderr);
        return stdout.trim();
    });

/** The processes of this computer whose arguments contain the text. */
const processesWith = (text: string) =>
    readdirSync('/proc').filter(pid => {
        try {
            return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(text);
        } catch {
            return false;
        }
    });

const hasBwrap = spawnSync('bwrap', ['--version']).status === 0;

it.live.skipIf(!hasBwrap)('shows an empty home folder', () =>
    Effect.gen(function* () {
        // The real one, to see that nothing of it shows. Only looked at.
        assert.isNotEmpty(readdirSync(homedir()));
        assert.strictEqual(yield* run(`ls -A ${homedir()}`), '');

        process.env.HOME = join(folder, 'home');
        const secret = join(folder, 'home', 'secret.txt');
        writeFileSync(secret, 'secret words');
        assert.strictEqual(
            yield* run(`echo "$HOME" && ls -A "$HOME" && ! cat ${secret} 2>&1`),
            `${homedir()}\ncat: ${secret}: No such file or directory`
        );
    })
);

it.live.skipIf(!hasBwrap)('shows nothing of the session: no sockets, no other processes', () =>
    Effect.gen(function* () {
        assert.strictEqual(yield* run(`! ls -d /run /var /tmp/.X11-unix /run/user/${userInfo().uid}/bus 2>/dev/null`), '');
        assert.strictEqual(yield* run('ls -A /tmp'), '');
        // This test itself is a process outside.
        assert.isNotEmpty(processesWith('vitest'));
        assert.strictEqual(yield* run('! for id in /proc/[0-9]*; do tr "\\0" " " < $id/cmdline; echo; done | grep -c "vites[t]"'), '0');
    })
);

it.live.skipIf(!hasBwrap)('shares no memory or terminal session with other programs', () =>
    Effect.gen(function* () {
        assert.notStrictEqual(yield* run('readlink /proc/self/ns/ipc'), readlinkSync('/proc/self/ns/ipc'));

        // A new session has no terminal. startLineProcess and runCommand give one, so bwrap needs no --new-session.
        const sessionOf = (pid: string | number) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[3];
        const marker = `${100_000 + process.pid}.${Date.now()}`;
        yield* startLineProcess(yield* box(`sleep ${marker}; true`));
        const inside = () => processesWith(`sleep\0${marker}`);
        while (inside().length === 0) yield* Effect.sleep(5);
        assert.notStrictEqual(sessionOf(inside()[0] ?? ''), sessionOf(process.pid));
    })
);

it.live.skipIf(!hasBwrap)("does not show the computer's name", () =>
    Effect.gen(function* () {
        const names = yield* run('uname -n && cat /proc/sys/kernel/hostname && ! cat /etc/hostname 2>/dev/null');
        assert.strictEqual(names, 'sandbox\nsandbox');
    })
);

it.live.skipIf(!hasBwrap)('does not pass on environment variables', () =>
    Effect.gen(function* () {
        const everything = { ...(yield* box('env')), env: { PATH, OPENAI_API_KEY: 'secret words' } };
        const names = (yield* runCommand(everything)).stdout
            .trim()
            .split('\n')
            .map(line => line.split('=')[0] ?? '')
            // The shell adds these itself, and not every one adds all.
            .filter(name => !['PWD', 'SHLVL', '_'].includes(name));
        assert.sameMembers(names, ['PATH', 'HOME', 'LANG', 'GIVEN']);
    })
);

it.live.skipIf(!hasBwrap)('can change only writable binds, and nothing from its work folder shows outside', () =>
    Effect.gen(function* () {
        const targets = ['/work', '/private', '/readable', '/usr', '/etc', homedir(), '/tmp'].map(path => join(path, 'written'));
        assert.strictEqual(yield* run('pwd'), '/work');
        assert.strictEqual(yield* run(`for file in ${targets.join(' ')}; do echo text > "$file"; done; cat /work/written`), 'text');
        assert.deepStrictEqual(readdirSync(folder, { recursive: true }).sort(), ['home', 'private', join('private', 'written'), 'readable']);
        assert.strictEqual(yield* run('ls -A /work'), '');
        assert.strictEqual(readFileSync(join(folder, 'private', 'written'), 'utf8'), 'text\n');
        for (const file of [join(folder, 'readable', 'written'), ...targets.slice(3)]) assert.isFalse(existsSync(file), file);

        // The user owns this one, so only the sandbox protects it.
        const program = join(folder, 'program');
        const script = '#!/bin/sh\necho changed >> "$0"\n';
        writeFileSync(program, script, { mode: 0o755 });
        yield* Effect.flatMap(box('', program), runCommand);
        assert.strictEqual(readFileSync(program, 'utf8'), script);
    })
);

it.live.skipIf(!hasBwrap)('ends its processes when the scope closes', () =>
    Effect.gen(function* () {
        const marker = `${100_000 + process.pid}.${Date.now()}`;
        yield* Effect.scoped(
            Effect.gen(function* () {
                yield* startLineProcess(yield* box(`trap "" TERM; sleep ${marker} & sleep ${marker}`));
                while (processesWith(`sleep\0${marker}`).length < 2) yield* Effect.sleep(5);
            })
        );
        // The kernel ends the ones inside right after bwrap itself.
        while (processesWith(marker).length > 0) yield* Effect.sleep(5);
    })
);

it.live.skipIf(!hasBwrap)('leaves nothing behind when bwrap itself is killed', () =>
    Effect.gen(function* () {
        const marker = `${100_000 + process.pid}.${Date.now()}`;
        yield* startLineProcess(yield* box(`sleep ${marker} & sleep ${marker}`));
        while (processesWith(`sleep\0${marker}`).length < 2) yield* Effect.sleep(5);
        const outer = processesWith(marker).filter(pid => readFileSync(`/proc/${pid}/status`, 'utf8').includes(`PPid:\t${process.pid}\n`));
        assert.lengthOf(outer, 1);
        process.kill(Number(outer[0]), 'SIGKILL');
        while (processesWith(marker).length > 0) yield* Effect.sleep(5);
    })
);

it.live.skipIf(!hasBwrap)('starts a program through its links', () =>
    Effect.gen(function* () {
        symlinkSync('/usr/bin/printf', join(folder, 'link'));
        process.env.PATH = `${folder}:${PATH}`;
        const { args } = yield* box('', 'link');
        assert.deepStrictEqual(args.slice(-3), [realpathSync('/usr/bin/printf'), '-c', '']);
    })
);

it.live.skipIf(isWindows)('tells a missing sandbox from a missing program', () =>
    Effect.gen(function* () {
        process.env.PATH = join(folder, 'home');
        assert.strictEqual((yield* Effect.flip(box(''))).kind, 'noSandbox');
        symlinkSync('/bin/true', join(folder, 'home', 'bwrap'));
        const error = yield* Effect.flip(box('', 'codex'));
        assert.strictEqual(error.kind, 'notInstalled');
        assert.include(error.message, '"codex"');
    })
);

it('knows a sandbox that cannot start by its last words', () => {
    assert.strictEqual(sandboxFailure('bwrap: setting up uid map: Permission denied')?.kind, 'noSandbox');
    assert.isUndefined(sandboxFailure('Not logged in'));
});
