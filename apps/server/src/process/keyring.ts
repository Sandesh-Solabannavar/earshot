import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import { ProviderError } from '../provider/Provider.ts';
import { startLineProcess } from './lineProcess.ts';
import { findProgram } from './sandbox.ts';

const missing = new ProviderError({
    kind: 'noSandbox',
    message: 'A part of the sandbox is missing. Install the package "xdg-dbus-proxy" with your package manager.',
});
const cannotStart = new ProviderError({
    kind: 'noSandbox',
    message: 'The sandbox cannot start. Run "xdg-dbus-proxy --version" in a terminal to see why.',
});

/**
 * Gives a sandboxed program the system keyring, until the scope closes. A filter stands between it and the session bus:
 * over the whole bus it could ask systemd to start any program outside the sandbox.
 */
export const openKeyring = Effect.gen(function* () {
    yield* Effect.mapError(findProgram('xdg-dbus-proxy'), () => missing);
    const folder = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), 'keyring-')), catch: () => cannotStart }),
        path => Effect.promise(() => rm(path, { recursive: true, force: true }))
    );
    const runtimeDir = `/run/user/${userInfo().uid}`;
    const inside = `${runtimeDir}/bus`;
    const socket = join(folder, 'bus');
    const filter = yield* startLineProcess({
        command: 'xdg-dbus-proxy',
        // With --fd it ends when its output is no longer read, so also when this program is killed.
        args: ['--fd=1', process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${inside}`, socket, '--filter', '--talk=org.freedesktop.secrets'],
        cwd: folder,
        env: { PATH: process.env.PATH ?? '' },
    }).pipe(Effect.mapError(() => cannotStart));
    const running = yield* Effect.forkScoped(Stream.runDrain(filter.lines));

    const isReady = Effect.gen(function* () {
        while (!existsSync(socket)) yield* Effect.sleep(5);
    });
    yield* Effect.raceFirst(isReady, Fiber.join(running)).pipe(
        Effect.timeout('2 seconds'),
        Effect.mapError(() => cannotStart)
    );
    return {
        binds: [{ from: socket, to: inside, writable: false }],
        env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${inside}`, XDG_RUNTIME_DIR: runtimeDir },
    };
});
