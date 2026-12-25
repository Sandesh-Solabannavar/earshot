// @vitest-environment happy-dom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, field, open, setUp, tearDown } from '../../../test/settings.tsx';
import { pairEditor, removeEditor, updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';
import { settings } from '../../../test/state.ts';

vi.mock('../../client.ts');

const writeText = vi.fn<(text: string) => Promise<void>>();
beforeEach(() => {
    setUp();
    writeText.mockResolvedValue();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(tearDown);

it('copies a code, never shows it, and says what to do with it', async () => {
    vi.mocked(pairEditor).mockResolvedValue('earshot1:secret');
    await open('VS Code');
    await click('Copy a code');
    expect(writeText).toHaveBeenCalledExactlyOnceWith('earshot1:secret');
    expect(button('Copied')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/Earshot: Connect to Earshot.*works once/);
    expect(document.body.textContent).not.toContain('secret');
});

it('says nothing about a code when there is none', async () => {
    vi.mocked(pairEditor).mockResolvedValue(undefined);
    await open('VS Code');
    await click('Copy a code');
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBe(null);
});

it('lets other computers in only after the switch', async () => {
    await open('VS Code');
    const others = field('VS Code on other computers');
    expect(others.getAttribute('aria-checked')).toBe('false');
    await act(async () => void fireEvent.click(others));
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ otherComputers: true }]]);
});

it('lets the AI read the open file only after the switch, and says where it goes', async () => {
    await open('VS Code');
    const read = field('Let the AI read the open file');
    expect(read.getAttribute('aria-checked')).toBe('false');
    await act(async () => void fireEvent.click(read));
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ readOpenFile: true }]]);
    await act(async () => setState({ settings: { ...settings, readOpenFile: true } }));
    expect(document.body.textContent).toContain('goes to the AI you picked');
});

it('shows which computers are connected, removes one, and says why none can connect', async () => {
    await open('VS Code');
    expect(screen.queryByRole('heading', { name: 'Computers' })).toBe(null);
    const computers = [
        { id: '1', name: 'Laptop', isConnected: true },
        { id: '2', name: 'Desk', isConnected: false },
    ];
    await act(async () => setState({ editors: { computers, error: 'Another program.' } }));
    expect(screen.getByRole('heading', { name: 'Computers' }).parentElement!.textContent).toMatch(/LaptopConnected.*DeskNot connected/);
    expect(screen.getByRole('alert').textContent).toBe('Another program.');
    await click('Remove Desk');
    expect(vi.mocked(removeEditor).mock.calls).toEqual([['2']]);
});
