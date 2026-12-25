// @vitest-environment happy-dom
import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, open, pauses, setUp, tearDown } from '../../../test/settings.tsx';
import { idle, settings } from '../../../test/state.ts';
import { updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

/** Presses and releases the last key while the others are held. */
const pressKeys = async (target: HTMLElement, key: string, code: string, held: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
    await act(async () => void fireEvent.keyDown(target, { key: 'Control', code: 'ControlLeft', ctrlKey: true }));
    await act(async () => void fireEvent.keyDown(target, { key, code, ...held }));
    await act(async () => void fireEvent.keyUp(target, { key, code, ...held }));
};
const E = ['E', 'KeyE', { ctrlKey: true, shiftKey: true }] as const;

it('records a key combination and shows it', async () => {
    const { emergencyErase, nextStep } = DEFAULT_KEYBINDS;
    setState({ settings: { ...settings, keybinds: { ...DEFAULT_KEYBINDS, emergencyErase: 'Ctrl+Shift+Q' } } });
    await open('Shortcuts');
    const row = button(`Start, then take a screenshot: ${nextStep}`);
    fireEvent.click(row);
    row.focus();
    expect(pauses).toEqual([true]);
    // The Enter that pressed the button is still held.
    await act(async () => void fireEvent.keyDown(row, { key: 'Enter', code: 'Enter', repeat: true }));
    await act(async () => void fireEvent.keyUp(row, { key: 'Enter', code: 'Enter' }));
    expect(screen.queryByRole('alert')).toBe(null);
    await act(async () => void fireEvent.keyDown(row, { key: E[0], code: E[1], ...E[2] }));
    // Still held: on X11 it would press the hotkey again as soon as that is back.
    expect(pauses).toEqual([true]);
    await act(async () => void fireEvent.keyUp(row, { key: E[0], code: E[1], ...E[2] }));
    expect(button(`Start, then take a screenshot: ${emergencyErase}`)).toBe(row);
    expect(vi.mocked(updateSettings).mock.calls).toEqual([
        [{ keybinds: { ...DEFAULT_KEYBINDS, emergencyErase: 'Ctrl+Shift+Q', nextStep: emergencyErase } }],
    ]);
    expect(pauses).toEqual([true, false]);
});

it.each([
    ['Escape', () => pressKeys(document.activeElement as HTMLElement, 'Escape', 'Escape')],
    ['leaving the field', () => act(async () => (document.activeElement as HTMLElement).blur())],
    ['another page', () => click('General')],
    ['a session of another page', () => act(async () => setState({ session: { ...idle, status: 'listening' } }))],
])('%s ends the recording without a change and brings the hotkeys back', async (_, leave) => {
    await open('Shortcuts');
    const row = button(/^Start, then take a screenshot/);
    row.focus();
    fireEvent.click(row);
    expect(pauses).toEqual([true]);
    await leave();
    expect(pauses).toEqual([true, false]);
    expect(updateSettings).not.toHaveBeenCalled();
});

it('refuses a combination of another action or without Ctrl, Alt or Super, and goes on recording', async () => {
    await open('Shortcuts');
    const row = button(/^Start, then take a screenshot/);
    fireEvent.click(row);
    await pressKeys(row, ...E);
    expect(screen.getByRole('alert').textContent).toBe('Ctrl + Shift + E is already used for "Erase everything and quit (press twice)".');
    await pressKeys(row, 'e', 'KeyE');
    expect(screen.getByRole('alert').textContent).toContain('Ctrl, Alt or the Super key');
    expect(updateSettings).not.toHaveBeenCalled();
    expect(pauses).toEqual([true]);
    await pressKeys(row, 'j', 'KeyJ', { ctrlKey: true });
    expect(button('Start, then take a screenshot: Ctrl+J')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBe(null);
});

const heldKeys = { ctrlKey: true, altKey: true, shiftKey: true };
const MODIFIER_KEYS = [
    ['Alt', 'AltLeft', { altKey: false }],
    ['Control', 'ControlLeft', { ctrlKey: false }],
    ['Shift', 'ShiftLeft', { shiftKey: false }],
] as const;

it.each(MODIFIER_KEYS)('%s released first: the combination is taken only when the main key is released', async (key, code, released) => {
    await open('Shortcuts');
    const row = button(/^Start, then take a screenshot/);
    fireEvent.click(row);
    const fire = (type: 'keyDown' | 'keyUp', init: KeyboardEventInit) => act(async () => void fireEvent[type](row, init));
    await fire('keyDown', { key: 'E', code: 'KeyE', ...heldKeys });
    await fire('keyUp', { key, code, ...heldKeys, ...released });
    // What is still held can be the emergency erase, and a held key repeats.
    await fire('keyDown', { key: 'E', code: 'KeyE', repeat: true, ...heldKeys, ...released });
    expect(pauses).toEqual([true]);
    expect(updateSettings).not.toHaveBeenCalled();
    await fire('keyUp', { key: 'E', code: 'KeyE', ...heldKeys, ...released });
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ keybinds: { ...DEFAULT_KEYBINDS, nextStep: 'Ctrl+Alt+Shift+E' } }]]);
    expect(pauses).toEqual([true, false]);
});

