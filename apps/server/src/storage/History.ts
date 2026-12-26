import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AppError, HeardLine, type SearchHit, SessionRecord, SessionSummary } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import type * as SqlClient from 'effect/sql/SqlClient';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { ServerConfig } from '../config.ts';
import { deleteFolder } from '../process/deleteFolder.ts';
import { deleteWindowsSandbox, PRIVATE_FOLDERS } from '../process/windowsSandbox.ts';
import * as Database from './Database.ts';
import { findWords, toLower } from './findWords.ts';
import { isMissing, JsonFiles, StorageError, toAppError } from './jsonFile.ts';

export class History extends Context.Service<
    History,
    {
        /** Newest first. */
        readonly list: Effect.Effect<ReadonlyArray<SessionSummary>, AppError>;
        /** The first place in each session that has all words: in a question and its answer, or else in its full text. */
        readonly search: (query: string) => Effect.Effect<ReadonlyArray<SearchHit>, AppError>;
        readonly get: (id: string) => Effect.Effect<SessionRecord, AppError>;
        readonly delete: (id: string) => Effect.Effect<void, AppError>;
        readonly deleteAll: Effect.Effect<void, AppError>;
        readonly save: (record: SessionRecord) => Effect.Effect<void, AppError>;
        /** In place of the one before. Does nothing when the session was deleted in the meantime. */
        readonly saveSummary: (id: string, summary: string) => Effect.Effect<void, AppError>;
        /** Deletes everything in the config folder: history, settings, keys and provider state. */
        readonly eraseAll: Effect.Effect<void, AppError>;
    }
>()('earshot/storage/History') {}

const decodeRecord = Schema.decodeUnknownOption(SessionRecord);

const SessionRow = Schema.Struct({
    createdAt: Schema.Finite,
    lastUpdated: Schema.Finite,
    profile: Schema.NullOr(Schema.String),
    customPrompt: Schema.NullOr(Schema.String),
    provider: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    fallbackProvider: Schema.NullOr(Schema.String),
    fallbackModel: Schema.NullOr(Schema.String),
    summary: Schema.NullOr(Schema.String),
});
const AnswerRow = Schema.Struct({
    kind: Schema.Literals(['question', 'screen']),
    timestamp: Schema.Finite,
    question: Schema.String,
    answer: Schema.String,
    model: Schema.NullOr(Schema.String),
});
const HeardRow = Schema.Struct({ ...HeardLine.fields, isOwn: Schema.BooleanFromBit });
const SummaryRow = Schema.Struct({ ...SessionSummary.fields, hasFullText: Schema.BooleanFromBit });

const SearchRow = Schema.Struct({
    id: Schema.String,
    kind: AnswerRow.fields.kind,
    position: Schema.Finite,
    question: Schema.String,
    answer: Schema.String,
});
const SearchTextRow = Schema.Struct({ id: Schema.String, text: Schema.String });
/** Between two sentences. No text has it. */
const SEPARATOR = '\x1f';

