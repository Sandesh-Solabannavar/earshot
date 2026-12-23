import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionRecord } from '@earshot/contracts';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { assert, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as PlatformError from 'effect/PlatformError';
import { vi } from 'vitest';
import * as ServerConfig from '../config.ts';
import { isWindows } from '../../test/programs.ts';
import * as History from './History.ts';
import * as JsonFile from './jsonFile.ts';

const provideHistory = (folder: string, changeFiles: Partial<FileSystem.FileSystem> = {}) =>
    Effect.provide(
        History.layer.pipe(
            Layer.provide(JsonFile.layer),
            Layer.provide(
                Layer.effect(
                    FileSystem.FileSystem,
                    Effect.map(FileSystem.FileSystem, real => ({ ...real, ...changeFiles }))
                )
            ),
            Layer.provide(NodeFileSystem.layer),
            Layer.provide(ServerConfig.layer),
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ TOKEN: 'a'.repeat(32), EARSHOT_CONFIG_DIR: folder })))
        )
    );

/** The config folder is `<home>/config`, so a test can also put something beside it. */
const withHistory =
    <A, E>(test: (folder: string, home: string) => Effect.Effect<A, E, History.History>, changeFiles?: Partial<FileSystem.FileSystem>) =>
    () =>
        Effect.acquireUseRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), 'earshot-history-'))),
            home => test(join(home, 'config'), home).pipe(provideHistory(join(home, 'config'), changeFiles)),
            home => Effect.sync(() => rmSync(home, { recursive: true }))
        );

const save = (folder: string, name: string, text: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), text);
};

const record = (sessionId: string): SessionRecord => ({
    sessionId,
    createdAt: Number(sessionId),
    lastUpdated: Number(sessionId) + 5000,
    profile: 'interview',
    customPrompt: null,
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    conversationHistory: [{ timestamp: 1700000001000, transcription: 'What is a process?', ai_response: 'A running program.' }],
    screenAnalysisHistory: [{ timestamp: 1700000002000, prompt: 'Solve this', response: '42', model: 'claude-sonnet-5-6' }],
});

const failure = Effect.fail(PlatformError.systemError({ _tag: 'PermissionDenied', module: 'FileSystem', method: 'remove' }));

it.effect(
    'lists history newest first and skips an unreadable file',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            assert.deepStrictEqual(yield* history.list, []);
            assert.isFalse(existsSync(folder));

            yield* history.save(record('999'));
            yield* history.save(record('1700000000000'));
            save(join(folder, 'history'), '1800000000000.json', '{"sessionId":');
            save(join(folder, 'history'), '1800000000001.json', '{"conversationHistory":5}');
            save(join(folder, 'history'), 'notes.txt', 'not a session');
            assert.deepStrictEqual(yield* history.list, [
                {
                    id: '1700000000000',
                    createdAt: 1700000000000,
                    lastUpdated: 1700000005000,
                    messageCount: 1,
                    screenCount: 1,
                    profile: 'interview',
                },
                { id: '999', createdAt: 999, lastUpdated: 5999, messageCount: 1, screenCount: 1, profile: 'interview' },
            ]);
        })
    )
);

it.effect(
    'saves turns and screen answers in the old format',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            yield* history.save(record('1700000000000'));
            const path = join(folder, 'history', '1700000000000.json');
            assert.strictEqual(
                readFileSync(path, 'utf8'),
                `{
  "sessionId": "1700000000000",
  "createdAt": 1700000000000,
  "lastUpdated": 1700000005000,
  "profile": "interview",
  "customPrompt": null,
  "provider": "claude",
  "model": "claude-sonnet-5-6",
  "conversationHistory": [
    {
      "timestamp": 1700000001000,
      "transcription": "What is a process?",
      "ai_response": "A running program."
    }
  ],
  "screenAnalysisHistory": [
    {
      "timestamp": 1700000002000,
      "prompt": "Solve this",
      "response": "42",
      "model": "claude-sonnet-5-6"
    }
  ]
}`
            );
            if (!isWindows) assert.strictEqual(statSync(join(folder, 'history')).mode & 0o777, 0o700);
            // Without this a version before 0.0.1 would wipe the folder.
            assert.strictEqual(readFileSync(join(folder, 'config.json'), 'utf8'), '{\n  "configVersion": 1\n}');
            assert.deepStrictEqual(yield* history.get('1700000000000'), record('1700000000000'));
        })
    )
);

