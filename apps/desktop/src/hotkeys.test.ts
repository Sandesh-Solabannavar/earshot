import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { startHotkeys } from './hotkeys.ts';

function setUp(register: (keybind: string) => boolean = () => true) {
    const log: string[] = [];
    const pressed = new Map<string, () => void>();
    let isVisible = true;
    let position = [500, 400];
    const erased = Promise.withResolvers<void>();
    const hotkeys = startHotkeys({
        globalShortcut: {
            register: (keybind, callback) => {
                if (!register(keybind)) return false;
                pressed.set(keybind, callback);
                return true;
            },
            unregisterAll: () => pressed.clear(),
        },
        window: {
            isVisible: () => isVisible,
            hide: () => {
                isVisible = false;
                log.push('hide');
            },
        },
        show: () => {
            isVisible = true;
            log.push('show');
        },
        moveBy: (x, y) => void (position = [position[0] + x, position[1] + y]),
        moveStep: () => 80,
        toggleClickThrough: () => log.push('click-through'),
        forward: action => log.push(`page: ${action}`),
        eraseAll: () => {
            log.push('erase');
            return erased.promise;
        },
        quit: () => log.push('quit'),
    });
    const press = (keybind: string) => pressed.get(keybind)?.();
    return { hotkeys, log, pressed, press, erased, getPosition: () => position };
}

afterEach(() => void vi.restoreAllMocks());

it('handles move, visibility, click-through and erase itself and forwards the other five to the page', () => {
    const { log, press, getPosition } = setUp();
    press('Ctrl+Up');
    press('Ctrl+Left');
    expect(getPosition()).toEqual([420, 320]);
    press('Ctrl+Down');
    press('Ctrl+Right');
    expect(getPosition()).toEqual([500, 400]);

    press('Ctrl+\\');
    press('Ctrl+Up');
    expect(getPosition()).toEqual([500, 400]); // a hidden window stays where it is
    press('Ctrl+\\');
    press('Ctrl+M');
    expect(log.splice(0)).toEqual(['hide', 'show', 'click-through']);

    for (const keybind of ['Ctrl+Enter', 'Ctrl+[', 'Ctrl+]', 'Ctrl+Shift+Up', 'Ctrl+Shift+Down']) press(keybind);
    expect(log.splice(0)).toEqual(['page: nextStep', 'page: previousResponse', 'page: nextResponse', 'page: scrollUp', 'page: scrollDown']);

    press('Ctrl+Shift+E');
    expect(log).toEqual(['hide', 'erase']);
});

it('keeps the other hotkeys when one cannot be registered', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const taken = setUp(keybind => keybind !== 'Ctrl+M');
    expect(taken.pressed.size).toBe(11);
    const invalid = setUp(keybind => {
        if (keybind === 'Ctrl+M') throw new TypeError('Invalid accelerator');
        return true;
    });
    expect(invalid.pressed.size).toBe(11);
    expect(warn).toHaveBeenCalledTimes(2);
});

it('emergency erase hides the window first, then erases, then quits', async () => {
    const { log, press, pressed, erased } = setUp();
    press('Ctrl+Shift+E');
    await Promise.resolve();
    expect(log).toEqual(['hide', 'erase']);
    expect(pressed.size).toBe(0); // nothing can show the window again or start a second erase
    erased.resolve();
    await vi.waitFor(() => expect(log).toEqual(['hide', 'erase', 'quit']));
});

it('emergency erase quits even when erasing fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { log, press, erased } = setUp();
    press('Ctrl+Shift+E');
    erased.reject(new Error('No server'));
    await vi.waitFor(() => expect(log).toEqual(['hide', 'erase', 'quit']));
});

it('while a combination is recorded no hotkey works, and afterwards the newest ones do', () => {
    const { hotkeys, log, press, pressed } = setUp();
    hotkeys.setPaused(true);
    press('Ctrl+Shift+E');
    press('Ctrl+Enter');
    expect(pressed.size).toBe(0);

    // The answer to an earlier change of the settings arrives while the next combination is recorded.
    hotkeys.setKeybinds({ ...DEFAULT_KEYBINDS, nextStep: 'Ctrl+J' });
    expect(pressed.size).toBe(0);
    hotkeys.setPaused(false);
    press('Ctrl+Enter');
    press('Ctrl+J');
    expect(log).toEqual(['page: nextStep']);
    expect(pressed.size).toBe(12);
});

it('nothing brings the hotkeys back after an emergency erase has begun', () => {
    const { hotkeys, press, pressed } = setUp();
    press('Ctrl+Shift+E');
    hotkeys.setKeybinds(DEFAULT_KEYBINDS);
    hotkeys.setPaused(true);
    hotkeys.setPaused(false);
    expect(pressed.size).toBe(0);
});
