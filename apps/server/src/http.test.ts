import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api, AppError, SessionRecord } from '@earshot/contracts';
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import * as NodeSocket from '@effect/platform-node/NodeSocket';
import { afterAll, assert, beforeAll, beforeEach, layer } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as HttpServer from 'effect/http/HttpServer';
import * as Rpc from 'effect/rpc/Rpc';
import * as RpcClient from 'effect/rpc/RpcClient';
import * as RpcGroup from 'effect/rpc/RpcGroup';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import * as Socket from 'effect/socket/Socket';
import * as ServerConfig from './config.ts';
import * as Editors from './editors/Editors.ts';
import * as Handlers from './handlers.ts';
import * as Http from './http.ts';
import type { Provider } from './provider/Provider.ts';
import * as Providers from './provider/Providers.ts';
import * as Session from './session/Session.ts';
import * as Summary from './session/Summary.ts';
import * as CallAudio from './speech/CallAudio.ts';
import * as Listener from './speech/Listener.ts';
import * as LocalSpeech from './speech/LocalSpeech.ts';
import * as SoundTest from './speech/SoundTest.ts';
import * as SystemAudio from './speech/SystemAudio.ts';
import * as History from './storage/History.ts';
import * as JsonFile from './storage/jsonFile.ts';
import * as Settings from './storage/Settings.ts';

const TOKEN = 'a'.repeat(64);
const DEV_ORIGIN = 'http://127.0.0.1:5173';
const folder = mkdtempSync(join(tmpdir(), 'earshot-http-'));

const record: SessionRecord = {
    sessionId: '1700000000000',
    createdAt: 1700000000000,
    lastUpdated: 1700000000000,
    profile: null,
    customPrompt: null,
    conversationHistory: [],
    screenAnalysisHistory: [],
};
let receivedAudio: Uint8Array[] = [];
let receivedIds: string[] = [];

const TestHandlers = Layer.mergeAll(
    Handlers.layer,
    Api.toLayerHandler('session.micAudio', ({ pcm }) => Effect.sync(() => void receivedAudio.push(pcm))),
    Api.toLayerHandler('history.get', ({ id }) => Effect.sync(() => (receivedIds.push(id), record)))
);

const provider = (id: Provider['id']): Provider => ({
    id,
    name: id,
    usage: () => Effect.succeed(null),
    signInCommand: 'fake login',
    remembersInterrupted: true,
    check: Effect.never,
    open: () => Effect.die('not opened in this test'),
});

const TestServer = Http.layer(TestHandlers).pipe(
    Layer.provide(Layer.mergeAll(Listener.layer, SoundTest.layer)),
    // Not started in these tests.
    Layer.provide(SystemAudio.layer),
    Layer.provide(Layer.merge(CallAudio.layer, LocalSpeech.layer)),
    Layer.provide(Layer.merge(Session.layer, Summary.layer)),
    Layer.provide(Editors.layer),
    Layer.provide(Layer.effect(Providers.Providers, Providers.make([provider('claude'), provider('codex'), provider('antigravity')]))),
    Layer.provide(Layer.mergeAll(Settings.layer, History.layer)),
    Layer.provide(JsonFile.layer),
    Layer.provideMerge(NodeHttpServer.layer(() => createServer(), { port: 0, host: '127.0.0.1' })),
    Layer.provide(ServerConfig.layer),
    Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ TOKEN, WEB_DIR: folder, ALLOWED_ORIGIN: DEV_ORIGIN, EARSHOT_CONFIG_DIR: folder }))
    )
);

const origin = Effect.map(HttpServer.HttpServer, server => {
    if (!('port' in server.address)) throw new Error('The test server has no port');
    return `http://127.0.0.1:${server.address.port}`;
});

/** Status of a plain GET, for the cases a WebSocket client cannot tell apart. */
const status = (path: string, headers: Record<string, string>) =>
    Effect.flatMap(origin, base => Effect.promise(() => fetch(`${base}${path}`, { headers }).then(response => response.status)));

const connection = (path: string, headers: Record<string, string>) =>
    Layer.unwrap(
        Effect.map(origin, base =>
            Layer.effect(RpcClient.Protocol, RpcClient.makeProtocolSocket({ retryTransientErrors: false })).pipe(
                Layer.provide(Socket.layerWebSocket(`${base.replace('http', 'ws')}${path}`, { headers })),
                Layer.provide(NodeSocket.layerWebSocketConstructor),
                Layer.provide(RpcSerialization.layerSchemaBinary())
            )
        )
    );

const listProviders = (path: string, headers: Record<string, string>) =>
    Effect.flatMap(RpcClient.make(Api), client => client['providers.list']()).pipe(
        Effect.scoped,
        Effect.provide(connection(path, headers)),
        Effect.timeout('3 seconds'),
        Effect.exit
    );

beforeAll(() => writeFileSync(join(folder, 'index.html'), '<!doctype html><title>Test page</title>'));
beforeEach(() => {
    receivedAudio = [];
    receivedIds = [];
});
afterAll(() => rmSync(folder, { recursive: true }));

