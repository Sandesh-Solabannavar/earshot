import { homedir } from 'node:os';
import { join } from 'node:path';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';

/** Carries no value on purpose: a schema check would put the token in its message. */
class WeakTokenError extends Schema.TaggedError<WeakTokenError>()('WeakTokenError', {}) {
    override get message(): string {
        return 'TOKEN must have at least 32 characters.';
    }
}

export class ServerConfig extends Context.Service<
    ServerConfig,
    {
        readonly port: number;
        readonly token: Redacted.Redacted;
        /** Folder with the built web app. Without it only the socket is served. */
        readonly webDir: string | undefined;
        readonly allowedOrigin: string | undefined;
        readonly configDir: string;
    }
>()('earshot/config/ServerConfig') {}

const make = Effect.gen(function* () {
    const config = yield* Config.all({
        // Config.Port refuses 0, which means any free port here.
        port: Config.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })), 'PORT').pipe(Config.withDefault(0)),
        token: Config.Redacted('TOKEN'),
        webDir: Config.String('WEB_DIR').pipe(Config.withDefault(undefined)),
        allowedOrigin: Config.String('ALLOWED_ORIGIN').pipe(Config.withDefault(undefined)),
        configDir: Config.String('EARSHOT_CONFIG_DIR').pipe(Config.withDefault(join(homedir(), '.config', 'earshot'))),
    });
    // A child process would get it with the rest of the environment.
    delete process.env.TOKEN;
    if (Redacted.value(config.token).length < 32) return yield* new WeakTokenError();
    return ServerConfig.of(config);
});

export const layer = Layer.effect(ServerConfig, make);
