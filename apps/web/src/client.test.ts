import { Api, AppError, type ProviderInfo, type SessionSummary } from '@earshot/contracts';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import * as Rpc from 'effect/rpc/Rpc';
import * as RpcSerialization from 'effect/rpc/RpcSerialization';
import { afterEach, expect, it, vi } from 'vitest';
import { provider, settings, summary } from '../test/state.ts';
import {
    cancelSignIn,
    connect,
    deleteHistory,
    deleteSession,
    eraseAll,
    loadHistory,
    loadUsage,
    searchCalls,
    refreshProviders,
    sendMicAudio,
    signIn,
    testSound,
    updateSettings,
    writeSummary,
} from './client.ts';
import { getState, setState } from './store.ts';

/** A connection that opens and then gives no answer. */
class StuckSocket extends EventTarget {
    static last: StuckSocket;
    readyState = 0;
    sent: number[] = [];
    constructor() {
        super();
        StuckSocket.last = this;
        queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event('open'));
        });
    }
    send(data: Uint8Array) {
        this.sent.push(data.byteLength);
    }
    close() {}
}

type Tag = typeof Api extends { requests: ReadonlyMap<infer Name, unknown> } ? Name : never;
const { makeUnsafe, codecFor } = Effect.runSync(
    Effect.provide(
        Effect.gen(function* () {
            return yield* RpcSerialization.RpcSerialization;
        }),
        RpcSerialization.layerSchemaBinary()
    )
);
/** What the server answers. A rejected promise is its error, and without an entry it never answers. */
const answers = new Map<Tag, (payload: unknown) => Promise<unknown>>();

/** A connection to a server that answers from `answers`. */
class AnsweringSocket extends EventTarget {
    static last: AnsweringSocket;
    /** The kinds of messages it got. */
    readonly got: string[] = [];
    readyState = 0;
    parser = makeUnsafe();
    constructor() {
        super();
        AnsweringSocket.last = this;
        queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event('open'));
        });
    }
    send(data: Uint8Array) {
        for (const message of this.parser.decode(data)) void this.answer(message as { _tag: string; id: string; tag: Tag; payload: unknown });
    }
    async answer({ _tag, id, tag, payload }: { _tag: string; id: string; tag: Tag; payload: unknown }) {
        this.got.push(_tag);
        const answer = _tag === 'Request' && answers.get(tag);
        if (!answer) return;
        const exit = await answer(payload).then(Exit.succeed, (error: AppError) => Exit.fail(error));
        const codec = codecFor(Rpc.exitSchema(Api.requests.get(tag)!));
        const encoded = Schema.encodeUnknownSync(codec as Schema.Codec<unknown, unknown>)(exit);
        this.dispatchEvent(new MessageEvent('message', { data: this.parser.encode({ _tag: 'Exit', requestId: id, exit: encoded }) }));
    }
    close() {}
}
/** Connects with `settings` as the saved ones, and waits until the page has them. */
async function connectTo(given: [Tag, (payload: unknown) => Promise<unknown>][]) {
    for (const [tag, answer] of [['providers.list', async () => [provider]], ['settings.get', async () => settings], ...given] as typeof given) {
        answers.set(tag, answer);
    }
    vi.stubGlobal('WebSocket', AnsweringSocket);
    vi.stubGlobal('location', { host: '127.0.0.1:1' });
    connect('token');
}
const loaded = () => vi.waitFor(() => expect(getState().settings).toEqual(settings));
/** Time for a late answer to arrive, where the test wants to see that it changes nothing. */
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

afterEach(() => {
    vi.unstubAllGlobals();
    answers.clear();
    setState({ settings: null, providers: [], usage: null, history: undefined, historyError: '', error: '' });
});

it('keeps at most 5 s of microphone audio for a connection that does not answer', async () => {
    vi.stubGlobal('WebSocket', StuckSocket);
    vi.stubGlobal('location', { host: '127.0.0.1:1' });
    const pcm = new Uint8Array(4800);
    // Before there is a connection.
    sendMicAudio(pcm);
    connect('token');
    await vi.waitFor(() => expect(StuckSocket.last?.sent.length).toBeGreaterThan(0));
    for (let i = 0; i < 200; i++) sendMicAudio(pcm);
    const chunks = () => StuckSocket.last.sent.filter(size => size >= 4800).length;
    await vi.waitFor(() => expect(chunks()).toBe(50));
    await new Promise(resolve => setImmediate(resolve));
    expect(chunks()).toBe(50);
});

const checking: ProviderInfo = { ...provider, id: 'codex', state: 'checking', message: 'Checking...' };

