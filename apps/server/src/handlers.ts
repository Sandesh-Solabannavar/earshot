import { Api } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { ServerConfig } from './config.ts';
import * as Editors from './editors/Editors.ts';
import { makeReport } from './logSummary.ts';
import { parentPort } from './parentPort.ts';
import * as Providers from './provider/Providers.ts';
import { SCREENSHOT_PROMPT } from './session/prompts.ts';
import * as Session from './session/Session.ts';
import * as Summary from './session/Summary.ts';
import * as CallAudio from './speech/CallAudio.ts';
import * as Listener from './speech/Listener.ts';
import * as LocalSpeech from './speech/LocalSpeech.ts';
import * as SoundTest from './speech/SoundTest.ts';
import * as History from './storage/History.ts';
import { JsonFiles } from './storage/jsonFile.ts';
import * as Settings from './storage/Settings.ts';

/** Used by the page and by the desktop's emergency erase. Goes on when the caller goes away. */
export const eraseAll = Effect.gen(function* () {
    const { erase } = yield* JsonFiles;
    const session = yield* Session.Session;
    const providers = yield* Providers.Providers;
    const history = yield* History.History;
    const soundTest = yield* SoundTest.SoundTest;
    const localSpeech = yield* LocalSpeech.LocalSpeech;
    const summary = yield* Summary.Summary;
    const editors = yield* Editors.Editors;
    // First, because sessions and providers write files. Together, because the desktop waits only 3 s for all of it.
    const erasing = yield* Effect.all([session.stop, providers.stop, soundTest.stop, summary.stop, localSpeech.stop, editors.stop], {
        concurrency: 'unbounded',
    }).pipe(
        Effect.andThen(history.eraseAll),
        erase,
        // Whoever asked: the desktop must not start another server, which would make files again.
        Effect.andThen(Effect.sync(() => parentPort?.postMessage({ type: 'erased' }))),
        Effect.forkDetach({ startImmediately: true })
    );
    yield* Fiber.join(erasing);
});

/** A summary that is being written would go on with a call that is gone. */
export const deletePastCalls = Effect.gen(function* () {
    yield* (yield* Summary.Summary).stop;
    yield* (yield* History.History).deleteAll;
});

export const layer = Api.toLayer(
    Effect.gen(function* () {
        const settings = yield* Settings.Settings;
        const history = yield* History.History;
        const providers = yield* Providers.Providers;
        const session = yield* Session.Session;
        const listener = yield* Listener.Listener;
        const callAudio = yield* CallAudio.CallAudio;
        const soundTest = yield* SoundTest.SoundTest;
        const localSpeech = yield* LocalSpeech.LocalSpeech;
        const summary = yield* Summary.Summary;
        const editors = yield* Editors.Editors;
        const { configDir } = yield* ServerConfig;
        return {
            'providers.list': () => providers.list,
            'providers.refresh': () => providers.refresh,
            'providers.signIn': ({ id }) => providers.signIn(id),
            'providers.usage': choice => providers.usage(choice),
            'settings.get': () => settings.get,
            'settings.update': patch => settings.update(patch),
            'settings.restoreDefaults': () => settings.restoreDefaults,
            'settings.setKey': ({ provider, key }) => settings.setKey(provider, key),
            'session.start': () => listener.start,
            'session.stop': () => session.stop,
            'session.ask': ({ text }) => listener.ask({ text, source: 'typed' }),
            'session.answerNow': () => listener.answerNow,
            'session.shorten': ({ id }) => session.shorten(id),
            'session.recap': () => listener.recap,
            'session.stopAnswer': () => session.stopAnswer,
            'session.askScreenshot': ({ jpeg }) => listener.ask({ text: SCREENSHOT_PROMPT, jpeg, source: 'screen' }),
            'session.micAudio': ({ pcm }) => Effect.andThen(listener.micAudio(pcm), soundTest.micAudio(pcm)),
            'session.callAudio': ({ pcm }) => callAudio.receive(pcm),
            'session.events': () => session.events,
            'sound.test': () => soundTest.run,
            'editors.state': () => editors.state,
            'editors.pair': () => editors.pair,
            'editors.remove': ({ id }) => editors.remove(id),
            'editors.type': ({ code, version }) => editors.type(code, version),
            'speech.model': () => localSpeech.model,
            'speech.download': () => localSpeech.download,
            'speech.remove': () => localSpeech.remove,
            'history.list': () => history.list,
            'history.search': ({ query }) => history.search(query),
            'history.get': ({ id }) => history.get(id),
            'history.delete': ({ id }) => history.delete(id),
            'history.summarize': ({ id }) => summary.write(id),
            'history.deleteAll': () => deletePastCalls,
            'log.report': () => Effect.map(Clock.currentTimeMillis, now => makeReport(configDir, 7, now)),
            'data.eraseAll': () => eraseAll,
        };
    })
);
