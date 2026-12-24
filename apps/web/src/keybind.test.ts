import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { expect, it } from 'vitest';
import { toHyprlandKeys } from '../../desktop/src/hyprland.ts';
import { isSameKeybind, readKeybind, showKeys } from './keybind.ts';

const press = (key: string, code: string, ...held: ('ctrl' | 'alt' | 'meta' | 'shift')[]) =>
    readKeybind({
        key,
        code,
        ctrlKey: held.includes('ctrl'),
        altKey: held.includes('alt'),
        metaKey: held.includes('meta'),
        shiftKey: held.includes('shift'),
    });

it.each([
    [press('E', 'KeyE', 'ctrl', 'shift'), 'Ctrl+Shift+E'],
    [press('e', 'KeyE', 'ctrl'), 'Ctrl+E'],
    [press('j', 'KeyJ', 'meta', 'alt'), 'Super+Alt+J'],
    [press('ArrowUp', 'ArrowUp', 'alt'), 'Alt+Up'],
    [press('Enter', 'Enter', 'ctrl'), 'Ctrl+Enter'],
    [press(' ', 'Space', 'ctrl'), 'Ctrl+Space'],
    [press('PageDown', 'PageDown', 'ctrl'), 'Ctrl+PageDown'],
    [press('\\', 'Backslash', 'ctrl'), 'Ctrl+\\'],
    // Shift changes the sign, not the key.
    [press('{', 'BracketLeft', 'ctrl', 'shift'), 'Ctrl+Shift+['],
    [press('!', 'Digit1', 'ctrl', 'shift'), 'Ctrl+Shift+1'],
    [press('+', 'Equal', 'ctrl', 'shift'), 'Ctrl+Shift+='],
    // The letter counts, not its place on the keyboard. Without a Latin letter the place has to do.
    [press('z', 'KeyY', 'ctrl'), 'Ctrl+Z'],
    [press('у', 'KeyE', 'ctrl'), 'Ctrl+E'],
    [press('F5', 'F5'), 'F5'],
    [press('F24', 'F24', 'shift'), 'Shift+F24'],
])('%o is %s, which Hyprland understands too', (read, keybind) => {
    expect(read).toEqual({ keybind });
    expect(toHyprlandKeys(keybind)).toBeTruthy();
});

it('waits while only modifier keys are held', () => {
    expect(press('Control', 'ControlLeft', 'ctrl')).toBe(null);
    expect(press('Shift', 'ShiftLeft', 'ctrl', 'shift')).toBe(null);
    expect(press('Meta', 'MetaLeft', 'meta')).toBe(null);
});

it('refuses a key without Ctrl, Alt or Super, and keys the hotkeys do not know', () => {
    const problem = expect.stringContaining('Ctrl, Alt or the Super key');
    expect(press('e', 'KeyE')).toEqual({ problem });
    expect(press('E', 'KeyE', 'shift')).toEqual({ problem });
    expect(press('Enter', 'Enter')).toEqual({ problem });
    const unknown = { problem: 'This key cannot be used. Try another one.' };
    expect(press('AudioVolumeUp', 'AudioVolumeUp', 'ctrl')).toEqual(unknown);
    // Other keys than the ones above the letters.
    expect(press('1', 'Numpad1', 'ctrl')).toEqual(unknown);
});

it('compares combinations by their keys, also those of earlier versions', () => {
    expect(isSameKeybind('Ctrl+Shift+E', 'shift+control+e')).toBe(true);
    expect(isSameKeybind('Super+J', 'Cmd+J')).toBe(true);
    expect(isSameKeybind('Ctrl+Enter', 'CommandOrControl+Return')).toBe(true);
    expect(isSameKeybind('Ctrl+E', 'Ctrl+Shift+E')).toBe(false);
    const all = Object.values(DEFAULT_KEYBINDS);
    expect(all.filter(keybind => all.filter(other => isSameKeybind(keybind, other)).length > 1)).toEqual([]);
});

it.each([
    ['Ctrl+Enter', 'Ctrl + ↵'],
    ['Alt+Shift+PageDown', 'Alt + Shift + PageDown'],
    ['Ctrl+\\', 'Ctrl + \\'],
    // As versions before 0.0.1 saved them, or written into the file by hand.
    ['Cmd+Shift+Up', 'Super + Shift + ↑'],
    ['CmdOrCtrl+Return', 'Ctrl + ↵'],
    ['control+e', 'Ctrl + E'],
])('shows %s as "%s"', (keybind, shown) => {
    expect(showKeys(keybind)).toBe(shown);
});
