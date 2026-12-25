import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { startHotkeys } from './hotkeys.ts';

/** In a call, unless `isLive` is false. */
function setUp(register: (keybind: string) => boolean = () => true, findTaken?: (keybinds: string[]) => Promise<string[]>, isLive = true) {
    const log: string[] = [];
    const pressed = new Map<string, () => void>();
    const registrations: string[] = [];
    let isVisible = true;
    let isMinimized = false;
    let position = [500, 400];
    const taken: string[][] = [];
    const erased = Promise.withResolvers<void>();
    const hotkeys = startHotkeys({
        globalShortcut: {
            register: (keybind, callback) => {
                if (!register(keybind)) return false;
                pressed.set(keybind, callback);
                registrations.push(keybind);
                return true;
            },
            unregister: keybind => void pressed.delete(keybind),
            unregisterAll: () => pressed.clear(),
            findTaken,
        },
        window: {
            isVisible: () => isVisible,
            isMinimized: () => isMinimized,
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
        onTaken: keybinds => taken.push(keybinds),
        forward: action => log.push(`page: ${action}`),
        eraseAll: () => {
            log.push('erase');
            return erased.promise;
        },
        quit: () => log.push('quit'),
    });
    if (isLive) hotkeys.setLive(true);
    const press = (keybind: string) => pressed.get(keybind)?.();
    /** As the window does by its own button. */
    const minimize = (value: boolean) => {
        isMinimized = value;
        hotkeys.update();
    };
    return { hotkeys, taken, log, pressed, registrations, press, minimize, erased, getPosition: () => position };
}

afterEach(() => void vi.restoreAllMocks());

it('handles move, visibility, click-through and erase itself and forwards the others to the page', () => {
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

    for (const keybind of [
        'Ctrl+Enter',
        'Ctrl+Shift+Enter',
        'Ctrl+[',
        'Ctrl+]',
        'Ctrl+Shift+Up',
        'Ctrl+Shift+Down',
        'Ctrl+Shift+,',
        'Ctrl+Shift+.',
        'Ctrl+Shift+/',
    ])
        press(keybind);
    expect(log.splice(0)).toEqual([
        'page: nextStep',
        'page: answerNow',
        'page: previousResponse',
        'page: nextResponse',
        'page: scrollUp',
        'page: scrollDown',
        'page: shorter',
        'page: recap',
        'page: typeCode',
    ]);

    press('Ctrl+Shift+E');
    expect(log.splice(0)).toEqual(['page: emergencyErase']);
    press('Ctrl+Shift+E');
    expect(log).toEqual(['hide', 'erase']);
});

it('outside a call leaves the keys that only a call needs to other programs', () => {
    const { hotkeys, pressed, registrations } = setUp(undefined, undefined, false);
    const idle = ['Ctrl+\\', 'Ctrl+Enter', 'Ctrl+Shift+E'];
    expect([...pressed.keys()].toSorted()).toEqual(idle.toSorted());
    registrations.length = 0;
    hotkeys.setLive(true);
    expect(pressed.size).toBe(16);
    // A key that is still held would act again if it was registered anew.
    expect(registrations).toHaveLength(13);
    expect(registrations).not.toEqual(expect.arrayContaining(['Ctrl+Enter']));
    hotkeys.setLive(false);
    expect([...pressed.keys()].toSorted()).toEqual(idle.toSorted());
    hotkeys.setKeybinds({ ...DEFAULT_KEYBINDS, nextStep: 'Ctrl+J' });
    expect([...pressed.keys()].toSorted()).toEqual(['Ctrl+J', 'Ctrl+Shift+E', 'Ctrl+\\']);
});

it('outside a call the keys that start one work only while the window can be seen', () => {
    const { hotkeys, press, pressed, minimize } = setUp(undefined, undefined, false);
    press('Ctrl+\\');
    hotkeys.update();
    expect([...pressed.keys()].toSorted()).toEqual(['Ctrl+Shift+E', 'Ctrl+\\']);
    press('Ctrl+\\');
    hotkeys.update();
    expect(pressed.has('Ctrl+Enter')).toBe(true);
    minimize(true);
    expect(pressed.has('Ctrl+Enter')).toBe(false);
    minimize(false);
    expect(pressed.has('Ctrl+Enter')).toBe(true);
});

it('in a call all hotkeys stay while the window is hidden, and none comes back while a combination is recorded', () => {
    const { hotkeys, press, pressed } = setUp();
    press('Ctrl+\\');
    hotkeys.update();
    expect(pressed.size).toBe(16);
    hotkeys.setPaused(true);
    hotkeys.setLive(false);
    hotkeys.setLive(true);
    expect(pressed.size).toBe(0);
});

it('tells before a call that another program uses the keys of one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let isFree = false;
    const { hotkeys, taken, pressed } = setUp(keybind => isFree || keybind !== 'Ctrl+M', undefined, false);
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M']]));
    isFree = true;
    hotkeys.setLive(true);
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M'], []]));
    expect(pressed.has('Ctrl+M')).toBe(true);
});

