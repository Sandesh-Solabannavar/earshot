import type { LogMessage } from '@earshot/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { makeLog } from './log.ts';

afterEach(() => void vi.useRealTimers());

it('keeps what happens without a server for the next one, with the time when it happened', () => {
    vi.useFakeTimers({ now: 1000 });
    const received: LogMessage[] = [];
    let isRunning = false;
    const log = makeLog(message => {
        if (isRunning) received.push(message);
        return isRunning;
    });
    log({ event: 'serverGone', code: 1, willRestart: false });
    vi.setSystemTime(5000);
    log({ event: 'pageFrozen' });
    isRunning = true;
    log();
    log({ event: 'pageBack' });
    expect(received).toEqual([
        { type: 'log', time: 1000, entry: { event: 'serverGone', code: 1, willRestart: false } },
        { type: 'log', time: 5000, entry: { event: 'pageFrozen' } },
        { type: 'log', time: 5000, entry: { event: 'pageBack' } },
    ]);
});