it('a new connection waits for the running check without hiding what is known already', async () => {
    const checked = Promise.withResolvers<ProviderInfo[]>();
    const refresh = vi.fn(() => checked.promise);
    const list = vi.fn(async () => [provider, checking]);
    await connectTo([
        ['providers.list', list],
        ['providers.refresh', refresh],
        ['settings.update', async () => settings],
    ]);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await settle();
    expect(getState().providers).toEqual([provider, checking]);

    const result = [provider, { ...checking, state: 'ready' as const }];
    list.mockResolvedValue(result);
    checked.resolve(result);
    await vi.waitFor(() => expect(getState().providers).toEqual(result));
});

it('a check that is refused does not stay at "Checking"', async () => {
    const message = 'All data is being deleted.';
    await connectTo([['providers.refresh', () => Promise.reject(new AppError({ message }))]]);
    await loaded();
    const refreshed = refreshProviders();
    expect(getState().providers[0]?.state).toBe('checking');
    expect(await refreshed).toBe(false);
    expect(getState().providers).toEqual([provider]);
    expect(getState().error).toBe(message);
});

it('settings that were read for a new connection do not replace those of a newer save', async () => {
    const read = Promise.withResolvers<typeof settings>();
    const get = vi.fn(() => read.promise);
    await connectTo([
        ['settings.get', get],
        ['settings.update', async () => ({ ...settings, fontSize: 30 })],
    ]);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    expect(await updateSettings({ fontSize: 30 })).toBe(true);
    read.resolve(settings);
    await settle();
    expect(getState().settings?.fontSize).toBe(30);
});

const [newer, older] = [summary('2', '2026-12-23T11:00'), summary('1', '2026-12-22T11:00')] as const;
const fail = (message: string) => Promise.reject(new AppError({ message }));

it('a "delete all" that fails halfway shows what is left, and its reason stays', async () => {
    const message = 'Could not delete history. Check its permissions.';
    await connectTo([
        ['history.deleteAll', () => fail(message)],
        ['history.list', async () => [older]],
    ]);
    await loaded();
    setState({ history: [newer, older] });
    expect(await deleteHistory()).toBe(false);
    expect(getState()).toMatchObject({ history: [older], error: message });
});

it('after a "delete all" the list is empty, and it stays as it was when nobody knows what is left', async () => {
    const deleteAll = vi.fn(() => fail('Could not delete history.'));
    await connectTo([
        ['history.deleteAll', deleteAll],
        ['history.list', () => fail('Could not read history.')],
    ]);
    await loaded();
    setState({ history: [newer, older] });
    expect(await deleteHistory()).toBe(false);
    expect(getState()).toMatchObject({ history: [newer, older], error: 'Could not delete history.' });
    deleteAll.mockImplementation((async () => undefined) as never);
    expect(await deleteHistory()).toBe(true);
    expect(getState().history).toEqual([]);
});

it.each([
    ['one call', () => deleteSession('2'), [older]],
    ['all calls', () => deleteHistory(), []],
])('a list that was asked for before a delete of %s does not bring it back', async (_, remove, left) => {
    const early = Promise.withResolvers<SessionSummary[]>();
    const list = vi.fn(async () => [older]).mockReturnValueOnce(early.promise as never);
    await connectTo([
        ['history.list', list],
        ['history.delete', async () => undefined],
        ['history.deleteAll', async () => undefined],
    ]);
    await loaded();
    setState({ history: [newer, older] });
    const reading = loadHistory();
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    // What is known stays while it is read again.
    expect(getState().history).toEqual([newer, older]);
    expect(await remove()).toBe(true);
    expect(getState().history).toEqual(left);
    early.resolve([newer, older]);
    await reading;
    expect(getState().history).toEqual(left);
});

it('a call that could not be deleted stays in the list', async () => {
    const list = vi.fn(async () => [newer]);
    await connectTo([
        ['history.list', list],
        ['history.delete', () => fail('Could not delete the call.')],
    ]);
    await loaded();
    setState({ history: [newer] });
    expect(await deleteSession('2')).toBe(false);
    expect(getState()).toMatchObject({ history: [newer], error: 'Could not delete the call.' });
    expect(list).not.toHaveBeenCalled();
});

it('a list that cannot be read is null and says why, and is undefined while it is read again', async () => {
    const again = Promise.withResolvers<SessionSummary[]>();
    const list = vi.fn(() => again.promise).mockImplementationOnce(() => fail('Could not read history.'));
    await connectTo([['history.list', list]]);
    await loaded();
    await loadHistory();
    expect(getState()).toMatchObject({ history: null, historyError: 'Could not read history.' });
    const reading = loadHistory();
    expect(getState()).toMatchObject({ history: undefined, historyError: '' });
    again.resolve([older]);
    await reading;
    expect(getState().history).toEqual([older]);
});

