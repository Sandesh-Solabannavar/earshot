import { rmSync } from 'node:fs';
import * as Effect from 'effect/Effect';
import { runCommand } from './lineProcess.ts';
import { sandboxed, sandboxFailure } from './sandbox.ts';
import { deleteWindowsSandbox } from './windowsSandbox.ts';

const SCRIPT = 'chmod -R u+rwx "$1"; rm -rf "$1"';

/**
 * Deletes a folder that a program in the sandbox could write to, also when that took all permissions away. `path` itself must
 * be a real folder, at a place that the program cannot change. Fails when something is left.
 */
export const deleteFolder = Effect.fn('deleteFolder')(function* (path: string) {
    const env = { PATH: process.env.PATH ?? '' };
    // In a sandbox, because a program that still runs in there could lead it elsewhere.
    const isolated = Effect.gen(function* () {
        const box = yield* sandboxed({
            binary: '/bin/sh',
            args: ['-c', SCRIPT, 'sh', '/old'],
            binds: [{ from: path, to: '/old', writable: true }],
            env: {},
        });
        const { stderr } = yield* runCommand({ ...box, cwd: '/', env });
        return yield* sandboxFailure(stderr) ?? Effect.void;
    });
    if (process.platform === 'win32') yield* Effect.ignore(deleteWindowsSandbox(path));
    else
        yield* isolated.pipe(
            // No other program can run in there either then. Both commands leave the targets of links alone.
            Effect.catchIf(
                ({ kind }) => kind === 'noSandbox',
                () => runCommand({ command: '/bin/sh', args: ['-c', SCRIPT, 'sh', path], cwd: '/', env })
            ),
            Effect.ignore
        );
    // The sandbox cannot delete the folder itself.
    yield* Effect.try(() => rmSync(path, { recursive: true, force: true }));
});
