import { createServer } from 'node:http';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as Console from 'effect/Console';
import { LogMessage } from '@earshot/contracts';
import * as Effect from 'effect/Effect';
import * as FiberSet from 'effect/FiberSet';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as ServerConfig from './config.ts';
import * as Editors from './editors/Editors.ts';
import * as Handlers from './handlers.ts';
import * as Http from './http.ts';
import * as Log from './log.ts';
import { parentPort } from './parentPort.ts';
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

const announce = Effect.gen(function* () {
    const port = yield* Http.boundPort;
    if (parentPort) parentPort.postMessage({ type: 'listening', port });
    else yield* Console.log(`http://127.0.0.1:${port}`);
});

const isLog = Schema.is(LogMessage);
const obeyDesktop = Effect.gen(function* () {
    if (!parentPort) return;
    const log = yield* Log.Log;
    const run = yield* FiberSet.makeRuntime<
        | Editors.Editors
        | History.History
        | JsonFile.JsonFiles
        | LocalSpeech.LocalSpeech
        | Providers.Providers
        | Session.Session
        | SoundTest.SoundTest
        | Summary.Summary
    >();
    // The desktop gets no answer when it fails, and stops waiting by itself.
    const erase = Effect.catch(Handlers.eraseAll, error => Effect.logError(error.message));
    parentPort.on('message', ({ data }) => {
        const type = (data as { type?: unknown } | null)?.type;
        if (type === 'eraseAll') run(erase);
        if (isLog(data)) log(data.entry, data.time);
        // Windows has no signals. A real one would end this process at once, without the end of the session.
        if (type === 'stop') process.emit('SIGTERM', 'SIGTERM');
    });
});

const HttpServerLive = Layer.unwrap(
    Effect.map(ServerConfig.ServerConfig, ({ port }) => NodeHttpServer.layer(() => createServer(), { port, host: '127.0.0.1' }))
);

const SystemAudioLive: Layer.Layer<SystemAudio.SystemAudio, never, CallAudio.CallAudio> =
    process.platform === 'win32' ? CallAudio.systemAudio : SystemAudio.layer;

const ServicesLive = Layer.mergeAll(Listener.layer, SoundTest.layer).pipe(
    Layer.provide(SystemAudioLive),
    Layer.provideMerge(Layer.merge(CallAudio.layer, LocalSpeech.layer)),
    Layer.provideMerge(Layer.merge(Session.layer, Summary.layer)),
    Layer.provideMerge(Layer.merge(Providers.layer, Editors.layer)),
    Layer.provideMerge(Layer.mergeAll(Settings.layer, History.layer)),
    Layer.provideMerge(Log.layer),
    Layer.provideMerge(JsonFile.layer),
    Layer.provide(NodeFileSystem.layer)
);

const Main = Layer.effectDiscard(announce).pipe(
    Layer.provide(Http.layer(Handlers.layer)),
    Layer.provide(HttpServerLive),
    // Beside the web server, so that it also works while that is starting.
    Layer.merge(Layer.effectDiscard(obeyDesktop)),
    Layer.provide(ServicesLive),
    Layer.provide(ServerConfig.layer)
);

NodeRuntime.runMain(Layer.launch(Main));
