import { homedir } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { vi } from 'vitest';
import * as ServerConfig from './config.ts';

const load = (env: Record<string, string>) =>
    Effect.provide(ServerConfig.ServerConfig, ServerConfig.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))));

it.effect('uses a free port and the usual config folder by default', () =>
    Effect.gen(function* () {
        const config = yield* load({ TOKEN: 'a'.repeat(32) });
        assert.strictEqual(config.port, 0);
        assert.strictEqual(config.configDir, join(homedir(), '.config', 'earshot'));
    })
);

it.effect('takes a port from 0 to 65535 from the environment', () =>
    Effect.gen(function* () {
        const TOKEN = 'a'.repeat(32);
        assert.strictEqual((yield* load({ TOKEN, PORT: '0' })).port, 0);
        assert.strictEqual((yield* load({ TOKEN, PORT: '65535' })).port, 65535);
        for (const PORT of ['-1', '65536', 'x']) yield* Effect.flip(load({ TOKEN, PORT }));
    })
);

it.effect('takes the token out of the environment, which every child process could read', () =>
    Effect.gen(function* () {
        vi.stubEnv('TOKEN', 'b'.repeat(32));
        const config = yield* Effect.provide(ServerConfig.ServerConfig, ServerConfig.layer);
        assert.strictEqual(Redacted.value(config.token), 'b'.repeat(32));
        assert.isUndefined(process.env.TOKEN);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
);

it.effect('refuses a missing or short token without repeating it', () =>
    Effect.gen(function* () {
        yield* Effect.flip(load({}));
        const error = yield* Effect.flip(load({ TOKEN: 'short-secret' }));
        assert.include(String(error), 'at least 32 characters');
        assert.notInclude(String(error) + JSON.stringify(error), 'short-secret');
    })
);
