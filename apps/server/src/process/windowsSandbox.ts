import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { ProviderError } from '../provider/Provider.ts';
import { runCommand } from './lineProcess.ts';

// Compiled from windows/sandbox.cs, which says how it holds a program. Desktop gives its place.
const launcher = Effect.suspend(() => {
    const path = process.env.SANDBOX_PROGRAM;
    return path && existsSync(path)
        ? Effect.succeed(path)
        : new ProviderError({ kind: 'noSandbox', message: 'A part of the app, the sandbox, is missing. Install the app again.' });
});
/** Windows itself, like /usr on Linux. The usual one names folders of the user. */
const env = () => ({ PATH: `${process.env.SystemRoot}\\System32` });

/**
 * What to run instead of `program`, so that it can use only `folder`, which is also its home and working folder, and the internet.
 * `program` needs its real path. Only the owner of `folder` may give it links: the program inside cannot make any to a place outside.
 */
export const windowsSandboxed = (input: {
    readonly folder: string;
    readonly program: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
}) =>
    Effect.map(launcher, command => ({
        command,
        args: ['run', input.folder, input.program, ...input.args],
        cwd: input.folder,
        env: { ...env(), ...input.env },
    }));

/** The folders of the programs that run in the sandbox, in the config folder. */
export const PRIVATE_FOLDERS = ['codex', 'antigravity'].map(id => join('providers', id, 'private'));

/**
 * Deletes a folder that a program in the sandbox could write to, also when it is locked, and what Windows keeps for that sandbox, also when
 * the folder is gone. Fails when something is left.
 */
export const deleteWindowsSandbox = Effect.fn('deleteWindowsSandbox')(function* (folder: string) {
    const { exitCode } = yield* runCommand({ command: yield* launcher, args: ['delete', folder], cwd: `${process.env.SystemRoot}\\`, env: env() });
    if (exitCode !== 0) return yield* new ProviderError({ kind: 'failed', message: 'Something of the sandbox could not be deleted. Try again.' });
});
