import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppError, SessionRecord } from '@earshot/contracts';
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
import { savedAnswers, savedSessions } from '../../test/storage.ts';
import * as History from './History.ts';
import * as JsonFile from './jsonFile.ts';

const historyLayer = (folder: string, changeFiles: Partial<FileSystem.FileSystem> = {}) =>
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
    );

/** The config folder is `<home>/config`, so a test can also put something beside it. */
const withHistory =
    <A, E>(test: (folder: string, home: string) => Effect.Effect<A, E, History.History>, changeFiles?: Partial<FileSystem.FileSystem>) =>
    () =>
        Effect.acquireUseRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), 'earshot-history-'))),
            home => test(join(home, 'config'), home).pipe(Effect.provide(historyLayer(join(home, 'config'), changeFiles))),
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

/** The text of every file of the database. */
const contents = (folder: string) =>
    readdirSync(folder)
        .filter(name => name.startsWith('sessions.sqlite'))
        .map(name => readFileSync(join(folder, name), 'latin1'))
        .join('');

it.effect(
    'lists sessions newest first, and makes no file only to look',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            assert.deepStrictEqual(yield* history.list, []);
            yield* history.delete('1');
            assert.include((yield* Effect.flip(history.get('1'))).message, 'could not be found');
            assert.isFalse(existsSync(folder));

            yield* history.save(record('999'));
            yield* history.save(record('1700000000000'));
            assert.deepStrictEqual(yield* history.list, [
                {
                    id: '1700000000000',
                    createdAt: 1700000000000,
                    lastUpdated: 1700000005000,
                    messageCount: 1,
                    screenCount: 1,
                    hasFullText: false,
                    profile: 'interview',
                },
                { id: '999', createdAt: 999, lastUpdated: 5999, messageCount: 1, screenCount: 1, hasFullText: false, profile: 'interview' },
            ]);
        })
    )
);

it.effect(
    'saves a session again with every answer, and keeps it for the next start',
    withHistory(folder =>
        Effect.gen(function* () {
            const first = record('1700000000000');
            const turn = { timestamp: 1700000003000, transcription: "It's “quoted”?\n😀", ai_response: '' };
            const second = { ...first, lastUpdated: 1700000009000, conversationHistory: [...first.conversationHistory, turn] };
            const history = yield* History.History;
            yield* history.save(first);
            assert.deepStrictEqual(yield* history.get('1700000000000'), first);
            yield* history.save(second);
            assert.deepStrictEqual(yield* history.get('1700000000000'), second);
            assert.deepStrictEqual(savedAnswers(folder).toSorted(), ['', '42', 'A running program.']);
            // Without this a version before 0.0.1 would wipe the folder.
            assert.strictEqual(readFileSync(join(folder, 'config.json'), 'utf8'), '{\n  "configVersion": 1\n}');
            const again = yield* Effect.provide(
                Effect.flatMap(History.History, history => history.get('1700000000000')),
                historyLayer(folder)
            );
            assert.deepStrictEqual(again, second);
        })
    )
);

it.effect(
    'keeps which model took over and the summary, also in a database from before both',
    withHistory(folder =>
        Effect.gen(function* () {
            const old = record('1700000000000');
            yield* Effect.provide(
                Effect.flatMap(History.History, history => history.save(old)),
                historyLayer(folder),
                // With a connection of its own, which is closed before the database is changed.
                { local: true }
            );
            const database = new DatabaseSync(join(folder, 'sessions.sqlite'));
            database.exec(`
                ALTER TABLE sessions DROP COLUMN fallback_provider;
                ALTER TABLE sessions DROP COLUMN fallback_model;
                ALTER TABLE sessions DROP COLUMN summary;
                DROP TABLE heard;
                DELETE FROM effect_sql_migrations WHERE migration_id > 1;
            `);
            database.close();

            const history = yield* History.History;
            assert.deepStrictEqual(yield* history.get('1700000000000'), old);
            // It takes over in the middle of a session that was saved before.
            const switched = { ...old, fallback: { provider: 'codex', model: 'gpt-x' } };
            yield* history.save(switched);
            assert.deepStrictEqual(yield* history.get('1700000000000'), switched);
            yield* history.saveSummary('1700000000000', '- First.');
            yield* history.saveSummary('1700000000000', '- Second.');
            // A session that still saves an answer leaves it alone.
            yield* history.save(switched);
            assert.deepStrictEqual(yield* history.get('1700000000000'), { ...switched, summary: '- Second.' });
            yield* history.delete('1700000000000');
            yield* history.saveSummary('1700000000000', '- Too late.');
            assert.deepStrictEqual(savedSessions(folder), []);
        })
    )
);

