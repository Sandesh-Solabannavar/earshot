import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { isWindows } from '../test/programs.ts';
import { storage, withFolder } from '../test/storage.ts';
import { describeUnexpected, Log, type LogEntry, make } from './log.ts';

const withLog = <A, E>(folder: string, test: Effect.Effect<A, E>, options?: Parameters<typeof make>[0]) =>
    test.pipe(Effect.provide(Layer.effect(Log, make(options)).pipe(Layer.provide(storage(folder)))));
const read = (folder: string, name = 'new') => readFileSync(join(folder, 'log', `${name}.jsonl`), 'utf8');

it.effect(
    'writes each entry at once in a line of its own, goes on after a restart, and says that the app ended',
    withFolder(folder =>
        Effect.gen(function* () {
            for (const ms of [1, 2]) {
                yield* withLog(
                    folder,
                    Effect.gen(function* () {
                        const log = yield* Log;
                        log({ event: 'freeze', ms });
                        assert.include(read(folder), `"ms":${ms}`);
                    })
                );
            }
            const line = (rest: string) => `{"time":"1970-01-01T00:00:00.000Z",${rest}}\n`;
            const end = line('"event":"end"');
            assert.strictEqual(read(folder), line('"event":"freeze","ms":1') + end + line('"event":"freeze","ms":2') + end);
            if (!isWindows) assert.strictEqual(statSync(join(folder, 'log', 'new.jsonl')).mode & 0o777, 0o600);
        })
    )
);

it.effect(
    'keeps at most two files, and drops the oldest entries',
    withFolder(folder =>
        withLog(
            folder,
            Effect.gen(function* () {
                const log = yield* Log;
                for (let ms = 10; ms < 40; ms++) log({ event: 'freeze', ms });
                assert.deepStrictEqual(readdirSync(join(folder, 'log')), ['new.jsonl', 'old.jsonl']);
                const both = read(folder, 'old') + read(folder);
                assert.isAtMost(both.length, 1000);
                assert.notInclude(both, '"ms":10');
                assert.include(read(folder), '"ms":39');
            }),
            { maxBytes: 500 }
        )
    )
);

it.effect(
    'lets no sentence in, also when a value is not what its type says',
    withFolder(folder =>
        withLog(
            folder,
            Effect.gen(function* () {
                const log = yield* Log;
                log({ event: 'startFailed', reason: 'failed', provider: 'claude', model: 'What is a closure?' });
                log({ event: 'startFailed', reason: 'failed', provider: 'claude', model: 'claude-opus-5-6[1m]' });
                assert.notInclude(read(folder), 'closure');
                assert.include(read(folder), '"model":"?"');
                assert.include(read(folder), '"model":"claude-opus-5-6[1m]"');
            })
        )
    )
);

it.effect(
    'does not disturb the app when it cannot write',
    withFolder(folder =>
        Effect.gen(function* () {
            mkdirSync(folder);
            writeFileSync(join(folder, 'log'), 'A file where the folder should be.');
            yield* withLog(
                folder,
                Effect.map(Log, log => log({ event: 'pageBack' }))
            );
        })
    )
);

it.live(
    'notices when the server did nothing for a while',
    withFolder(folder =>
        withLog(
            folder,
            Effect.gen(function* () {
                yield* Effect.sleep('20 millis');
                const until = Date.now() + 1500;
                while (Date.now() < until);
                yield* Effect.sleep('50 millis');
                const { event, ms } = JSON.parse(read(folder)) as { event: string; ms: number };
                assert.strictEqual(event, 'freeze');
                assert.isAtLeast(ms, 400);
            }),
            { freezeMs: 400 }
        )
    )
);

it('names the kind and the place of an exception, but not its words', () => {
    const at = (entry: LogEntry) => (entry.event === 'unexpected' ? entry.at : '');
    const error = new TypeError('could quote "a secret"\n    at secret (words.ts:1:1)');
    const entry = describeUnexpected('listening', error);
    assert.deepInclude(entry, { event: 'unexpected', where: 'listening', error: 'TypeError' });
    assert.match(at(entry), /^log\.test\.ts:\d+:\d+$/);
    assert.deepStrictEqual(describeUnexpected('ai', 'a secret'), { event: 'unexpected', where: 'ai', error: 'string', at: '' });
});
