/** One end of a channel of Electron. */
export interface Port {
    postMessage(message: unknown): void;
    on(name: 'message', listener: (event: { data: unknown }) => void): void;
    /** Also when the process at the other end is gone. */
    on(name: 'close', listener: () => void): void;
    /** Nothing arrives before it. */
    start(): void;
    close(): void;
}

/** Set when Electron runs this in a utilityProcess. */
export const { parentPort } = process as NodeJS.Process & {
    parentPort?: { postMessage(message: unknown): void; on(name: 'message', listener: (event: { data: unknown; ports: Port[] }) => void): void };
};
