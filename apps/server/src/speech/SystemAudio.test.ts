import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, assert, beforeEach, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { isWindows } from '../../test/programs.ts';
import { settle, until } from '../../test/storage.ts';
import { vi } from 'vitest';
import * as SystemAudio from './SystemAudio.ts';

// Windows has no parec: there the page records, see CallAudio.test.ts.
const FAKE = fileURLToPath(new URL('../../test/fake-parec.mjs', import.meta.url));
const NO_SOUND = 'The sound of this computer cannot be recorded. Check that its sound works, then start a new session.';
const chunk = { pieces: [4800] };

let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'earshot-parec-'));
    process.env.PULSE_FAKE_PAREC = folder;
});
afterEach(() => {
    delete process.env.PULSE_FAKE_PAREC;
    rmSync(folder, { recursive: true });
});

const does = (...runs: ReadonlyArray<{ readonly warnings?: number; readonly pieces?: ReadonlyArray<number>; readonly stays?: boolean }>) =>
    writeFileSync(join(folder, 'runs'), JSON.stringify(runs));
const starts = (): ReadonlyArray<{ readonly args: ReadonlyArray<string>; readonly pid: number; readonly env: ReadonlyArray<string> }> =>
    existsSync(join(folder, 'log'))
        ? readFileSync(join(folder, 'log'), 'utf8')
              .split('\n')
              // The end of the last line can still be on its way.
              .slice(0, -1)
              .map(line => JSON.parse(line))
        : [];
const isGone = (pid: number) => {
    try {
        return !process.kill(pid, 0);
    } catch {
        return true;
    }
};
/** Waits until the given start has ended, and everything that follows waits for the clock. */
const ended = (start: number) =>
    Effect.andThen(
        until(() => starts().length === start && isGone(starts()[start - 1]!.pid)),
        settle
    );

/** Records in the background. */
const record = Effect.gen(function* () {
    const { chunks } = SystemAudio.make(FAKE);
    const heard: Uint8Array[] = [];
    const recording = yield* Effect.forkChild(Effect.flip(Stream.runForEach(chunks, chunk => Effect.sync(() => void heard.push(chunk)))));
    return { heard, recording, error: Effect.map(Fiber.join(recording), ({ message }) => message) };
});

it.effect.skipIf(isWindows)('cuts parec output into 0.1 s chunks', () =>
    Effect.gen(function* () {
        does({ pieces: [1, 4800, 9000, 599, 4799], stays: true });
        const { heard, recording } = yield* record;
        yield* until(() => heard.length === 3);
        assert.deepStrictEqual(
            heard.map(chunk => chunk.length),
            [4800, 4800, 4800]
        );
        assert.deepStrictEqual(Buffer.concat(heard), Buffer.from(Array.from({ length: 14_400 }, (_, index) => index % 251)));
        const [{ args, pid }] = starts() as [ReturnType<typeof starts>[0]];
        assert.strictEqual(args.join(' '), '-d @DEFAULT_MONITOR@ --format=s16le --rate=24000 --channels=1 --latency-msec=50');
        yield* Fiber.interrupt(recording);
        assert.isTrue(isGone(pid));
    })
);

it.effect.skipIf(isWindows)('gives parec what it needs to find the sound server, but no keys', () =>
    Effect.gen(function* () {
        for (const name of ['OPENAI_API_KEY', 'GROQ_API_KEY', 'MY_SECRET', 'XDG_RUNTIME_DIR', 'PULSE_SERVER']) vi.stubEnv(name, 'x');
        does({ ...chunk, stays: true });
        const { heard, recording } = yield* record;
        yield* until(() => heard.length === 1);
        yield* Fiber.interrupt(recording);
        const { env } = starts()[0]!;
        assert.includeMembers([...env], ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'PULSE_SERVER']);
        assert.notMatch(env.join(), /KEY|SECRET/);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
);

it.effect.skipIf(isWindows)('fails when parec is missing or silent for 3 s after starting', () =>
    Effect.gen(function* () {
        const { chunks } = SystemAudio.make('/nonexistent/parec');
        assert.strictEqual((yield* Effect.flip(Stream.runDrain(chunks))).message, 'Install parec (libpulse) to hear the call');

        // Less than a chunk is not enough.
        does({ pieces: [4799], stays: true });
        const { recording, error } = yield* record;
        yield* until(() => starts().length === 1);
        yield* TestClock.adjust('2999 millis');
        assert.isUndefined(recording.pollUnsafe());
        yield* TestClock.adjust('1 millis');
        assert.strictEqual(yield* error, NO_SOUND);
        assert.lengthOf(starts(), 1);
        assert.isTrue(isGone(starts()[0]!.pid));
    })
);

it.effect.skipIf(isWindows)('fails at once when the sound server is gone at the start', () =>
    Effect.gen(function* () {
        does({});
        const { error } = yield* record;
        assert.strictEqual(yield* error, NO_SOUND);
        assert.lengthOf(starts(), 1);
    })
);

it.effect.skipIf(isWindows)('restarts parec after 1 s when it stops mid-session', () =>
    Effect.gen(function* () {
        // Two restarts fail, the third one works. Then three in a row fail.
        does(chunk, {}, {}, chunk, {});
        const { heard, recording, error } = yield* record;
        for (const start of [1, 2, 3, 4, 5, 6]) {
            yield* ended(start);
            yield* TestClock.adjust('999 millis');
            yield* settle;
            assert.lengthOf(starts(), start);
            assert.isUndefined(recording.pollUnsafe());
            yield* TestClock.adjust('1 millis');
        }
        assert.strictEqual(yield* error, NO_SOUND);
        assert.lengthOf(starts(), 7);
        assert.lengthOf(heard, 2);
    })
);

it.effect.skipIf(isWindows)('restarts parec when it gives nothing for 3 s mid-session', () =>
    Effect.gen(function* () {
        does({ ...chunk, stays: true });
        const { heard } = yield* record;
        yield* until(() => heard.length === 1);
        yield* settle;
        yield* TestClock.adjust('3 seconds');
        yield* ended(1);
        yield* TestClock.adjust('1 seconds');
        yield* until(() => heard.length === 2);
        assert.lengthOf(starts(), 2);
    })
);

it.effect.skipIf(isWindows)('warnings of parec, however many, do not hold up the sound', () =>
    Effect.gen(function* () {
        does({ warnings: 1_000_000, ...chunk, stays: true });
        const { heard } = yield* record;
        yield* until(() => heard.length === 1);
    })
);
