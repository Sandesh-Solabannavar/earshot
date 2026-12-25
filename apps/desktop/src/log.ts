import type { DesktopEntry, LogMessage } from '@earshot/contracts';

/**
 * Hands over what the window notices to the server, because only that writes in the folder with the data. `post` gives false
 * without a server. Then it waits, and goes along with the next one: call it without an entry once there is a new server.
 */
export function makeLog(post: (message: LogMessage) => boolean) {
    let waiting: LogMessage[] = [];
    return (entry?: DesktopEntry) => {
        if (entry) waiting.push({ type: 'log', time: Date.now(), entry });
        waiting = waiting.filter(message => !post(message));
    };
}
