import {
    Api,
    type AppError,
    type ModelChoice,
    type ProviderId,
    type SearchHit,
    type SessionRecord,
    type Settings,
    type SettingsPatch,
    type SoundTest,
    type SpeechService,
} from '@earshot/contracts';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schedule from 'effect/Schedule';
import * as Stream from 'effect/Stream';
import * as RpcClient from 'effect/rpc/RpcClient';
import type { RpcClientError } from 'effect/rpc/RpcClientError';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import * as Socket from 'effect/socket/Socket';
import { expectNewest, getState, receive, setState } from './store.ts';

type Client = RpcClient.FromGroup<typeof Api, RpcClientError>;

const everySecond = Schedule.spaced('1 second');
// 5 s. What comes later than that is of no use.
const MAX_UNANSWERED_AUDIO = 50;
let client: Client | undefined;

/** Keeps the store up to date. After a lost connection it subscribes again, which begins with the full state. */
export function connect(token: string) {
    const protocol = RpcClient.layerProtocolSocket({ retryPolicy: everySecond }).pipe(
        Layer.provide(Socket.layerWebSocket(`ws://${location.host}/ws?token=${token}`)),
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
        Layer.provide(RpcSerialization.layerSchemaBinary())
    );

    const follow = Effect.gen(function* () {
        const connected = yield* RpcClient.make(Api);
        client = connected;
        const load = Effect.gen(function* () {
            const showProviders = expectNewest('providers');
            const showSettings = expectNewest('settings');
            const [providers, settings] = yield* Effect.all([connected['providers.list'](), connected['settings.get']()]);
            showProviders(providers);
            showSettings(settings);
            // The server has just started.
            if (providers.some(({ state }) => state === 'checking')) void waitForCheck();
            yield* Effect.raceAllFirst([
                Stream.runForEach(connected['session.events'](), event => Effect.sync(() => receive(event))),
                Stream.runForEach(connected['speech.model'](), speechModel => Effect.sync(() => setState({ speechModel }))),
                Stream.runForEach(connected['editors.state'](), editors => Effect.sync(() => setState({ editors }))),
            ]);
        });
        yield* load.pipe(
            // The streams end only with the connection.
            Effect.catchCause(() => Effect.void),
            Effect.andThen(Effect.sync(() => setState({ isConnected: false }))),
            Effect.repeat(everySecond)
        );
    });

    Effect.runFork(follow.pipe(Effect.scoped, Effect.provide(protocol)));
}

type Use = (client: Client) => Effect.Effect<unknown, AppError | RpcClientError>;

/** Runs one call and shows its error. Resolves to true when it worked. */
function call(use: Use): Promise<boolean> {
    setState({ error: '' });
    return run(use, error => setState({ error }));
}

function run(use: Use, showError: (error: string) => void): Promise<boolean> {
    const fail = (error: string) => Effect.sync(() => (showError(error), false));
    const noConnection = () => fail('There is no connection to the server. Try again.');
    return Effect.runPromise(
        Effect.suspend(() => (client ? Effect.as(use(client), true) : noConnection())).pipe(
            Effect.catchTags({
                AppError: ({ message }) => fail(message),
                RpcClientError: noConnection,
            }),
            // The contract refuses it before it is sent.
            Effect.catchCause(() => fail('This was not sent. It may be too long.'))
        )
    );
}

/** The server starts a check only when none is running. */
function waitForCheck() {
    return call(client => {
        // Asked for after the check, also after a failed one.
        const list = Effect.suspend(() => Effect.map(client['providers.list'](), expectNewest('providers')));
        return client['providers.refresh']().pipe(
            Effect.tapError(() => Effect.ignore(list)),
            Effect.andThen(list)
        );
    });
}

export async function refreshProviders() {
    const known = getState().providers;
    const shown = known.map(provider => ({ ...provider, state: 'checking' as const, message: 'Checking...' }));
    setState({ providers: shown });
    // Perhaps another account by now.
    expectNewest('usage')(null);
    const isChecked = await waitForCheck();
    // Nothing newer came from the server.
    if (!isChecked && getState().providers === shown) setState({ providers: known });
    return isChecked;
}

