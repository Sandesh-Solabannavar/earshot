import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import * as Effect from 'effect/Effect';
import { ProviderError } from '../provider/Provider.ts';

const isWindows = process.platform === 'win32';

/** The real path of a program that is given by its name or path. */
export const findProgram = (command: string) =>
    Effect.tryPromise({
        try: async () => {
            const folders =
                basename(command) !== command
                    ? ['']
                    : (process.env.PATH ?? '')
                          .split(delimiter)
                          // Windows allows quotes around a folder.
                          .map(folder => (isWindows ? folder.replaceAll('"', '') : folder))
                          .filter(Boolean);
            // Never the .cmd file that npm makes: only a shell could run it, and a shell would also read what is in the arguments.
            const name = isWindows && !command.endsWith('.exe') ? `${command}.exe` : command;
            for (const folder of folders) {
                const path = join(folder, name);
                const isProgram = await access(path, constants.X_OK).then(
                    () => true,
                    () => false
                );
                if (isProgram) return await realpath(path);
            }
            throw new Error('Not found');
        },
        catch: () =>
            new ProviderError({
                kind: 'notInstalled',
                message: isWindows
                    ? `"${command}.exe" is not installed, or it is not on your PATH. The one from npm does not work here: install the program for Windows.`
                    : `"${command}" is not installed, or it is not on your PATH.`,
            }),
    });

const READABLE = ['/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/machine-id'];

/**
 * The command that runs `binary` in an empty folder, with an empty home folder and only the files and variables given
 * here. Give `bwrap` itself no variables but `PATH`: a program inside can read them in /proc/1/environ. A program inside
 * can put links in a writable bind, so never bind, write or delete below one by its path without a check.
 */
export const sandboxed = Effect.fn('sandboxed')(function* (input: {
    readonly binary: string;
    readonly args: ReadonlyArray<string>;
    readonly binds: ReadonlyArray<{ readonly from: string; readonly to: string; readonly writable: boolean }>;
    readonly env: Readonly<Record<string, string>>;
}) {
    yield* Effect.mapError(
        findProgram('bwrap'),
        () => new ProviderError({ kind: 'noSandbox', message: 'The sandbox is missing. Install the package "bubblewrap" with your package manager.' })
    );
    const program = yield* findProgram(input.binary);
    const home = homedir();
    const args = [
        ...['--ro-bind', '/usr', '/usr'],
        ...['--symlink', 'usr/bin', '/bin'],
        ...['--symlink', 'usr/lib', '/lib'],
        ...['--symlink', 'usr/lib64', '/lib64'],
        ...['--symlink', 'usr/bin', '/sbin'],
        ...READABLE.flatMap(path => ['--ro-bind-try', path, path]),
        ...['--proc', '/proc'],
        ...['--dev', '/dev'],
        ...['--tmpfs', '/tmp'],
        ...['--tmpfs', home],
        ...['--tmpfs', '/work'],
        ...['--chdir', '/work'],
        '--unshare-pid',
        '--unshare-ipc',
        ...['--unshare-uts', '--hostname', 'sandbox'],
        '--die-with-parent',
        '--clearenv',
        ...['--setenv', 'PATH', '/usr/bin'],
        ...['--setenv', 'HOME', home],
        ...['--setenv', 'LANG', 'C.UTF-8'],
        ...input.binds.flatMap(({ from, to, writable }) => [writable ? '--bind' : '--ro-bind', from, to]),
        ...Object.entries(input.env).flatMap(([name, value]) => ['--setenv', name, value]),
        ...['--ro-bind', program, program],
        program,
        ...input.args,
    ];
    return { command: 'bwrap' as const, args };
});

/** The error when the last words of a sandboxed program come from the sandbox: it is installed, but could not start. */
export const sandboxFailure = (stderr: string) => {
    if (stderr.startsWith('bwrap: '))
        return new ProviderError({
            kind: 'noSandbox',
            message: 'The sandbox cannot start. Run "bwrap --ro-bind / / true" in a terminal to see why.',
        });
    // Those of windows/sandbox.cs: the kind of error and its number.
    const reason = isWindows && /^sandbox: (\w+ [0-9a-f]+)/.exec(stderr)?.[1];
    return reason
        ? new ProviderError({ kind: 'noSandbox', message: `Windows cannot start the sandbox (${reason}). Restart the computer.` })
        : undefined;
};