it.effect(
    'keeps the full text in the order it was said, finds words in it, and deletes it with the call',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            const hi = { timestamp: 1000, isOwn: false, text: 'Hi, “zebra” 😀' };
            const you = { timestamp: 2000, isOwn: true, text: 'You ask about the setup fee.' };
            const late = { timestamp: 1500, isOwn: false, text: 'The fee?\nIt is a setup problem.' };
            const only: SessionRecord = { ...record('1'), conversationHistory: [], screenAnalysisHistory: [], fullText: [hi, you] };
            yield* history.save(only);
            // A long sentence takes longer to turn into text than a short one after it.
            yield* history.save({ ...only, fullText: [hi, you, late] });
            yield* history.save({ ...only, fullText: [hi, you] });
            yield* history.save(record('2'));
            assert.deepStrictEqual((yield* history.get('1')).fullText, [hi, late, you]);
            assert.notProperty(yield* history.get('2'), 'fullText');
            assert.deepStrictEqual(
                (yield* history.list).map(({ id, hasFullText }) => [id, hasFullText]),
                [
                    ['2', false],
                    ['1', true],
                ]
            );

            assert.deepStrictEqual(yield* history.search('Setup FEE'), [
                { id: '1', kind: 'heard', position: 1, text: 'The fee? It is a setup problem.' },
            ]);
            assert.deepStrictEqual(yield* history.search('setup about'), [
                { id: '1', kind: 'heard', position: 2, text: 'You ask about the setup fee.' },
            ]);
            // From two sentences it is the one with most of the words.
            assert.deepStrictEqual(yield* history.search('zebra fee setup'), [
                { id: '1', kind: 'heard', position: 1, text: 'The fee? It is a setup problem.' },
            ]);
            assert.deepStrictEqual(yield* history.search('zebra giraffe'), []);
            // An answer comes before the text.
            yield* history.save({ ...record('1'), fullText: [hi, you, late, { ...late, text: 'A process.' }] });
            assert.deepStrictEqual(
                (yield* history.search('process')).map(({ id, kind }) => [id, kind]),
                [
                    ['1', 'question'],
                    ['2', 'question'],
                ]
            );

            assert.include(contents(folder), 'zebra');
            yield* history.delete('1');
            assert.notInclude(contents(folder), 'zebra');
            assert.deepStrictEqual(yield* history.search('zebra'), []);
        })
    )
);

it.effect.skipIf(isWindows)(
    'only the owner of the account can read the sessions',
    withHistory(folder =>
        Effect.gen(function* () {
            yield* (yield* History.History).save(record('1700000000000'));
            assert.strictEqual(statSync(folder).mode & 0o777, 0o700);
            const names = readdirSync(folder).filter(name => name.startsWith('sessions.sqlite'));
            assert.isAtLeast(names.length, 2);
            for (const name of names) assert.strictEqual(statSync(join(folder, name)).mode & 0o777, 0o600);
        })
    )
);

it.effect(
    'takes over the files of older versions once, and leaves those that it cannot read',
    withHistory(folder =>
        Effect.gen(function* () {
            const files = join(folder, 'history');
            save(files, '1700000000000.json', JSON.stringify(record('1700000000000')));
            // The first versions saved less.
            const conversationHistory = [{ timestamp: 1600000001000, transcription: 'Hello?', ai_response: 'Hi.' }];
            const old = { sessionId: '1600000000000', createdAt: 1600000000000, lastUpdated: 1600000001000, conversationHistory };
            save(files, '1600000000000.json', JSON.stringify(old));
            save(files, '1800000000000.json', '{"sessionId":');
            save(files, '1800000000001.json', '{"conversationHistory":5}');
            save(files, 'notes.txt', 'not a session');

            const history = yield* History.History;
            assert.deepStrictEqual(
                (yield* history.list).map(({ id }) => id),
                ['1700000000000', '1600000000000']
            );
            assert.deepStrictEqual(yield* history.get('1700000000000'), record('1700000000000'));
            assert.deepStrictEqual(yield* history.get('1600000000000'), {
                ...{ ...old, profile: null, customPrompt: null, screenAnalysisHistory: [] },
            });
            assert.deepStrictEqual(readdirSync(files), ['1800000000000.json.broken', '1800000000001.json', 'notes.txt']);

            // A deleted one does not come back.
            yield* history.delete('1700000000000');
            const next = yield* Effect.provide(
                Effect.flatMap(History.History, history => history.list),
                historyLayer(folder)
            );
            assert.deepStrictEqual(
                next.map(({ id }) => id),
                ['1600000000000']
            );
        })
    )
);

