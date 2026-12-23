import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UpdateState } from './bridge.ts';
import { startUpdates, type Updater } from './updates.ts';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const found = (version: string) => ({ isUpdateAvailable: true, updateInfo: { version } });
const nothing = { isUpdateAvailable: false, updateInfo: { version: '1.0.0' } };

function start() {
    const checkForUpdates = vi.fn<Updater['checkForUpdates']>().mockResolvedValue(nothing);
    const downloadUpdate = vi.fn<Updater['downloadUpdate']>().mockResolvedValue(['/new']);
    const install = vi.fn<(file: string) => Promise<void>>().mockResolvedValue();
    const states: UpdateState[] = [];
    let progress = (_percent: number) => {};
    const updates = startUpdates({
        updater: { checkForUpdates, downloadUpdate, on: (_event, listener) => (progress = percent => listener({ percent })) },
        current: '1.0.0',
        install,
        onChange: state => states.push(state),
    });
    const statuses = () => states.splice(0).map(({ status }) => status);
    return { ...updates, checkForUpdates, downloadUpdate, install, states, statuses, progress: (percent: number) => progress(percent) };
}

it('looks for a new version soon after the start, every hour and when it is told to', async () => {
    const { checkForUpdates, checkSoon, statuses } = start();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['checking', 'newest']);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(checkForUpdates).toHaveBeenCalledTimes(2);
    checkSoon();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(checkForUpdates).toHaveBeenCalledTimes(3);
});

it('downloads and installs only what the user asks for, in this order', async () => {
    const { run, getState, checkForUpdates, downloadUpdate, install, progress, states, statuses } = start();
    checkForUpdates.mockResolvedValue(found('1.1.0'));
    await run('download');
    await run('install');
    expect(statuses()).toEqual([]);
    await run('check');
    expect(getState()).toEqual({ current: '1.0.0', status: 'available', version: '1.1.0', percent: 0, error: '' });
    await run('install');
    expect(downloadUpdate).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    statuses();

    const download = Promise.withResolvers<string[]>();
    downloadUpdate.mockReturnValueOnce(download.promise);
    const isDownloaded = run('download');
    for (const percent of [0.4, 10.1, 10.9, 100]) progress(percent);
    await run('check');
    await run('download');
    download.resolve(['/cache/new']);
    await isDownloaded;
    expect(states.splice(0).map(({ status, percent }) => [status, percent])).toEqual([
        ['downloading', 0],
        ['downloading', 10],
        ['downloading', 100],
        ['downloaded', 100],
    ]);
    expect(downloadUpdate).toHaveBeenCalledTimes(1);

    await Promise.all([run('install'), run('install'), run('check')]);
    expect(install.mock.calls).toEqual([['/cache/new']]);
    expect(statuses()).toEqual(['installing']);
});

it('keeps what it has found until there is something newer', async () => {
    const { run, getState, checkForUpdates, statuses } = start();
    checkForUpdates.mockResolvedValueOnce(found('1.1.0'));
    await run('check');
    await run('download');
    statuses();
    checkForUpdates.mockResolvedValueOnce(found('1.1.0')).mockResolvedValueOnce(nothing).mockRejectedValueOnce(new Error());
    for (let i = 0; i < 3; i++) await run('check');
    expect(statuses()).toEqual([]);
    checkForUpdates.mockResolvedValueOnce(found('1.2.0'));
    await run('check');
    expect(getState()).toMatchObject({ status: 'available', version: '1.2.0' });
});

it('a late answer does not disturb a download that has begun', async () => {
    const { run, getState, checkForUpdates, downloadUpdate } = start();
    checkForUpdates.mockResolvedValueOnce(found('1.1.0'));
    await run('check');
    const answer = Promise.withResolvers<ReturnType<typeof found>>();
    checkForUpdates.mockReturnValueOnce(answer.promise);
    const check = run('check');
    downloadUpdate.mockReturnValueOnce(new Promise(() => {}));
    void run('download');
    answer.resolve(found('1.2.0'));
    await check;
    expect(getState()).toMatchObject({ status: 'downloading', version: '1.1.0' });
});

it('says what failed and lets the user try again', async () => {
    const { run, getState, checkForUpdates, downloadUpdate, install } = start();
    checkForUpdates.mockRejectedValueOnce(new Error('404'));
    await run('check');
    expect(getState()).toMatchObject({ status: 'idle', error: 'Could not look for a new version. Check your internet connection.' });
    checkForUpdates.mockResolvedValueOnce(found('1.1.0'));
    await run('check');
    expect(getState().error).toBe('');
    downloadUpdate.mockRejectedValueOnce(new Error());
    await run('download');
    expect(getState()).toMatchObject({ status: 'available', error: 'The download failed. Try again.' });
    await run('download');
    install.mockRejectedValueOnce(new Error());
    await run('install');
    expect(getState()).toMatchObject({ status: 'downloaded', error: 'The new version was not installed. Try again.' });
    await run('install');
    expect(getState()).toMatchObject({ status: 'installing', error: '' });
});

it('does nothing in an app that cannot replace itself', async () => {
    const onChange = vi.fn();
    const { run, getState, checkSoon } = startUpdates({ updater: undefined, current: '1.0.0', install: vi.fn(), onChange });
    checkSoon();
    await run('check');
    expect(vi.getTimerCount()).toBe(0);
    expect(getState().status).toBe('off');
    expect(onChange).not.toHaveBeenCalled();
});
