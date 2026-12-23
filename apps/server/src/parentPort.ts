/** Set when Electron runs the server in a utilityProcess. */
export const { parentPort } = process as NodeJS.Process & {
    parentPort?: { postMessage(message: unknown): void; on(name: 'message', listener: (event: { data: unknown }) => void): void };
};
