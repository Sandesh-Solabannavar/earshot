import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import { afterEach, beforeEach } from 'vitest';
import { isWindows } from '../../test/programs.ts';
import { openKeyring } from './keyring.ts';
import { runCommand } from './lineProcess.ts';
import { sandboxed } from './sandbox.ts';

const { PATH = '' } = process.env;
let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'keyring-test-'));
});
afterEach(() => {
    process.env.PATH = PATH;
    rmSync(folder, { recursive: true });
});

/** Asks the bus itself, or a program on it, one harmless thing. Never the keyring: only whether it is there. */
const call = (name: string, method: string, ...args: string[]) => [
    'dbus-send',
    '--session',
    '--print-reply=literal',
    '--reply-timeout=2000',
    `--dest=${name}`,
    `/${name.replaceAll('.', '/')}`,
    method,
    ...args,
];
const BUS = 'org.freedesktop.DBus';
const SYSTEMD = 'org.freedesktop.systemd1';
const hasOwner = (name: string) => call(BUS, `${BUS}.NameHasOwner`, `string:${name}`);
const ping = call(SYSTEMD, `${BUS}.Peer.Ping`);

const outside = ([command = '', ...args]: string[]) => spawnSync(command, args, { encoding: 'utf8' });
/** Without these on this computer the tests would show nothing. */
const canTest = spawnSync('bwrap', ['--version']).status === 0 && existsSync('/usr/bin/xdg-dbus-proxy') && outside(ping).status === 0;

const inside = Effect.fnUntraced(function* (script: string) {
    const { binds, env } = yield* openKeyring;
    const box = yield* sandboxed({ binary: '/bin/sh', args: ['-c', script], binds, env });
    return yield* runCommand({ ...box, cwd: folder, env: { PATH } });
});
const quoted = (command: string[]) => command.map(part => `'${part}'`).join(' ');

it.live.skipIf(!canTest)('a program inside can ask for the keyring, but cannot reach systemd', () =>
    Effect.gen(function* () {
        const secrets = yield* inside(quoted(hasOwner('org.freedesktop.secrets')));
        assert.strictEqual(secrets.exitCode, 0, secrets.stderr);
        assert.strictEqual(secrets.stdout.trim(), outside(hasOwner('org.freedesktop.secrets')).stdout.trim());

        assert.include(outside(hasOwner(SYSTEMD)).stdout, 'true');
        assert.include((yield* inside(quoted(hasOwner(SYSTEMD)))).stdout, 'false');
        for (const command of [ping, call(BUS, `${BUS}.StartServiceByName`, `string:${SYSTEMD}`, 'uint32:0')]) {
            const { stdout, stderr, exitCode } = yield* inside(quoted(command));
            assert.notStrictEqual(exitCode, 0, stdout);
            assert.match(stderr, /ServiceUnknown|AccessDenied/);
        }
    })
);

it.live.skipIf(!canTest)('shows nothing of the bus but the keyring, and nothing else of the session', () =>
    Effect.gen(function* () {
        const secrets = 'org.freedesktop.secrets';
        const listed = yield* inside(quoted(call(BUS, `${BUS}.ListNames`)));
        const names = /array \[([^\]]*)\]/.exec(listed.stdout)?.[1]?.trim().split(/\s+/) ?? [];
        // The number of the keyring, if it runs, and one for the program that asks.
        const isRunning = outside(hasOwner(secrets)).stdout.includes('true');
        const keyring = isRunning ? [secrets, outside(call(BUS, `${BUS}.GetNameOwner`, `string:${secrets}`)).stdout.trim()] : [];
        const own = names.filter(name => /^:[\d.]+$/.test(name) && !keyring.includes(name));
        assert.lengthOf(own, 1);
        assert.sameMembers(names, [BUS, ...keyring, ...own]);

        const files = yield* inside('cd /run; find . | sort');
        const { uid } = userInfo();
        assert.strictEqual(files.stdout, `.\n./user\n./user/${uid}\n./user/${uid}/bus\n`);
    })
);

it.live.skipIf(!canTest)('ends the filter with the scope and removes its folder', () =>
    Effect.gen(function* () {
        const filters = (socket: string) =>
            readdirSync('/proc').filter(pid => {
                try {
                    return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(socket);
                } catch {
                    return false;
                }
            });
        const socket = yield* Effect.scoped(
            Effect.gen(function* () {
                const { binds } = yield* openKeyring;
                const from = binds[0]?.from ?? '';
                assert.lengthOf(filters(from), 1);
                return from;
            })
        );
        assert.lengthOf(filters(socket), 0);
        assert.isFalse(existsSync(dirname(socket)));
    })
);

it.live.skipIf(isWindows)('says what to install when the filter is missing, and does not wait for one that cannot start', () =>
    Effect.gen(function* () {
        const programs = join(folder, 'programs');
        mkdirSync(programs);
        process.env.PATH = programs;
        const missing = yield* Effect.flip(openKeyring);
        assert.strictEqual(missing.kind, 'noSandbox');
        assert.include(missing.message, '"xdg-dbus-proxy"');

        writeFileSync(join(programs, 'xdg-dbus-proxy'), '#!/bin/sh\necho "secret words" >&2\nexit 1\n', { mode: 0o755 });
        const broken = yield* Effect.timeout(Effect.flip(openKeyring), '1 second');
        assert.strictEqual(broken.kind, 'noSandbox');
        assert.notInclude(broken.message, 'secret');
    })
);
