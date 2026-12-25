import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startServer } from './server.ts';

class FakeServer {
    readonly port: number;
    readonly reply: (message: unknown) => void;
    readonly exit: () => void;
    readonly received: unknown[] = [];
    readonly signals: string[] = [];

    constructor(port: number, reply: (message: unknown) => void, exit: () => void) {
        this.port = port;
        this.reply = reply;
        this.exit = exit;
    }
    postMessage(message: unknown) {
        this.received.push(message);
    }
    kill(signal: string) {
        this.signals.push(signal);
    }
}

function start() {
    const servers: FakeServer[] = [];
    const onReady = vi.fn<(port: number) => void>();
    const onGone = vi.fn<(willRestart: boolean) => void>();
    const onErased = vi.fn<() => void>();
    const server = startServer({
        fork: (port, onMessage, onExit) => {
            const fake = new FakeServer(port, onMessage, onExit);
            servers.push(fake);
            return fake;
        },
        onReady,
        onGone,
        onErased,
    });
    return { server, servers, onReady, onGone, onErased };
}

/** Lets the test ask whether a promise has settled yet. */
function watch(promise: Promise<void>) {
    const done = vi.fn();
    void promise.then(done);
    return done;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('restarts once after an unexpected exit, then reports it as gone', () => {
    const { servers, onReady, onGone } = start();
    expect(servers[0].port).toBe(0);
    servers[0].reply({ type: 'listening', port: 4100 });
    expect(onReady.mock.calls).toEqual([[4100]]);

    servers[0].exit();
    expect(onGone.mock.calls).toEqual([[true]]);
    // The page can only reconnect if the server comes back on the same port.
    expect(servers.map(server => server.port)).toEqual([0, 4100]);

    servers[1].exit();
    expect(onGone.mock.calls).toEqual([[true], [false]]);
    expect(servers).toHaveLength(2);
});

it('hands messages to the server that runs, and says when there is none', () => {
    const { server, servers } = start();
    const message = { type: 'log', time: 1, entry: { event: 'pageBack' } } as const;
    servers[0].exit();
    expect(server.post(message)).toBe(true);
    expect(servers.map(({ received }) => received)).toEqual([[], [message]]);
    servers[1].exit();
    expect(server.post(message)).toBe(false);
});

it('does not restart after stop()', async () => {
    const { server, servers, onGone } = start();
    const stopped = server.stop();
    expect(servers[0].signals).toEqual(['SIGTERM']);
    servers[0].exit();
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
    expect(servers).toHaveLength(1);
    expect(servers[0].signals).toEqual(['SIGTERM']);
    expect(onGone).not.toHaveBeenCalled();
});

it('kills the server when it has not closed 3 s after stop()', async () => {
    const { server, servers } = start();
    const stopped = watch(server.stop());
    await vi.advanceTimersByTimeAsync(2999);
    expect(servers[0].signals).toEqual(['SIGTERM']);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(servers[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(stopped).toHaveBeenCalled();
});

it('eraseAll waits for the server reply, at most 3 s', async () => {
    const { server, servers } = start();
    const erased = watch(server.eraseAll());
    expect(servers[0].received).toEqual([{ type: 'eraseAll' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(erased).not.toHaveBeenCalled();
    servers[0].reply({ type: 'erased' });
    await vi.advanceTimersByTimeAsync(0);
    expect(erased).toHaveBeenCalled();

    const unanswered = watch(start().server.eraseAll());
    await vi.advanceTimersByTimeAsync(2999);
    expect(unanswered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(unanswered).toHaveBeenCalled();
});

it('eraseAll starts the server again when it is gone', () => {
    const { server, servers, onReady } = start();
    servers[0].reply({ type: 'listening', port: 4100 });
    servers[0].exit();
    servers[1].exit();
    void server.eraseAll();
    expect(servers[2].received).toEqual([{ type: 'eraseAll' }]);
    // Another program may have taken the old port, and there is no page to show any more.
    expect(servers[2].port).toBe(0);
    servers[2].reply({ type: 'listening', port: 4200 });
    expect(onReady.mock.calls).toEqual([[4100]]);
});

it('repeats the erase when the server exits while erasing, and ends it when no server is left', async () => {
    const { server, servers, onReady, onGone } = start();
    const erased = watch(server.eraseAll());
    servers[0].exit();
    expect(servers[1].received).toEqual([{ type: 'eraseAll' }]);
    servers[1].reply({ type: 'listening', port: 4100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(erased).not.toHaveBeenCalled();

    servers[1].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(erased).toHaveBeenCalled();
    expect(servers).toHaveLength(2);
    expect(onReady).not.toHaveBeenCalled();
    expect(onGone).not.toHaveBeenCalled();
});

it('an erase takes at most 3 s in all, also with a restart', async () => {
    const { server, servers } = start();
    const erased = watch(server.eraseAll());
    await vi.advanceTimersByTimeAsync(2000);
    servers[0].exit();
    await vi.advanceTimersByTimeAsync(999);
    expect(erased).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(erased).toHaveBeenCalled();
});

it('stop() lets a running erase finish first', async () => {
    const { server, servers } = start();
    void server.eraseAll();
    const stopped = watch(server.stop());
    await vi.advanceTimersByTimeAsync(1000);
    expect(servers[0].signals).toEqual([]);

    servers[0].reply({ type: 'erased' });
    await vi.advanceTimersByTimeAsync(0);
    expect(servers[0].signals).toEqual(['SIGTERM']);
    servers[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalled();
    expect(servers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
});

it('eraseAll starts no server after stop()', async () => {
    const { server, servers } = start();
    const stopped = server.stop();
    servers[0].exit();
    await stopped;
    await server.eraseAll();
    expect(servers).toHaveLength(1);
});

it('stop() during a restart also stops the new server', async () => {
    const { server, servers, onGone } = start();
    const stopped = vi.fn();
    onGone.mockImplementation(() => void server.stop().then(stopped));
    servers[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(servers.slice(1).map(({ signals }) => signals)).toEqual([['SIGTERM']]);
    expect(stopped).not.toHaveBeenCalled();
    servers[1].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalled();
    expect(servers).toHaveLength(2);
});

it('a second stop() waits for the first one', async () => {
    const { server, servers } = start();
    const stopped = Promise.all([server.stop(), server.stop()]);
    await vi.advanceTimersByTimeAsync(3000);
    await stopped;
    expect(servers[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
});

it('starts no server after an erase that the page asked for, and says that everything is erased', async () => {
    const { server, servers, onGone, onErased } = start();
    servers[0].reply({ type: 'erased' });
    expect(onErased).toHaveBeenCalledOnce();
    servers[0].exit();
    // Neither for a hotkey that comes now.
    await server.eraseAll();
    await server.stop();
    expect(servers).toHaveLength(1);
    expect(servers[0].received).toEqual([]);
    expect(onGone).not.toHaveBeenCalled();
});

it('starts no server after an erase by hotkey', async () => {
    const { server, servers, onGone, onErased } = start();
    const erased = server.eraseAll();
    servers[0].reply({ type: 'erased' });
    servers[0].exit();
    await erased;
    await server.stop();
    expect(servers).toHaveLength(1);
    expect(onGone).not.toHaveBeenCalled();
    // The one who asked for it quits the app.
    expect(onErased).not.toHaveBeenCalled();
});
