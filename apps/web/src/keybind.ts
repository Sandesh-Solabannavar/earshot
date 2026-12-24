import type { HotkeyAction } from '@earshot/contracts';

// Names that both Electron and toHyprlandKeys in the desktop app understand.
const BY_KEY = new Map([
    ['ArrowUp', 'Up'],
    ['ArrowDown', 'Down'],
    ['ArrowLeft', 'Left'],
    ['ArrowRight', 'Right'],
    [' ', 'Space'],
    ...['Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown'].map(key => [key, key] as const),
]);
const BY_CODE = new Map([
    ['Backslash', '\\'],
    ['BracketLeft', '['],
    ['BracketRight', ']'],
    ['Comma', ','],
    ['Period', '.'],
    ['Slash', '/'],
    ['Semicolon', ';'],
    ['Backquote', '`'],
    ['Minus', '-'],
    ['Equal', '='],
]);
const MODIFIERS = ['Control', 'Meta', 'Alt', 'AltGraph', 'Shift', 'CapsLock'];
const FUNCTION_KEY = /^F([1-9]|1\d|2[0-4])$/;

type Press = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;

function nameOf({ key, code, shiftKey }: Press) {
    // To the hotkeys these are other keys than the ones with the same sign.
    if (code.startsWith('Numpad')) return undefined;
    // With Shift only a letter still tells which key it is.
    if (/^[a-z]$/i.test(key) || (!shiftKey && /^[0-9\\[\],./;`=-]$/.test(key))) return key.toUpperCase();
    if (FUNCTION_KEY.test(key)) return key;
    return BY_KEY.get(key) ?? BY_CODE.get(code) ?? /^(?:Key|Digit)(.)$/.exec(code)?.[1];
}

/** Null while only modifier keys are held. */
export function readKeybind(press: Press): { keybind: string } | { problem: string } | null {
    if (MODIFIERS.includes(press.key)) return null;
    const name = nameOf(press);
    if (name === undefined) return { problem: 'This key cannot be used. Try another one.' };
    // Any other key would be taken from every program on the computer.
    if (!press.ctrlKey && !press.altKey && !press.metaKey && !FUNCTION_KEY.test(name)) {
        return { problem: 'Hold Ctrl, Alt or the Super key as well. Only F1 to F24 work alone.' };
    }
    const held = [press.ctrlKey && 'Ctrl', press.metaKey && 'Super', press.altKey && 'Alt', press.shiftKey && 'Shift'];
    return { keybind: [...held.filter(Boolean), name].join('+') };
}

// Longer than the pause before a held key begins to repeat.
const HOLD_MS = 1000;
/** Gives a function that is false while a hotkey is held. Nobody tells when the key is released: until it was quiet for a moment, it is the same press. */
export function makePressFilter() {
    let last: { readonly action?: HotkeyAction; readonly at: number } = { at: -Infinity };
    return (action: HotkeyAction) => {
        const now = performance.now();
        const isHeld = action === last.action && now - last.at < HOLD_MS;
        last = { action, at: now };
        return !isHeld;
    };
}

// Versions before 0.0.1 saved some of these.
const SAME = new Map([
    ['control', 'ctrl'],
    ['commandorcontrol', 'ctrl'],
    ['cmdorctrl', 'ctrl'],
    ['cmd', 'super'],
    ['command', 'super'],
    ['meta', 'super'],
    ['return', 'enter'],
]);
const normalize = (keybind: string) =>
    keybind
        .toLowerCase()
        .split('+')
        .map(part => SAME.get(part) ?? part)
        .sort()
        .join('+');

export const isSameKeybind = (a: string, b: string) => normalize(a) === normalize(b);

const SIGNS = new Map([
    ['enter', '↵'],
    ['up', '↑'],
    ['down', '↓'],
    ['left', '←'],
    ['right', '→'],
]);
/** As people read it: "Ctrl + ↵". */
export const showKeys = (keybind: string) =>
    keybind
        .split('+')
        .map(part => {
            const same = SAME.get(part.toLowerCase()) ?? part;
            return SIGNS.get(same.toLowerCase()) ?? same.charAt(0).toUpperCase() + same.slice(1);
        })
        .join(' + ');
