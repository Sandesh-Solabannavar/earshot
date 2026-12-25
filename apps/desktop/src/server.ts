import type { LogMessage } from '@earshot/contracts';

const LIMIT_MS = 3000;

interface ServerProcess {
    postMessage(message: unknown): void;
    kill(signal: 'SIGTERM' | 'SIGKILL'): void;
}

/** Starts the server on `port`, where 0 means any free port. */
export type ForkFunction = (port: number, onMessage: (message: unknown) => void, onExit: () => void) => ServerProcess;

/** Resolves to true when `end` is called, or to false after 3 s. */
function startWait() {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(resolve, LIMIT_MS, false);
    return {
        promise,
        end() {
            clearTimeout(timer);
            resolve(true);
        },
    };
}

export function startServer({
    fork,
    onReady,
    onGone,
    onErased,
}: {
    fork: ForkFunction;
    onReady(port: number): void;
    onGone(willRestart: boolean): void;
    /** The page has erased everything, so the app has to quit. */
    onErased(): void;
}): {
    stop(): Promise<void>;
    /** Only for the emergency erase: afterwards nothing is reported any more, and the app has to quit. */
    eraseAll(): Promise<void>;
    /** Without a server it does nothing and gives false. */
    post(message: LogMessage): boolean;
} {
    // Kept for the restart, so that the open page finds the server again.
    let port = 0;
    let hasRestarted = false;
    /** From then on no server may start: it would make files again. */
    let isErased = false;
    let current: ServerProcess | undefined;
    // Each is set once and stays set.
    let erasing: ReturnType<typeof startWait> | undefined;
    let closing: ReturnType<typeof startWait> | undefined;
    let stopped: Promise<void> | undefined;

    function launch() {
        const server = fork(
            // An erase needs no page, and another program may have taken the old port.
            erasing ? 0 : port,
            data => {
                const message = data as { type?: unknown; port?: unknown } | null;
                if (message?.type === 'erased') {
                    isErased = true;
                    if (erasing) erasing.end();
                    else onErased();
                }
                if (message?.type === 'listening' && typeof message.port === 'number' && !erasing && !closing) {
                    port = message.port;
                    onReady(port);
                }
            },
            () => {
                if (current !== server) return;
                current = undefined;
                if (closing) return closing.end();
                if (isErased) return;
                const willRestart = !hasRestarted;
                hasRestarted = true;
                // Before onGone, so that a stop() in there finds the new server.
                if (willRestart) launch();
                if (!erasing) onGone(willRestart);
                else if (!willRestart) erasing.end();
            }
        );
        current = server;
        if (erasing) server.postMessage({ type: 'eraseAll' });
    }

    async function close() {
        if (erasing) await erasing.promise;
        const server = current;
        if (!server) return;
        closing = startWait();
        server.kill('SIGTERM');
        if (!(await closing.promise)) server.kill('SIGKILL');
    }

    launch();

    return {
        stop: () => (stopped ??= close()),
        async eraseAll() {
            if (!erasing) {
                if (stopped || isErased) return;
                erasing = startWait();
                // Only the server can erase, so a server that is gone has to come back for it.
                if (current) current.postMessage({ type: 'eraseAll' });
                else launch();
            }
            await erasing.promise;
        },
        post(message) {
            current?.postMessage(message);
            return current !== undefined;
        },
    };
}