it.effect.skipIf(isWindows)(
    'saves a session with mode 0600, but leaves a file it only reads alone',
    withHistory(folder =>
        Effect.gen(function* () {
            const path = join(folder, 'history', '1700000000000.json');
            const mode = () => statSync(path).mode & 0o777;
            const history = yield* History.History;
            yield* history.save(record('1700000000000'));
            assert.strictEqual(mode(), 0o600);

            chmodSync(path, 0o644);
            yield* history.list;
            yield* history.get('1700000000000');
            assert.strictEqual(mode(), 0o644);
            yield* history.save(record('1700000000000'));
            assert.strictEqual(mode(), 0o600);
        })
    )
);

it.effect(
    'reads a session from the first versions',
    withHistory(folder =>
        Effect.gen(function* () {
            const conversationHistory = [{ timestamp: 1700000001000, transcription: 'Hello?', ai_response: 'Hi.' }];
            const old = { sessionId: '1700000000000', createdAt: 1700000000000, lastUpdated: 1700000001000, conversationHistory };
            save(join(folder, 'history'), '1700000000000.json', JSON.stringify(old));
            const session = yield* (yield* History.History).get('1700000000000');
            assert.deepStrictEqual(session, { ...old, profile: null, customPrompt: null, screenAnalysisHistory: [] });
        })
    )
);

it.effect(
    'deletes one session or all of them, with what is left of broken ones',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            for (const id of ['1', '2', '3']) yield* history.save(record(id));
            yield* history.delete('2');
            assert.deepStrictEqual(readdirSync(join(folder, 'history')), ['1.json', '3.json']);
            assert.include((yield* Effect.flip(history.get('2'))).message, 'could not be found');
            save(join(folder, 'history'), '4.json.broken', 'What is a pro');
            yield* history.deleteAll;
            assert.deepStrictEqual(readdirSync(join(folder, 'history')), []);
            assert.isTrue(existsSync(join(folder, 'config.json')));
        })
    )
);

it.effect(
    'refuses an id that is not digits',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            save(folder, 'credentials.json', '{"openaiKey":"sk-test"}');
            for (const id of ['../credentials', '', '1/../../credentials', '1\n']) {
                for (const call of [history.get(id), history.delete(id), history.save({ ...record('1'), sessionId: id })]) {
                    assert.strictEqual((yield* Effect.flip(call)).message, 'This is not a valid session.');
                }
            }
            assert.deepStrictEqual(readdirSync(folder), ['credentials.json']);
        })
    )
);

it.effect(
    'a failed save is an error without the question or the answer',
    withHistory(folder =>
        Effect.gen(function* () {
            save(folder, 'history', 'a file where the folder should be');
            const error = yield* Effect.flip((yield* History.History).save(record('1700000000000')));
            assert.strictEqual(error._tag, 'AppError');
            assert.include(error.message, 'Could not write');
            assert.notMatch(String(error) + JSON.stringify(error), /process|program/);
        })
    )
);

it.effect(
    'eraseAll removes everything inside the config folder',
    withHistory((folder, home) =>
        Effect.gen(function* () {
            const history = yield* History.History;
            yield* history.eraseAll;
            assert.isFalse(existsSync(folder));

            yield* history.save(record('1700000000000'));
            save(join(folder, 'providers', 'claude'), 'state.json', '{}');
            save(folder, 'credentials.json', '{}');
            save(folder, '.hidden', '');
            save(join(home, 'other'), 'mine.txt', 'keep');
            symlinkSync(join(home, 'other'), join(folder, 'link'), 'junction');
            symlinkSync(join(home, 'other'), join(folder, 'providers', 'link'), 'junction');
            // Windows lets only administrators link to a file.
            if (!isWindows) symlinkSync(join(home, 'other', 'mine.txt'), join(folder, 'config.json.broken'));
            yield* history.eraseAll;
            assert.deepStrictEqual(readdirSync(folder), []);
            assert.strictEqual(readFileSync(join(home, 'other', 'mine.txt'), 'utf8'), 'keep');
        })
    )
);

