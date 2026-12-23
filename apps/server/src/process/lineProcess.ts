import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import type { PlatformError } from 'effect/PlatformError';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as Stream from 'effect/Stream';
import { ProviderError, TERMINAL } from '../provider/Provider.ts';

interface CommandInput {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
}

const spawner = Layer.provide(NodeChildProcessSpawner.layer, Layer.merge(NodeFileSystem.layer, NodePath.layer));

/** The cause is dropped on purpose: it quotes the arguments, which hold the system prompt. */
const toProviderError = (command: string) => (error: PlatformError) =>
    // A missing `cwd` is NotFound too, but comes from another module.
    error.reason._tag === 'NotFound' && error.reason.module === 'ChildProcess'
        ? new ProviderError({ kind: 'notInstalled', message: `"${command}" is not installed, or it is not on your PATH.` })
        : new ProviderError({ kind: 'failed', message: `Could not run "${command}". Check that it works in ${TERMINAL}.` });

/** How long to wait for the end of something that runs commands: a little longer than until the SIGKILL below. */
export const STOP_LIMIT = '2500 millis';

/** Closing the scope sends SIGTERM, and SIGKILL after 2 s. */
const spawn = (input: CommandInput, stdin: 'ignore' | { readonly stream: 'pipe'; readonly endOnDone: false }, stderr: 'pipe' | 'ignore' = 'pipe') =>
    ChildProcess.make(input.command, input.args, { cwd: input.cwd, env: input.env, stdin, stderr, forceKillAfter: '2 seconds' }).pipe(
        Effect.mapError(toProviderError(input.command)),
        Effect.provide(spawner)
    );

/**
 * A process that is spoken to in lines. `lines` can be read once, and fails with `stopped` when the process is gone. Its
 * message is the raw end of stderr: do not show or log it as it is.
 */
export const startLineProcess = Effect.fn('startLineProcess')(function* (input: CommandInput) {
    const handle = yield* spawn(input, { stream: 'pipe', endOnDone: false });
    const stopped = (message: string) => new ProviderError({ kind: 'stopped', message });

    let errorText = '';
    const readingErrors = yield* handle.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach(text => Effect.sync(() => void (errorText = (errorText + text).slice(-1000)))),
        Effect.ignore,
        Effect.forkScoped
    );

    const lines = handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapError(() => stopped(`"${input.command}" stopped.`)),
        Stream.concat(
            // A process it left behind can keep stderr open.
            Effect.timeoutOption(Fiber.await(readingErrors), '1 second').pipe(
                Effect.map(() => Stream.fail(stopped(errorText.trim().slice(-300)))),
                Stream.unwrap
            )
        )
    );

    /** A line written while the process dies can get lost without an error here. Then `lines` fails. */
    const write = (line: string) =>
        Stream.make(Buffer.from(`${line}\n`)).pipe(
            Stream.run(handle.stdin),
            Effect.mapError(() => stopped(`"${input.command}" stopped.`))
        );

    return { lines, write };
});

/** What a command writes to stdout, as it comes. Ends with the command, whatever its exit code. */
export const readBytes = (input: CommandInput) =>
    // Nobody reads stderr here, and a full pipe would stop the command.
    spawn(input, 'ignore', 'ignore').pipe(
        Effect.map(({ stdout }) => Stream.mapError(stdout, toProviderError(input.command))),
        Stream.unwrap
    );

/** Runs a command to its end, for at most 15 seconds. */
export const runCommand = Effect.fn('runCommand')(
    function* (input: CommandInput) {
        const handle = yield* spawn(input, 'ignore');
        return yield* Effect.all(
            {
                stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
                stderr: Stream.mkString(Stream.decodeText(handle.stderr)),
                exitCode: Effect.map(handle.exitCode, Number),
            },
            { concurrency: 'unbounded' }
        ).pipe(Effect.mapError(toProviderError(input.command)));
    },
    Effect.scoped,
    (effect, input) =>
        Effect.timeoutOrElse(effect, {
            duration: '15 seconds',
            orElse: () =>
                Effect.fail(new ProviderError({ kind: 'failed', message: `"${input.command}" did not answer within 15 seconds. Try again.` })),
        })
);