layer(TestServer, { excludeTestServices: true })('http', it => {
    it.effect('answers a call with the right token', () =>
        Effect.gen(function* () {
            const result = yield* listProviders(`/ws?token=${TOKEN}`, { origin: yield* origin });
            assert.isTrue(Exit.isSuccess(result));
            if (Exit.isSuccess(result)) {
                assert.deepStrictEqual(
                    result.value.map(provider => [provider.id, provider.state]),
                    [
                        ['claude', 'checking'],
                        ['codex', 'checking'],
                        ['antigravity', 'checking'],
                    ]
                );
            }
        })
    );

    it.effect('accepts the extra development origin', () =>
        Effect.gen(function* () {
            assert.isTrue(Exit.isSuccess(yield* listProviders(`/ws?token=${TOKEN}`, { origin: DEV_ORIGIN })));
        })
    );

    it.effect('refuses a missing or wrong token', () =>
        Effect.gen(function* () {
            const headers = { origin: yield* origin };
            for (const path of ['/ws', '/ws?token=x', `/ws?token=${'b'.repeat(64)}`]) {
                assert.strictEqual(yield* status(path, headers), 403);
                assert.isTrue(Exit.isFailure(yield* listProviders(path, headers)));
            }
        })
    );

    it.effect('refuses a malformed socket URL', () =>
        Effect.gen(function* () {
            // The router takes this for /ws, but it is not a valid URL.
            assert.strictEqual(yield* status('//ws;a:b?token=x', { origin: yield* origin }), 403);
        })
    );

    it.effect('refuses another origin even with the right token', () =>
        Effect.gen(function* () {
            const headers = { origin: 'https://evil.example' };
            assert.strictEqual(yield* status(`/ws?token=${TOKEN}`, headers), 403);
            assert.isTrue(Exit.isFailure(yield* listProviders(`/ws?token=${TOKEN}`, headers)));
        })
    );

    it.effect('refuses a request without an Origin header', () =>
        Effect.gen(function* () {
            assert.strictEqual(yield* status(`/ws?token=${TOKEN}`, {}), 403);
        })
    );

    it.effect('carries 4800 bytes of audio unchanged', () =>
        Effect.gen(function* () {
            const pcm = Uint8Array.from({ length: 4800 }, (_, index) => index % 256);
            const client = yield* RpcClient.make(Api);
            yield* client['session.micAudio']({ pcm });
            assert.deepStrictEqual(
                receivedAudio.map(bytes => Array.from(bytes)),
                [Array.from(pcm)]
            );
        }).pipe(Effect.provide(Layer.unwrap(Effect.map(origin, base => connection(`/ws?token=${TOKEN}`, { origin: base })))))
    );

    it.effect('rejects a history id that is not digits', () =>
        Effect.gen(function* () {
            // The real client refuses such an id itself, so this one has no rule and the server has to.
            const client = yield* RpcClient.make(
                RpcGroup.make(Rpc.make('history.get', { payload: { id: Schema.String }, success: SessionRecord, error: AppError }))
            );
            assert.isTrue(Exit.isFailure(yield* Effect.exit(client['history.get']({ id: '../../etc/passwd' }))));
            assert.deepStrictEqual(receivedIds, []);
            yield* client['history.get']({ id: '1700000000000' });
            assert.deepStrictEqual(receivedIds, ['1700000000000']);
        }).pipe(Effect.provide(Layer.unwrap(Effect.map(origin, base => connection(`/ws?token=${TOKEN}`, { origin: base })))))
    );

    it.effect('gives the problem report of the last 7 days', () =>
        Effect.gen(function* () {
            const start = (days: number, version: string) =>
                `${JSON.stringify({ time: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(), event: 'start', version, platform: 'linux', arch: 'x64' })}\n`;
            mkdirSync(join(folder, 'log'));
            writeFileSync(join(folder, 'log', 'new.jsonl'), start(8, '1.0.0') + start(6, '1.0.1'));
            const client = yield* RpcClient.make(Api);
            const report = yield* client['log.report']();
            assert.match(report, /^Earshot 1\.0\.1 on Linux \(x64\), the last 7 days\n\n/);
            assert.include(report, 'Earshot 1.0.1 started');
            assert.notInclude(report, '1.0.0');
        }).pipe(Effect.provide(Layer.unwrap(Effect.map(origin, base => connection(`/ws?token=${TOKEN}`, { origin: base })))))
    );

    it.effect('serves index.html with a policy without inline scripts', () =>
        Effect.gen(function* () {
            const base = yield* origin;
            // A kept-alive connection would hold up the server's shutdown for 3 s.
            const response = yield* Effect.promise(() => fetch(base, { headers: { connection: 'close' } }));
            assert.include(yield* Effect.promise(() => response.text()), 'Test page');
            const policy = response.headers.get('content-security-policy') ?? '';
            const scripts = policy.split('; ').find(rule => rule.startsWith('script-src'));
            assert.strictEqual(scripts, "script-src 'self'");
            assert.include(policy, `connect-src 'self' ws://127.0.0.1:${new URL(base).port}`);
        })
    );
});