it.effect('an old file that is in use holds up nothing, and is tried again', () => {
    let isLocked = true;
    const change = <A>(path: string, name: string, real: (files: FileSystem.FileSystem) => Effect.Effect<A, PlatformError.PlatformError>) =>
        isLocked && path.endsWith(name) ? failure : Effect.flatMap(FileSystem.FileSystem, real).pipe(Effect.provide(NodeFileSystem.layer));
    const changes = {
        remove: (path: string, options?: Parameters<FileSystem.FileSystem['remove']>[1]) =>
            change(path, '1.json', files => files.remove(path, options)),
        readFileString: (path: string) => change(path, '2.json', files => files.readFileString(path)),
    };
    return withHistory(
        folder =>
            Effect.gen(function* () {
                const files = join(folder, 'history');
                for (const id of ['1', '2', '3']) save(files, `${id}.json`, JSON.stringify(record(id)));
                const history = yield* History.History;
                const ids = Effect.map(history.list, list => list.map(({ id }) => id));
                assert.deepStrictEqual(yield* ids, ['3', '1']);
                assert.deepStrictEqual(readdirSync(files), ['1.json', '2.json']);
                // Otherwise it would come back with its file.
                assert.include((yield* Effect.flip(history.delete('1'))).message, 'Could not delete');
                assert.deepStrictEqual(yield* ids, ['3', '1']);
                isLocked = false;
                assert.deepStrictEqual(yield* ids, ['3', '2', '1']);
                assert.deepStrictEqual(readdirSync(files), []);
                yield* history.delete('1');
                assert.deepStrictEqual(yield* ids, ['3', '2']);
            }),
        changes
    )();
});

it.effect(
    'says when another program keeps the text of a deleted session in the files, and can delete it later',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            yield* history.save(record('1'));
            const other = new DatabaseSync(join(folder, 'sessions.sqlite'));
            other.exec('BEGIN; SELECT * FROM answers');
            assert.include((yield* Effect.flip(history.delete('1'))).message, 'Could not delete');
            other.exec('COMMIT');
            other.close();
            yield* history.delete('1');
            assert.notInclude(contents(folder), 'A running program');
        })
    )
);

it.effect(
    'nothing of a deleted session stays in the files',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            // Longer than a page of the database.
            const long = 'A running program. '.repeat(1000);
            const conversationHistory = [{ timestamp: 1, transcription: 'What is a process?', ai_response: long }];
            yield* history.save({ ...record('1'), customPrompt: 'I am a nurse.', conversationHistory });
            yield* history.save({ ...record('2'), conversationHistory: [], screenAnalysisHistory: [] });
            yield* history.saveSummary('1', '- They want desks.');
            for (const text of ['running program', 'a process', 'a nurse', 'Solve this', 'want desks']) assert.include(contents(folder), text);
            yield* history.delete('1');
            assert.deepStrictEqual(savedSessions(folder), ['2']);
            assert.deepStrictEqual(savedAnswers(folder), []);
            assert.notMatch(contents(folder), /running program|a process|a nurse|Solve this|want desks/);
        })
    )
);

it.effect(
    'deletes all sessions, with what is left of old files, and saves new ones afterwards',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            for (const id of ['1', '2']) yield* history.save(record(id));
            save(join(folder, 'history'), '4.json.broken', 'What is a pro');
            yield* history.deleteAll;
            assert.deepStrictEqual(readdirSync(folder), ['config.json', 'history']);
            assert.deepStrictEqual(readdirSync(join(folder, 'history')), []);
            assert.deepStrictEqual(yield* history.list, []);
            yield* history.save(record('3'));
            assert.deepStrictEqual(savedSessions(folder), ['3']);
        })
    )
);