it('loading the list, which happens by itself, never changes the error of the page', async () => {
    const list = vi.fn(async () => [older]);
    await connectTo([['history.list', list]]);
    await loaded();
    const error = 'The session ended.';
    setState({ error });
    await loadHistory();
    expect(getState()).toMatchObject({ history: [older], error });
    list.mockImplementation(() => fail('Could not read history.'));
    await loadHistory();
    expect(getState()).toMatchObject({ history: null, error });
});

it('the late failure of an older load leaves nothing behind', async () => {
    const early = Promise.withResolvers<SessionSummary[]>();
    const list = vi.fn(() => fail('Newer.') as Promise<SessionSummary[]>).mockReturnValueOnce(early.promise);
    await connectTo([['history.list', list]]);
    await loaded();
    const reading = loadHistory();
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await loadHistory();
    early.reject(new AppError({ message: 'Older.' }));
    await reading;
    expect(getState()).toMatchObject({ history: null, historyError: 'Newer.', error: '' });
});

it('after everything is deleted the list is empty, and it stays when that failed', async () => {
    const erase = vi.fn(async () => undefined).mockImplementationOnce(() => fail('Could not delete.'));
    await connectTo([['data.eraseAll', erase]]);
    await loaded();
    setState({ history: [newer, older] });
    expect(await eraseAll()).toBe(false);
    expect(getState()).toMatchObject({ history: [newer, older], error: 'Could not delete.' });
    expect(await eraseAll()).toBe(true);
    expect(getState().history).toEqual([]);
});

it('after a sign-in it checks again, and not after a failed or a cancelled one', async () => {
    const answer = vi.fn<(payload: unknown) => Promise<unknown>>(async () => undefined);
    const refresh = vi.fn(async () => [provider]);
    await connectTo([
        ['providers.signIn', answer],
        ['providers.refresh', refresh],
    ]);
    await loaded();
    const signingIn = signIn('codex');
    expect(getState().signingIn).toBe('codex');
    await signingIn;
    expect(new TextDecoder().decode(answer.mock.lastCall![0] as Uint8Array)).toContain('codex');
    expect(refresh).toHaveBeenCalledOnce();
    expect(getState().signingIn).toBe(null);

    answer.mockRejectedValueOnce(new AppError({ message: 'It did not work.' }));
    await signIn('codex');
    expect([getState().error, getState().signingIn]).toEqual(['It did not work.', null]);

    answer.mockReturnValue(new Promise(() => {}));
    const first = signIn('codex');
    // Takes the place of the first.
    const second = signIn('antigravity');
    await first;
    expect(getState().signingIn).toBe('antigravity');
    // The server has to end the program.
    const interrupts = () => AnsweringSocket.last.got.filter(tag => tag === 'Interrupt').length;
    await vi.waitFor(() => expect(interrupts()).toBe(1));
    cancelSignIn();
    await second;
    await vi.waitFor(() => expect(interrupts()).toBe(2));
    expect([getState().error, getState().signingIn]).toEqual(['', null]);
    expect(refresh).toHaveBeenCalledOnce();

    // The server would stop it too, and that would look like an error.
    const third = signIn('codex');
    void eraseAll();
    await third;
    expect([getState().error, getState().signingIn]).toEqual(['', null]);
});

it('a sound test gives its error apart from the others, and the server learns when it is stopped', async () => {
    const answer = vi.fn<(payload: unknown) => Promise<unknown>>().mockRejectedValueOnce(new AppError({ message: 'No key.' }));
    await connectTo([['sound.test', answer]]);
    await loaded();
    expect(await testSound(() => {}).ended).toBe('No key.');
    expect(getState().error).toBe('');

    answer.mockReturnValue(new Promise(() => {}));
    const { ended, stop } = testSound(() => {});
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    stop();
    expect(await ended).toBe('');
    await vi.waitFor(() => expect(AnsweringSocket.last.got).toContain('Interrupt'));
});

it('a summary gives its text or its error back, and stopping it stops the server without an error', async () => {
    const answer = vi.fn();
    await connectTo([['history.summarize', answer]]);
    answer.mockResolvedValueOnce('- A');
    expect(await writeSummary('1').ended).toEqual({ summary: '- A', error: '' });
    answer.mockRejectedValueOnce(new AppError({ message: 'No usage.' }));
    expect(await writeSummary('1').ended).toEqual({ summary: '', error: 'No usage.' });
    expect(getState().error).toBe('');

    answer.mockReturnValue(new Promise(() => {}));
    const { ended, stop } = writeSummary('1');
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(3));
    stop();
    expect(await ended).toEqual({ summary: '', error: '' });
    await vi.waitFor(() => expect(AnsweringSocket.last.got).toContain('Interrupt'));
});

