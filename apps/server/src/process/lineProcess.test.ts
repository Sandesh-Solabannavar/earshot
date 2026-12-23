import { tmpdir } from 'node:os';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { runCommand, startLineProcess } from './lineProcess.ts';

const node = (script: string) => ({ command: process.execPath, args: ['-e', script], cwd: tmpdir(), env: {} });

it.live('gives the lines and then fails with the end of stderr', () =>
    Effect.gen(function* () {
        const { lines } = yield* startLineProcess(node('console.log("one\\ntwo"); console.error("x".repeat(400) + "the end")'));
        const seen: string[] = [];
        const error = yield* Effect.flip(Stream.runForEach(lines, line => Effect.sync(() => void seen.push(line))));
        assert.deepStrictEqual(seen, ['one', 'two']);
        assert.strictEqual(error.kind, 'stopped');
        assert.strictEqual(error.message, 'x'.repeat(293) + 'the end');
    })
);

it.live('writes lines, and fails to write to a process that is gone', () =>
    Effect.gen(function* () {
        const { lines, write } = yield* startLineProcess(
            node(
                'require("readline").createInterface({ input: process.stdin }).on("line", line => { console.log(line); if (line === "b") process.exit(); })'
            )
        );
        const seen: string[] = [];
        yield* write('a');
        yield* write('b');
        yield* Effect.flip(Stream.runForEach(lines, line => Effect.sync(() => void seen.push(line))));
        assert.deepStrictEqual(seen, ['a', 'b']);
        assert.strictEqual((yield* Effect.flip(write('c'))).kind, 'stopped');
    })
);

it.live('fails to write to a process that dies while it is written to', () =>
    Effect.gen(function* () {
        const { write } = yield* startLineProcess(node('setTimeout(() => process.exit(), 50)'));
        assert.strictEqual((yield* Effect.flip(write('x'.repeat(1_000_000)))).kind, 'stopped');
    })
);

it.live('tells a missing program from a missing folder', () =>
    Effect.gen(function* () {
        const input = { command: '/nonexistent/program', args: [], cwd: tmpdir(), env: {} };
        assert.strictEqual((yield* Effect.flip(startLineProcess(input))).kind, 'notInstalled');
        assert.strictEqual((yield* Effect.flip(runCommand(input))).kind, 'notInstalled');
        assert.strictEqual((yield* Effect.flip(runCommand({ ...node(''), cwd: '/nonexistent' }))).kind, 'failed');
    })
);

it.live('runs a command and gives its output', () =>
    Effect.gen(function* () {
        const result = yield* runCommand(node('process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3'));
        assert.deepStrictEqual(result, { stdout: 'out', stderr: 'err', exitCode: 3 });
    })
);

it.effect('ends a command after 15 seconds', () =>
    Effect.gen(function* () {
        const running = yield* Effect.forkChild(Effect.flip(runCommand(node('setInterval(() => {}, 1000)'))), { startImmediately: true });
        yield* TestClock.adjust('15 seconds');
        const error = yield* Fiber.join(running);
        assert.strictEqual(error.kind, 'failed');
        assert.include(error.message, '15 seconds');
    })
);
