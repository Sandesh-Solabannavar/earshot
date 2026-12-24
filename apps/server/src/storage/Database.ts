import { dirname, join } from 'node:path';
import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Predicate from 'effect/Predicate';
import * as Scope from 'effect/Scope';
import * as Migrator from 'effect/sql/Migrator';
import * as SqlClient from 'effect/sql/SqlClient';
import { AppError } from '@earshot/contracts';
import { ServerConfig } from '../config.ts';
import { StorageError } from './jsonFile.ts';

/** Never change one that was released. Add another one, with the next number. */
const migrations = Migrator.fromRecord({
    '1_Sessions': Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
            CREATE TABLE sessions (
                session_id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                last_updated INTEGER NOT NULL,
                profile TEXT,
                custom_prompt TEXT,
                provider TEXT,
                model TEXT
            )
        `;
        yield* sql`
            CREATE TABLE answers (
                session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK (kind IN ('question', 'screen')),
                position INTEGER NOT NULL,
                timestamp INTEGER NOT NULL,
                question TEXT NOT NULL,
                answer TEXT NOT NULL,
                model TEXT,
                PRIMARY KEY (session_id, kind, position)
            ) WITHOUT ROWID
        `;
    }),
    '2_Fallback': Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE sessions ADD COLUMN fallback_provider TEXT`;
        yield* sql`ALTER TABLE sessions ADD COLUMN fallback_model TEXT`;
    }),
    '3_Summary': Effect.flatMap(SqlClient.SqlClient, sql => sql`ALTER TABLE sessions ADD COLUMN summary TEXT`),
    '4_Heard': Effect.flatMap(
        SqlClient.SqlClient,
        sql => sql`
            CREATE TABLE heard (
                session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                timestamp INTEGER NOT NULL,
                is_own INTEGER NOT NULL CHECK (is_own IN (0, 1)),
                text TEXT NOT NULL,
                PRIMARY KEY (session_id, position)
            ) WITHOUT ROWID
        `
    ),
});

/** Whether SQLite says that the file is broken, or no database at all (`SQLITE_CORRUPT` and `SQLITE_NOTADB`). */
const isDamaged = (error: unknown): boolean =>
    Predicate.isObject(error) &&
    (('errcode' in error && typeof error.errcode === 'number' && [11, 26].includes(error.errcode & 0xff)) ||
        ('reason' in error && isDamaged(error.reason)) ||
        ('cause' in error && isDamaged(error.cause)));

export const toStorageError = (operation: StorageError['operation'], path: string) => (cause: unknown) =>
    isDamaged(cause)
        ? new AppError({ message: `Your past calls cannot be read, because ${path} is damaged. "Delete past calls" in Settings begins a new one.` })
        : new StorageError({ operation, path, cause });

/** The one SQLite file with the sessions. Its users take turns with `exclusive` of `JsonFiles`. */
export class Database extends Context.Service<
    Database,
    {
        readonly path: string;
        /** Opens it, and makes it when it is missing. It stays open until `close`. */
        readonly open: Effect.Effect<SqlClient.SqlClient, StorageError | AppError>;
        /** Windows deletes no file that is open. */
        readonly close: Effect.Effect<void>;
        /** Works for a damaged one too. */
        readonly delete: Effect.Effect<void, StorageError>;
    }
>()('earshot/storage/Database') {}

const make = Effect.gen(function* () {
    const { configDir } = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = join(configDir, 'sessions.sqlite');
    let opened: { readonly sql: SqlClient.SqlClient; readonly scope: Scope.Closeable } | undefined;

    const connect = Effect.fn('Database.connect')(
        function* (scope: Scope.Scope) {
            yield* fileSystem.makeDirectory(dirname(path), { recursive: true, mode: 0o700 });
            // Only the owner of the account can read it. SQLite gives the files beside it the same mode.
            yield* fileSystem.writeFileString(path, '', { flag: 'a', mode: 0o600 });
            // Only another copy of the app can keep it busy. Waiting for that stops the whole server, also the sound.
            const context = yield* Layer.buildWithScope(SqliteClient.layer({ filename: path, busyTimeout: '1 second' }), scope);
            const sql = Context.get(context, SqlClient.SqlClient);
            yield* sql`PRAGMA foreign_keys = ON`;
            // Like a plain file: a crash of the app loses nothing, a power cut can lose the last answers.
            yield* sql`PRAGMA synchronous = NORMAL`;
            // Otherwise the text of a deleted session stays in the file until something else needs its place.
            yield* sql`PRAGMA secure_delete = ON`;
            yield* Migrator.make({})({ loader: migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            return sql;
        },
        Effect.mapError(toStorageError('open', path))
    );

    const close = Effect.suspend(() => {
        const scope = opened?.scope;
        opened = undefined;
        return scope ? Scope.close(scope, Exit.void) : Effect.void;
    });
    yield* Effect.addFinalizer(() => close);

    return Database.of({
        path,
        open: Effect.gen(function* () {
            if (opened) return opened.sql;
            const scope = yield* Scope.make();
            const sql = yield* Effect.onError(connect(scope), () => Scope.close(scope, Exit.void));
            opened = { sql, scope };
            return sql;
        }),
        close,
        delete: Effect.andThen(
            close,
            // The database last: what is left of the others would be taken for a part of the next one.
            Effect.forEach(['-wal', '-shm', ''], end => fileSystem.remove(path + end, { force: true }), { discard: true }).pipe(
                Effect.mapError(cause => new StorageError({ operation: 'delete', path, cause }))
            )
        ),
    });
});

export const layer = Layer.effect(Database, make);
