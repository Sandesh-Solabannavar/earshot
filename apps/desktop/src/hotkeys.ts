import { DEFAULT_KEYBINDS, type HotkeyAction } from '@earshot/contracts';
import type { BrowserWindow, GlobalShortcut } from 'electron';

interface Actions {
    globalShortcut: Pick<GlobalShortcut, 'register' | 'unregisterAll'>;
    window: Pick<BrowserWindow, 'isVisible' | 'hide'>;
    show(): void;
    moveBy(x: number, y: number): void;
    moveStep(): number;
    toggleClickThrough(): void;
    /** The page decides what these mean on the current screen. */
    forward(action: HotkeyAction): void;
    eraseAll(): Promise<void>;
    quit(): void;
}

function registerHotkeys(
    keybinds: Record<HotkeyAction, string>,
    { globalShortcut, window, show, moveBy, moveStep, toggleClickThrough, forward, eraseAll, quit }: Actions
) {
    const move = (x: number, y: number) => () => {
        if (window.isVisible()) moveBy(x * moveStep(), y * moveStep());
    };
    const actions: Record<HotkeyAction, () => void> = {
        moveUp: move(0, -1),
        moveDown: move(0, 1),
        moveLeft: move(-1, 0),
        moveRight: move(1, 0),
        toggleVisibility: () => (window.isVisible() ? window.hide() : show()),
        toggleClickThrough,
        nextStep: () => forward('nextStep'),
        previousResponse: () => forward('previousResponse'),
        nextResponse: () => forward('nextResponse'),
        scrollUp: () => forward('scrollUp'),
        scrollDown: () => forward('scrollDown'),
        emergencyErase: async () => {
            window.hide();
            // No hotkey may show the window again or start a second erase.
            globalShortcut.unregisterAll();
            try {
                await eraseAll();
            } catch {
                console.warn('Could not erase the data.');
            }
            quit();
        },
    };

    globalShortcut.unregisterAll();
    for (const action of Object.keys(actions) as HotkeyAction[]) {
        let isRegistered = false;
        try {
            isRegistered = globalShortcut.register(keybinds[action], actions[action]);
        } catch {
            // Thrown for a keybind Electron cannot read.
        }
        if (!isRegistered) console.warn(`Could not register the hotkey ${keybinds[action]} for ${action}.`);
    }
}

/** Registers the default hotkeys until the page sends others. */
export function startHotkeys(actions: Actions) {
    let keybinds = DEFAULT_KEYBINDS;
    let isPaused = false;
    let isErasing = false;

    function update() {
        // An emergency erase has turned the hotkeys off for good.
        if (isErasing) return;
        if (isPaused) return actions.globalShortcut.unregisterAll();
        registerHotkeys(keybinds, {
            ...actions,
            eraseAll() {
                isErasing = true;
                return actions.eraseAll();
            },
        });
    }
    update();

    return {
        setKeybinds(value: Record<HotkeyAction, string>) {
            keybinds = value;
            update();
        },
        /** While the page records a combination, no hotkey may act on it or take the keys away. */
        setPaused(value: boolean) {
            if (value === isPaused) return;
            isPaused = value;
            update();
        },
    };
}