it('keeps the other hotkeys when one cannot be registered', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const taken = setUp(keybind => keybind !== 'Ctrl+M');
    expect(taken.pressed.size).toBe(15);
    const invalid = setUp(keybind => {
        if (keybind === 'Ctrl+M') throw new TypeError('Invalid accelerator');
        return true;
    });
    expect(invalid.pressed.size).toBe(15);
    // Each at the start, and again when the call begins.
    expect(warn).toHaveBeenCalledTimes(4);
});

it('keys that the user has given to something else before the shortcut for an answer existed stay there', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { hotkeys, log, press, pressed } = setUp(keybind => !pressed.has(keybind));
    hotkeys.setKeybinds({ ...DEFAULT_KEYBINDS, emergencyErase: DEFAULT_KEYBINDS.answerNow });
    press(DEFAULT_KEYBINDS.answerNow);
    expect(log).toEqual(['page: emergencyErase']);
});

it('one press of emergency erase only asks for another one, which has to come within 5 seconds', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const { hotkeys, log, press, pressed } = setUp();
    press('Ctrl+Shift+E');
    now.mockReturnValue(6000);
    press('Ctrl+Shift+E');
    expect(log.splice(0)).toEqual(['page: emergencyErase', 'page: emergencyErase']);
    expect(pressed.size).toBe(16);
    // Other keys, or a change of the settings, do not count as an answer.
    press('Ctrl+M');
    hotkeys.setKeybinds(DEFAULT_KEYBINDS);
    now.mockReturnValue(10_999);
    press('Ctrl+Shift+E');
    expect(log).toEqual(['click-through', 'hide', 'erase']);
});

it('emergency erase hides the window first, then erases, then quits', async () => {
    const { log, press, pressed, erased } = setUp();
    press('Ctrl+Shift+E');
    log.length = 0;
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
    log.length = 0;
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
    expect(pressed.size).toBe(16);
});

it('nothing brings the hotkeys back after an emergency erase has begun', () => {
    const { hotkeys, press, pressed } = setUp();
    press('Ctrl+Shift+E');
    press('Ctrl+Shift+E');
    hotkeys.setKeybinds(DEFAULT_KEYBINDS);
    hotkeys.setPaused(true);
    hotkeys.setPaused(false);
    expect(pressed.size).toBe(0);
});

it('tells which keybinds are taken, and again after each change', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { hotkeys, taken } = setUp(keybind => keybind !== 'Ctrl+M');
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M']]));
    hotkeys.setPaused(true);
    hotkeys.setKeybinds({ ...DEFAULT_KEYBINDS, toggleClickThrough: 'Ctrl+K' });
    hotkeys.setPaused(false);
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M'], []]));
});

it('also tells the taken ones that register does not refuse, but not from a check that is out of date', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const checks: ((keybinds: string[]) => void)[] = [];
    const { hotkeys, taken } = setUp(
        keybind => keybind !== 'Ctrl+M',
        () => new Promise(resolve => checks.push(resolve)),
        false
    );
    hotkeys.setPaused(true);
    checks[0]!(['Ctrl+Up']);
    hotkeys.setPaused(false);
    checks[1]!(['Ctrl+[']);
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M', 'Ctrl+[']]));
});

it('tells the refused ones also when the check fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { taken } = setUp(
        keybind => keybind !== 'Ctrl+M',
        async () => Promise.reject(new Error('Gone'))
    );
    await vi.waitFor(() => expect(taken).toEqual([['Ctrl+M']]));
});