it.effect(
    'says when the database is damaged, and begins a new one after all sessions are deleted',
    withHistory(folder =>
        Effect.gen(function* () {
            save(folder, 'sessions.sqlite', 'What is a process? '.repeat(100));
            const history = yield* History.History;
            for (const call of [history.list, history.search('process'), history.get('1'), history.delete('1'), history.save(record('1'))]) {
                const { message } = yield* Effect.flip<unknown, AppError, never>(call);
                assert.include(message, 'is damaged. "Delete past calls" in Settings');
                assert.notInclude(message, 'process');
            }
            yield* history.deleteAll;
            yield* history.save(record('1'));
            assert.lengthOf(yield* history.list, 1);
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
            mkdirSync(join(folder, 'sessions.sqlite'), { recursive: true });
            const error = yield* Effect.flip((yield* History.History).save(record('1700000000000')));
            assert.strictEqual(error._tag, 'AppError');
            assert.include(error.message, 'Could not open');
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
                    const error = yield* Effect.flip(erase.pipe(Effect.provide(historyLayer(configDir, { remove }))));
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
        Effect.flatMap(History.History, history => history.eraseAll).pipe(Effect.provide(historyLayer(configDir, fake(configDir))));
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

it.effect(
    'finds the first place in each session, but not in the prompt of a screenshot',
    withHistory(folder =>
        Effect.gen(function* () {
            const history = yield* History.History;
            assert.deepStrictEqual(yield* history.search('process'), []);
            assert.isFalse(existsSync(folder));

            const first = record('1');
            yield* history.save({
                ...first,
                conversationHistory: [
                    ...first.conversationHistory,
                    { timestamp: 1, transcription: 'And a thread?', ai_response: 'A program has many.' },
                ],
            });
            yield* history.save({ ...record('2'), conversationHistory: [] });
            assert.deepStrictEqual(yield* history.search('Program  RUNNING'), [
                { id: '1', kind: 'question', position: 0, text: 'A running program.' },
            ]);
            // Both turns have it, and then each has only one of the words.
            assert.deepStrictEqual(yield* history.search('program'), [{ id: '1', kind: 'question', position: 0, text: 'A running program.' }]);
            assert.deepStrictEqual(yield* history.search('running thread'), []);
            assert.deepStrictEqual(yield* history.search('thread'), [{ id: '1', kind: 'question', position: 1, text: 'And a thread?' }]);
            assert.deepStrictEqual(yield* history.search('42'), [
                { id: '1', kind: 'screen', position: 0, text: '42' },
                { id: '2', kind: 'screen', position: 0, text: '42' },
            ]);
            assert.deepStrictEqual(yield* history.search('solve'), []);
            assert.deepStrictEqual(yield* history.search('   '), []);
        })
    )
);

it.effect('checks config.json once across repeated saves, and writes everything again after delete, deleteAll or eraseAll', () => {
    let configReads = 0;
    const readFileString: FileSystem.FileSystem['readFileString'] = (path, encoding) => {
        if (path.endsWith('config.json')) configReads++;
        return Effect.flatMap(FileSystem.FileSystem, real => real.readFileString(path, encoding)).pipe(Effect.provide(NodeFileSystem.layer));
    };
    return withHistory(
        folder =>
            Effect.gen(function* () {
                const history = yield* History.History;
                const line = { timestamp: 1700000000500, isOwn: false, text: 'Hello?' };
                const full: SessionRecord = { ...record('1700000000000'), fullText: [line] };
                yield* history.save(full);
                yield* history.save({
                    ...full,
                    lastUpdated: full.lastUpdated + 1000,
                    fullText: [line, { timestamp: 1700000001500, isOwn: true, text: 'Hi!' }],
                });
                yield* history.save({
                    ...full,
                    lastUpdated: full.lastUpdated + 2000,
                    conversationHistory: [...full.conversationHistory, { timestamp: 1700000002500, transcription: 'Next?', ai_response: 'Yes.' }],
                    fullText: [line, { timestamp: 1700000001500, isOwn: true, text: 'Hi!' }],
                });
                assert.strictEqual(configReads, 1);

                yield* history.delete(full.sessionId);
                yield* history.save(full);
                assert.deepStrictEqual(yield* history.get(full.sessionId), full);

                yield* history.deleteAll;
                yield* history.save(full);
                assert.deepStrictEqual(yield* history.get(full.sessionId), full);

                yield* history.eraseAll;
                yield* history.save(full);
                assert.deepStrictEqual(yield* history.get(full.sessionId), full);
                assert.strictEqual(configReads, 2);
                assert.strictEqual(readFileSync(join(folder, 'config.json'), 'utf8'), '{\n  "configVersion": 1\n}');
            }),
        { readFileString }
    )();
});