it.live.each([
    ['', true],
    [', also without bwrap', false],
] as const)('eraseAll deletes a folder that a program inside has locked%s', ([, hasBwrap]) =>
    withHistory((folder, home) =>
        Effect.gen(function* () {
            const locked = join(folder, 'providers', 'antigravity');
            save(join(locked, 'antigravity-cli', 'conversations'), 'chat.db', 'my question');
            save(folder, 'credentials.json', '{}');
            save(join(home, 'other'), 'mine.txt', 'keep');
            symlinkSync(join(home, 'other'), join(locked, 'link'), 'junction');
            const chats = join(locked, 'antigravity-cli', 'conversations');
            if (isWindows) spawnSync('icacls', [chats, '/inheritance:r', '/deny', '*S-1-1-0:F']);
            else {
                chmodSync(chats, 0o500);
                chmodSync(locked, 0);
            }
            if (!hasBwrap && !isWindows) {
                mkdirSync(join(home, 'bin'));
                for (const name of ['chmod', 'rm']) symlinkSync(`/usr/bin/${name}`, join(home, 'bin', name));
                vi.stubEnv('PATH', join(home, 'bin'));
            }
            yield* (yield* History.History).eraseAll;
            assert.deepStrictEqual(readdirSync(folder), []);
            assert.strictEqual(readFileSync(join(home, 'other', 'mine.txt'), 'utf8'), 'keep');
        }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
    )()
);

it.effect(
    'eraseAll waits for a running save',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            yield* Effect.all([history.save(record('1')), history.save(record('2')), history.eraseAll], { concurrency: 'unbounded' });
            assert.deepStrictEqual(readdirSync(folder), []);
        })
    )
);

it.effect('eraseAll refuses the home folder, its parents and links to them', () => {
    const removed: string[] = [];
    // These are real folders, so nothing may be deleted even if the check is wrong.
    const remove: FileSystem.FileSystem['remove'] = path => Effect.sync(() => void removed.push(path));
    return Effect.acquireUseRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'earshot-history-'))),
        folder =>
            Effect.gen(function* () {
                symlinkSync(homedir(), join(folder, 'link'), 'junction');
                for (const configDir of ['/', homedir(), `${homedir()}/`, dirname(homedir()), join(folder, 'link')]) {
                    const erase = Effect.flatMap(History.History, history => history.eraseAll);
                    const error = yield* Effect.flip(erase.pipe(provideHistory(configDir, { remove })));
                    assert.include(error.message, 'nothing was deleted');
                }
                assert.deepStrictEqual(removed, []);
            }),
        folder => Effect.sync(() => rmSync(folder, { recursive: true }))
    );
});

it.live.skipIf(!isWindows)('eraseAll knows another drive from the home folder, but never empties a whole one', () => {
    const removed: string[] = [];
    // The drives of this computer are not known, so these paths are never touched.
    const fake = (configDir: string) => ({
        remove: (path: string) => Effect.sync(() => void removed.push(path)),
        readDirectory: () => Effect.succeed(['config.json']),
        realPath: (path: string) => Effect.succeed(path === homedir() ? 'Q:\\Users\\me' : configDir),
    });
    const eraseIn = (configDir: string) =>
        Effect.flatMap(History.History, history => history.eraseAll).pipe(provideHistory(configDir, fake(configDir)));
    return Effect.gen(function* () {
        yield* eraseIn('R:\\config');
        assert.deepStrictEqual(removed, ['R:\\config\\config.json']);
        assert.include((yield* Effect.flip(eraseIn('R:\\'))).message, 'R:\\ is a whole drive, so nothing was deleted');
        assert.lengthOf(removed, 1);
    });
});

it.live.skipIf(!isWindows)('eraseAll says when something of a sandbox is left, but deletes the rest', () => {
    vi.stubEnv('SANDBOX_PROGRAM', 'missing.exe');
    return withHistory(folder =>
        Effect.gen(function* () {
            save(folder, 'credentials.json', '{}');
            assert.include((yield* Effect.flip((yield* History.History).eraseAll)).message, 'sandbox');
            assert.deepStrictEqual(readdirSync(folder), []);
        })
    )().pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
});

it.effect('eraseAll fails when something is left, but deletes the rest', () => {
    const remove: FileSystem.FileSystem['remove'] = (path, options) =>
        path.endsWith('config.json')
            ? failure
            : Effect.flatMap(FileSystem.FileSystem, real => real.remove(path, options)).pipe(Effect.provide(NodeFileSystem.layer));
    return withHistory(
        folder =>
            Effect.gen(function* () {
                const history = yield* History.History;
                yield* history.save(record('1700000000000'));
                assert.include((yield* Effect.flip(history.eraseAll)).message, `Could not delete ${folder}`);
                assert.deepStrictEqual(readdirSync(folder), ['config.json']);
            }),
        { remove }
    )();
});
