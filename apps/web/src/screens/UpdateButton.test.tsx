// @vitest-environment happy-dom
import type { UpdateState } from '@earshot/desktop';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, open, setUp, tearDown, update } from '../../test/settings.tsx';
import { App } from '../App.tsx';
import { setState } from '../store.ts';

vi.mock('../client.ts');
beforeEach(setUp);
afterEach(tearDown);

const state = (change: Partial<UpdateState>): UpdateState => ({ current: '1.0.0', status: 'idle', version: null, percent: 0, error: '', ...change });
const show = (change: Partial<UpdateState>) => act(async () => setState({ update: state(change) }));

it('shows what the desktop app tells it', async () => {
    let tell = (_update: UpdateState) => {};
    const stop = vi.fn();
    window.desktop!.onUpdate = listener => ((tell = listener), stop);
    const { unmount } = render(<App />);
    await act(async () => tell(state({ status: 'available', version: '1.1.0' })));
    expect(button('Download Earshot 1.1.0')).toBeTruthy();
    unmount();
    expect(stop).toHaveBeenCalled();
});

it('leads from the sidebar to the new version', async () => {
    render(<App />);
    for (const status of ['off', 'idle', 'checking', 'newest'] as const) {
        await show({ status });
        expect(screen.queryByRole('button', { name: /update|check/i })).toBeNull();
    }
    const found = { version: '1.1.0' };
    await show({ ...found, status: 'available' });
    await click('Download Earshot 1.1.0');
    await show({ ...found, status: 'downloading', percent: 42 });
    expect(button('Downloading 42%').disabled).toBe(true);
    await show({ ...found, status: 'downloaded' });
    expect(button('Start session').disabled).toBe(false);
    await click('Restart to update to 1.1.0');
    expect(update.mock.calls).toEqual([['download'], ['install']]);
    await show({ ...found, status: 'installing' });
    expect(button('Updating...').disabled).toBe(true);
    // It would be cut off by the restart.
    expect(button('Start session').disabled).toBe(true);
    await show({ ...found, status: 'downloaded', error: 'It failed.' });
    expect(screen.getByRole('alert').textContent).toBe('It failed.');
});

it('the settings show the version and look for a new one', async () => {
    await open('General');
    expect(screen.queryByText(/^Earshot \d/)).toBeNull();
    await show({});
    expect(screen.getByText('Earshot 1.0.0')).toBeTruthy();
    await click('Check for updates');
    expect(update.mock.calls).toEqual([['check']]);
    await show({ status: 'checking' });
    expect(button('Checking...').disabled).toBe(true);
    await show({ status: 'newest' });
    expect(screen.getByText('This is the newest version')).toBeTruthy();
    await show({ error: 'No connection.' });
    expect(screen.getByRole('alert').textContent).toBe('No connection.');
    await show({ status: 'off' });
    expect(screen.getByText('This copy of the app cannot update itself')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
});
