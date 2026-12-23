import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { AppError } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import type { PlatformError } from 'effect/PlatformError';
import * as Predicate from 'effect/Predicate';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { ServerConfig } from '../config.ts';

export class StorageError extends Schema.TaggedError<StorageError>()('StorageError', {
    operation: Schema.Literals(['open', 'read', 'write', 'delete']),
    path: Schema.String,
    cause: Schema.Defect(),
}) {
    override get message(): string {
        const check = this.operation === 'write' ? 'its permissions and the free disk space' : 'its permissions';
        return `Could not ${this.operation} ${this.path}. Check ${check}.`;
    }
}

export const toAppError = ({ message }: StorageError | AppError) => new AppError({ message });

const erasing = new AppError({ message: 'All data is being deleted, so nothing can be saved or started any more.' });

export const isMissing = (error: PlatformError) => error.reason._tag === 'NotFound';

export class JsonFiles extends Context.Service<
    JsonFiles,
    {
        /** Gives null when the file is missing or broken. A broken file is renamed to `*.broken`. */
        readonly readJson: (path: string) => Effect.Effect<Record<string, unknown> | null, StorageError>;
        /** Only the owner of the account can read the file, also when an older one was open to others. */
        readonly writeJson: (path: string, value: unknown) => Effect.Effect<void, StorageError | AppError>;
        /** Versions before 0.0.1 delete the whole folder, keys and history included, if config.json has no version. Call this before any write. */
        readonly keepConfigVersion: Effect.Effect<void, StorageError | AppError>;
        /**
         * Runs one storage operation at a time, and to its end even if the caller goes away. Reading needs it too: it
         * could otherwise rename a file that was repaired in the meantime.
         */
        readonly exclusive: <A, E>(operation: Effect.Effect<A, E>) => Effect.Effect<A, E>;
        /**
         * Runs an erase. From its first step on `writeJson` refuses, and so must everything else that writes in the config folder
         * or starts something that does: see `refusal`. Only an erase that fails ends that, because the app quits after the others.
         */
        readonly erase: <A, E, R>(operation: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
        /** The error to refuse with once an erase has begun. Not an effect, so that nothing can come between the check and the start. */
        readonly refusal: () => AppError | undefined;
    }
>()('earshot/storage/JsonFiles') {}

const make = Effect.gen(function* () {
    const { configDir } = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const semaphore = yield* Semaphore.make(1);
    /** Those that run or have succeeded. */
    let erases = 0;
    const refusal = () => (erases > 0 ? erasing : undefined);

    const readJson = Effect.fn('JsonFiles.readJson')(
        function* (path: string) {
            const text = yield* fileSystem.readFileString(path).pipe(Effect.catchIf(isMissing, () => Effect.succeed(null)));
            if (text === null) return null;
            try {
                const value: unknown = JSON.parse(text);
                return Predicate.isObject(value) ? (value as Record<string, unknown>) : null;
            } catch {
                // The error is dropped on purpose: it quotes the file, which can hold a key.
                yield* fileSystem.rename(path, `${path}.broken`);
                return null;
            }
        },
        (effect, path) => Effect.mapError(effect, cause => new StorageError({ operation: 'read', path, cause }))
    );

    const writeJson = Effect.fn('JsonFiles.writeJson')(
        function* (path: string, value: unknown) {
            const refused = refusal();
            if (refused) return yield* refused;
            const temporary = `${path}.${randomUUID()}.tmp`;
            yield* fileSystem.makeDirectory(dirname(path), { recursive: true, mode: 0o700 });
            yield* fileSystem.writeFileString(temporary, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }).pipe(
                Effect.andThen(fileSystem.rename(temporary, path)),
                Effect.onError(() => Effect.ignore(fileSystem.remove(temporary, { force: true })))
            );
        },
        (effect, path) =>
            Effect.mapError(effect, cause => (cause._tag === 'AppError' ? cause : new StorageError({ operation: 'write', path, cause })))
    );

    const configPath = join(configDir, 'config.json');
    const keepConfigVersion = Effect.flatMap(readJson(configPath), config =>
        config?.configVersion === 1 ? Effect.void : writeJson(configPath, { ...config, configVersion: 1 })
    );

    return JsonFiles.of({
        readJson,
        writeJson,
        keepConfigVersion,
        exclusive: operation => semaphore.withPermit(Effect.uninterruptible(operation)),
        erase: operation =>
            Effect.suspend(() => {
                erases++;
                return Effect.onError(operation, () => Effect.sync(() => void erases--));
            }),
        refusal,
    });
});

export const layer = Layer.effect(JsonFiles, make);