const NO_CONNECTION = 'There is no connection to the server. Try again.';

it('"Check again" without a connection says so and does not stay at "Checking"', async () => {
    // Modules that have never connected.
    vi.resetModules();
    const page = await import('./client.ts');
    const store = await import('./store.ts');
    store.setState({ providers: [provider] });
    expect(await page.refreshProviders()).toBe(false);
    expect(store.getState().providers).toEqual([provider]);
    expect(store.getState().error).toBe(NO_CONNECTION);
});

it('a connection that is lost during "Check again" gives the known state back', async () => {
    const refresh = vi.fn(() => new Promise<never>(() => {}));
    await connectTo([['providers.refresh', refresh]]);
    await loaded();
    const refreshed = refreshProviders();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    // The connection does not come back.
    vi.stubGlobal(
        'WebSocket',
        class extends StuckSocket {
            override dispatchEvent = () => true;
        }
    );
    AnsweringSocket.last.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
    expect(await refreshed).toBe(false);
    expect(getState().providers).toEqual([provider]);
    expect(getState().error).toBe(NO_CONNECTION);
});

it('a search gives back what it found or why it failed, and leaves the error of the page alone', async () => {
    const hit = { id: '1', kind: 'question', position: 0, text: 'A mutex' } as const;
    const find = vi.fn(async () => [hit]);
    await connectTo([['history.search', find]]);
    await loaded();
    setState({ error: 'The session ended.' });
    expect(await searchCalls('mutex')).toEqual({ hits: [hit], error: '' });
    find.mockImplementation(() => fail('Could not read history.'));
    expect(await searchCalls('mutex')).toEqual({ hits: [], error: 'Could not read history.' });
    expect(getState().error).toBe('The session ended.');
});

it('asks for the usage again for another model, after 5 minutes, when the limit has renewed and after a new check', async () => {
    const minute = 60_000;
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const left = { percentLeft: 62, resetsAt: start + 12 * minute };
    const usage = vi.fn(async (_: unknown) => left);
    await connectTo([
        ['providers.usage', usage],
        ['providers.refresh', async () => [provider]],
    ]);
    await loaded();
    const sonnet = { provider: 'claude', model: 'sonnet' } as const;
    const askedAfter = async (minutes: number, choice: typeof sonnet | { provider: 'claude'; model: 'opus' } = sonnet) => {
        now.mockReturnValue(start + minutes * minute);
        const before = usage.mock.calls.length;
        loadUsage(choice);
        if (!getState().usage) await vi.waitFor(() => expect(getState().usage).toMatchObject({ ...choice, left }));
        return usage.mock.calls.length > before;
    };
    expect(await askedAfter(0)).toBe(true);
    expect(await askedAfter(4)).toBe(false);
    expect(await askedAfter(5)).toBe(true);
    expect(await askedAfter(6, { provider: 'claude', model: 'opus' })).toBe(true);
    expect(await askedAfter(9)).toBe(true);
    expect(await askedAfter(11)).toBe(false);
    // Only 3 minutes later, but the limit has renewed.
    left.resetsAt += 60 * minute;
    expect(await askedAfter(12)).toBe(true);
    expect(await askedAfter(13)).toBe(false);
    await refreshProviders();
    expect(getState().usage).toBe(null);
    expect(await askedAfter(13)).toBe(true);
    now.mockRestore();
});

it('a usage that is not needed any more, or fails, changes nothing and shows no error', async () => {
    const late = Promise.withResolvers<{ percentLeft: number; resetsAt: null }>();
    const usage = vi.fn(() => late.promise);
    await connectTo([['providers.usage', usage]]);
    await loaded();
    const stop = loadUsage({ provider: 'claude', model: 'm' })!;
    await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
    stop();
    late.resolve({ percentLeft: 5, resetsAt: null });
    // The server ends the reading too.
    await vi.waitFor(() => expect(AnsweringSocket.last.got).toContain('Interrupt'));
    usage.mockImplementation(() => fail('It broke.'));
    loadUsage({ provider: 'claude', model: 'm' });
    await settle();
    expect(getState()).toMatchObject({ usage: null, error: '' });
});

it('a usage from before a new check of the providers does not count any more', async () => {
    const late = Promise.withResolvers<{ percentLeft: number; resetsAt: null }>();
    const usage = vi.fn(() => late.promise);
    await connectTo([
        ['providers.usage', usage],
        ['providers.refresh', async () => [provider]],
    ]);
    await loaded();
    loadUsage({ provider: 'claude', model: 'm' });
    await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
    const refreshed = refreshProviders();
    late.resolve({ percentLeft: 5, resetsAt: null });
    await refreshed;
    await settle();
    expect(getState().usage).toBe(null);
});