it('ends without a change when the field is left while the main key is held', async () => {
    await open('Shortcuts');
    const row = button(/^Start, then take a screenshot/);
    fireEvent.click(row);
    await act(async () => void fireEvent.keyDown(row, { key: 'j', code: 'KeyJ', ctrlKey: true }));
    await act(async () => void fireEvent.blur(row));
    await act(async () => void fireEvent.keyUp(row, { key: 'j', code: 'KeyJ', ctrlKey: true }));
    expect(updateSettings).not.toHaveBeenCalled();
    expect(pauses).toEqual([true, false]);
});

it('only the row that was clicked last records, and the end of the one before does not bring the hotkeys back', async () => {
    await open('Shortcuts');
    const [first, second] = [button(/^Move up/), button(/^Move down/)];
    await act(async () => void fireEvent.click(first));
    await act(async () => void fireEvent.click(second));
    expect(screen.getAllByRole('button', { name: /Press the new keys/ })).toEqual([second]);
    // The keys go to the row that records.
    expect(document.activeElement).toBe(second);
    await act(async () => void fireEvent.blur(first));
    expect(screen.getAllByRole('button', { name: /Press the new keys/ })).toEqual([second]);
    expect(pauses).toEqual([true]);
    await act(async () => void fireEvent.blur(second));
    expect(pauses).toEqual([true, false]);
});

it('takes the combination that the action has already', async () => {
    await open('Shortcuts');
    const row = button(/^Erase everything/);
    fireEvent.click(row);
    await pressKeys(row, ...E);
    expect(screen.queryByRole('alert')).toBe(null);
    expect(pauses).toEqual([true, false]);
});

it('Escape while recording leaves the dialog open, and the next one closes it', async () => {
    await open('Shortcuts');
    const row = button(/^Move up/);
    fireEvent.click(row);
    const escape = (repeat = false) => act(async () => void fireEvent.keyDown(row, { key: 'Escape', code: 'Escape', repeat }));
    await escape();
    // Held a little too long.
    await escape(true);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(button('Move up: Ctrl+Up')).toBe(row);
    expect(pauses).toEqual([true, false]);
    await escape();
    expect(screen.queryByRole('dialog')).toBe(null);
});

it('shows all of them in three groups, with the keys as people write them', async () => {
    await open('Shortcuts');
    expect(screen.getAllByRole('heading', { level: 4 }).map(({ textContent }) => textContent)).toEqual(['During a call', 'Window', 'Emergency']);
    expect(screen.getAllByRole('list').map(({ children }) => children.length)).toEqual([9, 6, 1]);
    expect(button('Recap of the call so far: Ctrl+Shift+.').closest('section')!.textContent).toContain('During a call');
    expect([...button('Scroll the answer up: Ctrl+Shift+Up').querySelectorAll('kbd')].map(({ textContent }) => textContent)).toEqual([
        'Ctrl',
        'Shift',
        '↑',
    ]);
});

it('resets the key combinations', async () => {
    setState({ settings: { ...settings, keybinds: { ...DEFAULT_KEYBINDS, nextStep: 'Ctrl+J' } } });
    await open('Shortcuts');
    await click('Reset all');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ keybinds: DEFAULT_KEYBINDS }]]);
});

it('says under a shortcut that another program uses its keys, until other keys are chosen', async () => {
    const TAKEN = /^Another program uses these keys/;
    let tell = (_keybinds: string[]) => {};
    window.desktop!.onTaken = listener => ((tell = listener), () => {});
    await open('Shortcuts');
    expect(screen.queryByText(TAKEN)).toBe(null);
    await act(async () => tell(['Ctrl+M']));
    const row = button(/^Let clicks pass through/);
    expect(document.getElementById(row.getAttribute('aria-describedby')!)).toBe(screen.getByText(TAKEN));
    expect(button(/^Move up/).getAttribute('aria-describedby')).toBe(null);

    fireEvent.click(row);
    await pressKeys(row, 'k', 'KeyK', { ctrlKey: true });
    // Before the desktop has checked the new ones.
    expect(screen.queryByText(TAKEN)).toBe(null);
    await act(async () => tell(['Ctrl+K']));
    expect(screen.getByText(TAKEN)).toBeTruthy();
});