const make = Effect.gen(function* () {
    const { configDir } = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const database = yield* Database.Database;
    const { readJson, keepConfigVersion, exclusive, refusal } = yield* JsonFiles;
    /** Versions up to 0.0.5 kept each session in a file of its own here. */
    const folder = join(configDir, 'history');

    const checkId = (id: string) => (/^\d+$/.test(id) ? Effect.void : Effect.fail(new AppError({ message: 'This is not a valid session.' })));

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

    const failedTo = (operation: StorageError['operation']) => Effect.mapError(Database.toStorageError(operation, database.path));

    /** How many answers and heard lines are already in the database for each session. */
    const savedCounts = new Map<string, { readonly questions: number; readonly screens: number; readonly heard: number }>();

    /** A record only grows, so the answers and sentences that are there already stay as they are. */
    const write = (sql: SqlClient.SqlClient, record: SessionRecord) => {
        const { sessionId, createdAt, lastUpdated, profile, customPrompt, provider = null, model = null, fallback, fullText = [] } = record;
        const loadCounts = Effect.suspend(() => {
            const known = savedCounts.get(sessionId);
            if (known) return Effect.succeed(known);
            return sql<{ readonly questions: number; readonly screens: number; readonly heard: number }>`
                SELECT
                    (SELECT COUNT(*) FROM answers WHERE session_id = ${sessionId} AND kind = 'question') AS "questions",
                    (SELECT COUNT(*) FROM answers WHERE session_id = ${sessionId} AND kind = 'screen') AS "screens",
                    (SELECT COUNT(*) FROM heard WHERE session_id = ${sessionId}) AS "heard"
            `.pipe(Effect.map(([row]) => row!));
        });
        return loadCounts.pipe(
            Effect.flatMap(saved => {
                const questions = record.conversationHistory.slice(saved.questions).map(({ timestamp, transcription, ai_response }, index) => ({
                    kind: 'question',
                    position: saved.questions + index,
                    timestamp,
                    question: transcription,
                    answer: ai_response,
                    model: null,
                }));
                const screens = record.screenAnalysisHistory.slice(saved.screens).map(({ timestamp, prompt, response, model }, index) => ({
                    kind: 'screen',
                    position: saved.screens + index,
                    timestamp,
                    question: prompt,
                    answer: response,
                    model,
                }));
                const heard = fullText.slice(saved.heard);
                return sql`
                    INSERT INTO sessions (
                        session_id, created_at, last_updated, profile, custom_prompt, provider, model, fallback_provider, fallback_model
                    )
                    VALUES (
                        ${sessionId}, ${createdAt}, ${lastUpdated}, ${profile}, ${customPrompt}, ${provider}, ${model},
                        ${fallback?.provider ?? null}, ${fallback?.model ?? null}
                    )
                    ON CONFLICT (session_id) DO UPDATE SET
                        last_updated = excluded.last_updated,
                        fallback_provider = excluded.fallback_provider,
                        fallback_model = excluded.fallback_model
                `.pipe(
                    Effect.andThen(
                        Effect.forEach(
                            [...questions, ...screens],
                            ({ kind, position, timestamp, question, answer, model }) => sql`
                                INSERT INTO answers (session_id, kind, position, timestamp, question, answer, model)
                                VALUES (${sessionId}, ${kind}, ${position}, ${timestamp}, ${question}, ${answer}, ${model})
                                ON CONFLICT DO NOTHING
                            `,
                            { discard: true }
                        )
                    ),
                    Effect.andThen(
                        Effect.forEach(
                            heard,
                            ({ timestamp, isOwn, text }, index) => sql`
                                INSERT INTO heard (session_id, position, timestamp, is_own, text)
                                VALUES (${sessionId}, ${saved.heard + index}, ${timestamp}, ${isOwn ? 1 : 0}, ${text})
                                ON CONFLICT DO NOTHING
                            `,
                            { discard: true }
                        )
                    ),
                    sql.withTransaction,
                    Effect.tap(() =>
                        Effect.sync(() =>
                            savedCounts.set(sessionId, {
                                questions: Math.max(saved.questions, record.conversationHistory.length),
                                screens: Math.max(saved.screens, record.screenAnalysisHistory.length),
                                heard: Math.max(saved.heard, fullText.length),
                            })
                        )
                    )
                );
            })
        );
    };

    /** Writes everything into the database file itself, and empties the one beside it. SQLite only reports when it could not. */
    const settle = Effect.fn('History.settle')(function* (sql: SqlClient.SqlClient) {
        const [result] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        if (result?.busy !== 0) return yield* Effect.fail('Another program uses the database.');
    });

    const oldPath = (id: string) => join(folder, `${id}.json`);
    let hasOldFiles = true;
    const oldIds = Effect.suspend(() =>
        hasOldFiles
            ? Effect.map(namesIn(folder), names => names.flatMap(name => /^(\d+)\.json$/.exec(name)?.[1] ?? []))
            : Effect.succeed<string[]>([])
    );
    /** What cannot be read or deleted now is tried again the next time. */
    const takeOldFiles = Effect.fn('History.takeOldFiles')(function* (sql: SqlClient.SqlClient, ids: ReadonlyArray<string>) {
        const [files, unread] = yield* Effect.partition(ids, id => Effect.map(readJson(oldPath(id)), file => ({ id, file })));
        // One that is broken stays where it is. The first versions saved no profile, context or screen answers.
        const records = files.flatMap(({ id, file }) =>
            Option.toArray(decodeRecord({ profile: null, customPrompt: null, screenAnalysisHistory: [], ...file, sessionId: id }))
        );
        for (const record of records) yield* failedTo('write')(write(sql, record));
        // The files go only after this.
        yield* failedTo('write')(settle(sql));
        const [, left] = yield* Effect.partition(records, ({ sessionId }) => fileSystem.remove(oldPath(sessionId), { force: true }));
        hasOldFiles = unread.length + left.length > 0;
    });

    let hasConfigVersion = false;
    const open = Effect.gen(function* () {
        const refused = refusal();
        if (refused) return yield* refused;
        if (!hasConfigVersion) {
            yield* keepConfigVersion;
            hasConfigVersion = true;
        }
        const ids = yield* oldIds;
        const sql = yield* database.open;
        if (ids.length > 0) yield* takeOldFiles(sql, ids);
        else hasOldFiles = false;
        return sql;
    });
    /** Null when nothing was ever saved: to look must not make a file, above all not after an erase. */
    const openExisting = Effect.gen(function* () {
        return existsSync(database.path) || (yield* oldIds).length > 0 ? yield* open : null;
    });

    const list = Effect.gen(function* () {
        const sql = yield* openExisting;
        if (!sql) return [];
        const find = SqlSchema.findAll({
            Request: Schema.Void,
            Result: SummaryRow,
            execute: () => sql`
                SELECT
                    session_id AS "id",
                    created_at AS "createdAt",
                    last_updated AS "lastUpdated",
                    (SELECT COUNT(*) FROM answers WHERE answers.session_id = sessions.session_id AND kind = 'question') AS "messageCount",
                    (SELECT COUNT(*) FROM answers WHERE answers.session_id = sessions.session_id AND kind = 'screen') AS "screenCount",
                    EXISTS (SELECT 1 FROM heard WHERE heard.session_id = sessions.session_id) AS "hasFullText",
                    profile
                FROM sessions
                ORDER BY created_at DESC
            `,
        });
        return yield* failedTo('read')(find(undefined));
    });

    // Not in SQL: there only the letters of English have an upper and a lower case.
    // shortcut: reads all answers and full texts each time, use an index (FTS5) when that gets slow, which "Delete everything" then has to empty as well
    const search = Effect.fn('History.search')(
        function* (query: string) {
            const words = toLower(query).split(/\s+/).filter(Boolean);
            const sql = words.length > 0 ? yield* openExisting : null;
            if (!sql) return [];
            const find = SqlSchema.findAll({
                Request: Schema.Void,
                Result: SearchRow,
                // The question of a screenshot is the app's own long prompt.
                execute: () => sql`
                    SELECT session_id AS "id", kind, position, CASE kind WHEN 'question' THEN question ELSE '' END AS "question", answer
                    FROM answers
                    ORDER BY session_id, kind, position
                `,
            });
            const hits = new Map<string, SearchHit>();
            for (const { id, kind, position, question, answer } of yield* failedTo('read')(find(undefined))) {
                const text = hits.has(id) ? null : findWords(words, question, answer);
                if (text !== null) hits.set(id, { id, kind, position, text });
            }
            const findHeard = SqlSchema.findAll({
                Request: Schema.Void,
                Result: SearchTextRow,
                // One row for each call: a row for each sentence would take many times as long.
                execute: () => sql`
                    SELECT session_id AS "id", group_concat(text, ${SEPARATOR} ORDER BY timestamp, position) AS "text"
                    FROM heard
                    GROUP BY session_id
                `,
            });
            for (const { id, text: all } of yield* failedTo('read')(findHeard(undefined))) {
                const lower = hits.has(id) ? '' : toLower(all);
                if (!words.every(word => lower.includes(word))) continue;
                // A pause ends a sentence, so the words can be in several. This is the first one with most of them.
                const sentences = all.split(SEPARATOR);
                const found = lower.split(SEPARATOR).map(sentence => words.filter(word => sentence.includes(word)));
                const most = found.reduce((most, { length }) => Math.max(most, length), 0);
                const position = found.findIndex(({ length }) => length === most);
                hits.set(id, { id, kind: 'heard', position, text: findWords(found[position]!, sentences[position]!, '') ?? '' });
            }
            return [...hits.values()];
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const read = Effect.fn('History.read')(function* (sql: SqlClient.SqlClient, id: string) {
        const findSession = SqlSchema.findOneOption({
            Request: Schema.String,
            Result: SessionRow,
            execute: id => sql`
                SELECT
                    created_at AS "createdAt",
                    last_updated AS "lastUpdated",
                    profile,
                    custom_prompt AS "customPrompt",
                    provider,
                    model,
                    fallback_provider AS "fallbackProvider",
                    fallback_model AS "fallbackModel",
                    summary
                FROM sessions
                WHERE session_id = ${id}
            `,
        });
        const findAnswers = SqlSchema.findAll({
            Request: Schema.String,
            Result: AnswerRow,
            execute: id => sql`SELECT kind, timestamp, question, answer, model FROM answers WHERE session_id = ${id} ORDER BY kind, position`,
        });
        const findHeard = SqlSchema.findAll({
            Request: Schema.String,
            Result: HeardRow,
            // A long sentence takes longer to turn into text, so it can be saved after a short one that follows it.
            execute: id => sql`SELECT timestamp, is_own AS "isOwn", text FROM heard WHERE session_id = ${id} ORDER BY timestamp, position`,
        });
        const session = yield* findSession(id);
        if (Option.isNone(session)) return null;
        const { provider, model, fallbackProvider, fallbackModel, summary, ...rest } = session.value;
        const answers = yield* findAnswers(id);
        const fullText = yield* findHeard(id);
        const record: SessionRecord = {
            sessionId: id,
            ...rest,
            ...(provider !== null && { provider }),
            ...(model !== null && { model }),
            ...(fallbackProvider !== null && fallbackModel !== null && { fallback: { provider: fallbackProvider, model: fallbackModel } }),
            ...(fullText.length > 0 && { fullText }),
            ...(summary !== null && { summary }),
            conversationHistory: answers.flatMap(({ kind, timestamp, question, answer }) =>
                kind === 'question' ? [{ timestamp, transcription: question, ai_response: answer }] : []
            ),
            screenAnalysisHistory: answers.flatMap(({ kind, timestamp, question, answer, model }) =>
                kind === 'screen' ? [{ timestamp, prompt: question, response: answer, model: model ?? '' }] : []
            ),
        };
        return record;
    });

    const get = Effect.fn('History.get')(
        function* (id: string) {
            yield* checkId(id);
            const sql = yield* openExisting;
            const record = sql && (yield* failedTo('read')(read(sql, id)));
            return record ?? (yield* new AppError({ message: 'This session could not be found.' }));
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const remove = Effect.fn('History.delete')(
        function* (id: string) {
            yield* checkId(id);
            const sql = yield* openExisting;
            if (!sql) return;
            // One that is still there would bring the session back.
            yield* failedTo('delete')(fileSystem.remove(oldPath(id), { force: true }));
            savedCounts.delete(id);
            yield* failedTo('delete')(Effect.andThen(sql`DELETE FROM sessions WHERE session_id = ${id}`, settle(sql)));
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const save = Effect.fn('History.save')(
        function* (record: SessionRecord) {
            yield* checkId(record.sessionId);
            yield* failedTo('write')(write(yield* open, record));
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const saveSummary = Effect.fn('History.saveSummary')(
        function* (id: string, summary: string) {
            yield* checkId(id);
            const sql = yield* openExisting;
            if (sql) yield* failedTo('write')(sql`UPDATE sessions SET summary = ${summary} WHERE session_id = ${id}`);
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
        yield* database.close;
        hasConfigVersion = false;
        savedCounts.clear();
        // Both, also when one of them fails.
        const emptied = yield* Effect.exit(empty(target));
        yield* deleteSandboxes;
        yield* emptied;
    });

    return History.of({
        list: list.pipe(exclusive, Effect.mapError(toAppError)),
        search,
        get,
        delete: remove,
        deleteAll: Effect.sync(() => savedCounts.clear()).pipe(
            Effect.andThen(database.delete),
            Effect.andThen(empty(folder)),
            exclusive,
            Effect.mapError(toAppError)
        ),
        save,
        saveSummary,
        eraseAll: eraseAll.pipe(exclusive, Effect.mapError(toAppError)),
    });
});

export const layer = Layer.effect(History, make).pipe(Layer.provide(Database.layer));
