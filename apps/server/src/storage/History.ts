import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AppError, SessionRecord, type SessionSummary } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { ServerConfig } from '../config.ts';
import { deleteFolder } from '../process/deleteFolder.ts';
import { deleteWindowsSandbox, PRIVATE_FOLDERS } from '../process/windowsSandbox.ts';
import { isMissing, JsonFiles, StorageError, toAppError } from './jsonFile.ts';

export class History extends Context.Service<
    History,
    {
        /** Newest first. */
        readonly list: Effect.Effect<ReadonlyArray<SessionSummary>, AppError>;
        readonly get: (id: string) => Effect.Effect<SessionRecord, AppError>;
        readonly delete: (id: string) => Effect.Effect<void, AppError>;
        readonly deleteAll: Effect.Effect<void, AppError>;
        readonly save: (record: SessionRecord) => Effect.Effect<void, AppError>;
        /** Deletes everything in the config folder: history, settings, keys and provider state. */
        readonly eraseAll: Effect.Effect<void, AppError>;
    }
>()('earshot/storage/History') {}

const decodeRecord = Schema.decodeUnknownOption(SessionRecord);

const make = Effect.gen(function* () {
    const { configDir } = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const { readJson, writeJson, keepConfigVersion, exclusive } = yield* JsonFiles;
    const folder = join(configDir, 'history');

    const pathOf = (id: string) =>
        /^\d+$/.test(id) ? Effect.succeed(join(folder, `${id}.json`)) : Effect.fail(new AppError({ message: 'This is not a valid session.' }));

    const read = Effect.fn('History.read')(function* (id: string) {
        const file = yield* readJson(yield* pathOf(id));
        // The first versions saved no profile, context or screen answers.
        return decodeRecord(file && { profile: null, customPrompt: null, screenAnalysisHistory: [], ...file, sessionId: id });
    });

    const namesIn = (path: string) =>
        fileSystem.readDirectory(path).pipe(
            Effect.catchIf(isMissing, () => Effect.succeed([])),
            Effect.mapError(cause => new StorageError({ operation: 'read', path, cause }))
        );

    /** Goes on after a failure, so that as little as possible is left. A link is deleted, not what it points to. */
    const empty = Effect.fn('History.empty')(function* (path: string) {
        const [, failures] = yield* Effect.partition(yield* namesIn(path), name => {
            const entry = join(path, name);
            return fileSystem.remove(entry, { recursive: true, force: true }).pipe(
                // A program in the sandbox can take the permissions of its folders away.
                Effect.catch((cause): Effect.Effect<void, unknown> =>
                    lstatSync(entry, { throwIfNoEntry: false })?.isDirectory() ? deleteFolder(entry) : Effect.fail(cause)
                )
            );
        });
        if (failures.length > 0) return yield* new StorageError({ operation: 'delete', path, cause: failures[0] });
    });

    const list = Effect.gen(function* () {
        const ids = (yield* namesIn(folder)).filter(name => /^\d+\.json$/.test(name)).map(name => name.slice(0, -'.json'.length));
        const records = yield* Effect.forEach(
            ids.sort((a, b) => Number(b) - Number(a)),
            id => Effect.orElseSucceed(read(id), () => Option.none())
        );
        return records.filter(Option.isSome).map(({ value }) => ({
            id: value.sessionId,
            createdAt: value.createdAt,
            lastUpdated: value.lastUpdated,
            messageCount: value.conversationHistory.length,
            screenCount: value.screenAnalysisHistory.length,
            profile: value.profile,
        }));
    });

    const get = Effect.fn('History.get')(
        function* (id: string) {
            const record = yield* read(id);
            if (Option.isNone(record)) return yield* new AppError({ message: 'This session could not be found or read.' });
            return record.value;
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const remove = Effect.fn('History.delete')(
        function* (id: string) {
            const path = yield* pathOf(id);
            yield* fileSystem.remove(path, { force: true }).pipe(Effect.mapError(cause => new StorageError({ operation: 'delete', path, cause })));
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const save = Effect.fn('History.save')(
        function* (record: SessionRecord) {
            const path = yield* pathOf(record.sessionId);
            yield* keepConfigVersion;
            yield* writeJson(path, record);
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const eraseAll = Effect.gen(function* () {
        const real = (path: string) => fileSystem.realPath(path).pipe(Effect.mapError(cause => new StorageError({ operation: 'read', path, cause })));
        // Windows keeps something for each sandbox outside of the config folder.
        const deleteSandboxes = Effect.gen(function* () {
            if (process.platform !== 'win32') return;
            const [, failures] = yield* Effect.partition(PRIVATE_FOLDERS, path => deleteWindowsSandbox(resolve(configDir, path)), { concurrency: 2 });
            if (failures[0]) return yield* new AppError({ message: failures[0].message });
        });
        if ((yield* namesIn(configDir)).length === 0) return yield* deleteSandboxes;
        const target = yield* real(configDir);
        // EARSHOT_CONFIG_DIR can name any folder. Without '..' in front, the home folder is the target or inside it. On another drive
        // of Windows there is no way to it, and the path is absolute.
        const wayHome = relative(target, yield* real(homedir()));
        const isDrive = dirname(target) === target;
        if (isDrive || (!isAbsolute(wayHome) && wayHome.split(sep)[0] !== '..')) {
            return yield* new AppError({
                message: `${configDir} ${isDrive ? 'is a whole drive' : 'contains your home folder'}, so nothing was deleted. Set EARSHOT_CONFIG_DIR to a folder of its own.`,
            });
        }
        // Both, also when one of them fails.
        const emptied = yield* Effect.exit(empty(target));
        yield* deleteSandboxes;
        yield* emptied;
    });

    return History.of({
        list: list.pipe(exclusive, Effect.mapError(toAppError)),
        get,
        delete: remove,
        deleteAll: empty(folder).pipe(exclusive, Effect.mapError(toAppError)),
        save,
        eraseAll: eraseAll.pipe(exclusive, Effect.mapError(toAppError)),
    });
});

export const layer = Layer.effect(History, make);