const USAGE_MS = 5 * 60_000;

/** Asks only when what is known is for another model, older than 5 minutes, or of a limit that has renewed. Gives what stops it. */
export function loadUsage({ provider, model }: Pick<ModelChoice, 'provider' | 'model'>) {
    const { usage } = getState();
    const askedAt = Date.now();
    const isNew = usage && askedAt - usage.askedAt < USAGE_MS && (usage.left?.resetsAt ?? Infinity) > askedAt;
    if (isNew && usage.provider === provider && usage.model === model) return;
    const show = expectNewest('usage');
    show(null);
    if (!client) return;
    const reading = Effect.runFork(
        client['providers.usage']({ provider, model }).pipe(
            Effect.map(left => show({ provider, model, askedAt, left })),
            // The page then shows no usage, as when nobody knows it.
            Effect.ignoreCause
        )
    );
    return () => reading.interruptUnsafe();
}

let cancelled = Deferred.makeUnsafe<void>();
export const cancelSignIn = () => void Effect.runSync(Deferred.succeed(cancelled, undefined));

/** Waits until the user has signed in in the browser. One at a time. */
export async function signIn(id: ProviderId) {
    cancelSignIn();
    const mine = (cancelled = Deferred.makeUnsafe<void>());
    let isSignedIn = false;
    setState({ signingIn: id });
    await call(client =>
        Effect.raceFirst(
            Effect.andThen(
                client['providers.signIn']({ id }),
                Effect.sync(() => void (isSignedIn = true))
            ),
            Deferred.await(mine)
        )
    );
    if (cancelled === mine) setState({ signingIn: null });
    if (isSignedIn) await refreshProviders();
}

/** Shows the settings that come back. After a failure it asks for the saved ones, because a part of the files can have changed already. */
function changeSettings(change: (client: Client) => Effect.Effect<Settings, AppError | RpcClientError>) {
    const show = expectNewest('settings');
    return call(client =>
        change(client).pipe(
            Effect.tapError(() => Effect.ignore(Effect.map(client['settings.get'](), show))),
            Effect.map(show)
        )
    );
}

export const updateSettings = (patch: SettingsPatch) => changeSettings(client => client['settings.update'](patch));
export const restoreDefaults = () => changeSettings(client => client['settings.restoreDefaults']());
/** An empty key clears it. */
export const setKey = (provider: SpeechService, key: string) => changeSettings(client => client['settings.setKey']({ provider, key }));

/** Returns when it has begun. How far it is comes by itself, and also why it stopped. */
export const downloadSpeechModel = () => call(client => client['speech.download']());
/** Also stops a download. */
export const removeSpeechModel = () => call(client => client['speech.remove']());

/** Gives a new code for VS Code, or undefined when it failed. */
export async function pairEditor(): Promise<string | undefined> {
    let code: string | undefined;
    await call(client => Effect.map(client['editors.pair'](), text => void (code = text)));
    return code;
}
export const removeEditor = (id: string) => call(client => client['editors.remove']({ id }));
/** Returns when all of it is typed, or when that was stopped in VS Code. With a version, the code is what that file should become. */
export const typeInEditor = (code: string, version?: string) =>
    call(client => client['editors.type']({ code, ...(version !== undefined && { version }) }));

/** What is known stays while it is read again. */
export async function loadHistory(): Promise<void> {
    const show = expectNewest('history');
    if (!getState().history) setState({ history: undefined, historyError: '' });
    await run(
        client => Effect.map(client['history.list'](), list => show(list)),
        historyError => show(null, { historyError })
    );
}

/** Gives its error back: by then the page can show something else. */
export async function searchCalls(query: string): Promise<{ hits: ReadonlyArray<SearchHit>; error: string }> {
    let hits: ReadonlyArray<SearchHit> = [];
    let error = '';
    await run(
        client => Effect.map(client['history.search']({ query }), found => void (hits = found)),
        reason => (error = reason)
    );
    return { hits, error };
}

/** Undefined when it failed. */
export async function getSession(id: string): Promise<SessionRecord | undefined> {
    let record: SessionRecord | undefined;
    await call(client => Effect.map(client['history.get']({ id }), found => void (record = found)));
    return record;
}

export async function deleteSession(id: string) {
    const isDeleted = await call(client => client['history.delete']({ id }));
    // A list that was asked for before does not count any more.
    if (isDeleted) await loadHistory();
    return isDeleted;
}

export async function deleteHistory() {
    const isDeleted = await call(client =>
        client['history.deleteAll']().pipe(
            // The server goes on after one it cannot delete, so others can be gone.
            Effect.tapError(() => Effect.ignore(Effect.map(client['history.list'](), expectNewest('history'))))
        )
    );
    if (isDeleted) expectNewest('history')([]);
    return isDeleted;
}

/** Undefined when it failed. */
export async function getReport(): Promise<string | undefined> {
    let report: string | undefined;
    await call(client => Effect.map(client['log.report'](), text => void (report = text)));
    return report;
}

export function eraseAll() {
    // The server would stop it too, and that would look like an error.
    cancelSignIn();
    return changeSettings(client =>
        client['data.eraseAll']().pipe(
            Effect.tap(() => Effect.sync(() => expectNewest('history')([]))),
            Effect.andThen(client['settings.get']())
        )
    );
}

export const startSession = () => call(client => client['session.start']());
export const stopSession = () => call(client => client['session.stop']());
export const ask = (text: string) => call(client => client['session.ask']({ text }));
export const answerNow = () => call(client => client['session.answerNow']());
export const shorten = (id: string) => call(client => client['session.shorten']({ id }));
export const recap = () => call(client => client['session.recap']());
export const stopAnswer = () => call(client => client['session.stopAnswer']());
export const askScreenshot = (jpeg: Uint8Array) => call(client => client['session.askScreenshot']({ jpeg }));

/** `ended` gives an empty summary when it failed or was stopped, and an error only when it failed. */
export function writeSummary(id: string) {
    const stopped = Deferred.makeUnsafe<void>();
    let summary = '';
    let error = '';
    const ended = run(
        client =>
            Effect.raceFirst(
                Effect.map(client['history.summarize']({ id }), text => void (summary = text)),
                Deferred.await(stopped)
            ),
        reason => (error = reason)
    ).then(() => ({ summary, error }));
    return { ended, stop: () => void Effect.runSync(Deferred.succeed(stopped, undefined)) };
}

/** Listens without a session. `ended` gives what went wrong, or an empty text. */
export function testSound(onChange: (test: SoundTest) => void) {
    const stopped = Deferred.makeUnsafe<void>();
    let error = '';
    const ended = run(
        client =>
            Effect.raceFirst(
                Stream.runForEach(client['sound.test'](), test => Effect.sync(() => onChange(test))),
                Deferred.await(stopped)
            ),
        reason => (error = reason)
    ).then(() => error);
    return { ended, stop: () => void Effect.runSync(Deferred.succeed(stopped, undefined)) };
}

/** Sends 0.1 s of sound at a time. Dropped without an error when the connection is too slow or gone: the next chunk comes at once. */
function makeSender(call: 'session.micAudio' | 'session.callAudio') {
    let unanswered = 0;
    const count = Effect.sync(() => void unanswered--);
    return (pcm: Uint8Array) => {
        if (!client || unanswered >= MAX_UNANSWERED_AUDIO) return;
        unanswered++;
        Effect.runFork(client[call]({ pcm }).pipe(Effect.ignoreCause, Effect.ensuring(count)));
    };
}
export const sendMicAudio = makeSender('session.micAudio');
export const sendCallAudio = makeSender('session.callAudio');
