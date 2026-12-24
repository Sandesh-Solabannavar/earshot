import { DEFAULT_KEYBINDS, ERASE_AGAIN_MS, type HotkeyAction } from '@earshot/contracts';
import type { BrowserWindow, GlobalShortcut } from 'electron';

interface Actions {
    globalShortcut: Pick<GlobalShortcut, 'register' | 'unregisterAll'> & {
        /** Where `register` also takes keys that something else uses: which of these are. */
        findTaken?(keybinds: string[]): Promise<string[]>;
    };
    /** Called after each change with the keybinds that something else uses. */
    onTaken(keybinds: string[]): void;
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

/** Returns the keybinds that were refused. */
function registerHotkeys(
    keybinds: Record<HotkeyAction, string>,
    {
        globalShortcut,
        window,
        show,
        moveBy,
        moveStep,
        toggleClickThrough,
        forward,
        isSecondErase,
        eraseAll,
        quit,
    }: Omit<Actions, 'onTaken'> & { isSecondErase(): boolean }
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
            // The page asks for the second press.
            if (!isSecondErase()) return forward('emergencyErase');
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
        // The last ones: the user may have given their keys to another action before they existed, and the first one gets them.
        answerNow: () => forward('answerNow'),
        shorter: () => forward('shorter'),
        recap: () => forward('recap'),
    };

    globalShortcut.unregisterAll();
    const refused: string[] = [];
    for (const action of Object.keys(actions) as HotkeyAction[]) {
        let isRegistered = false;
        try {
            isRegistered = globalShortcut.register(keybinds[action], actions[action]);
        } catch {
            // Thrown for a keybind Electron cannot read.
        }
        if (isRegistered) continue;
        console.warn(`Could not register the hotkey ${keybinds[action]} for ${action}.`);
        refused.push(keybinds[action]);
    }
    return refused;
}

/** Registers the default hotkeys until the page sends others. */
export function startHotkeys(actions: Actions) {
    let keybinds = DEFAULT_KEYBINDS;
    let isPaused = false;
    let isErasing = false;
    let lastErase = -Infinity;
    let updates = 0;

    async function update() {
        // An emergency erase has turned the hotkeys off for good.
        if (isErasing) return;
        const turn = ++updates;
        if (isPaused) return actions.globalShortcut.unregisterAll();
        const refused = registerHotkeys(keybinds, {
            ...actions,
            isSecondErase() {
                const before = lastErase;
                lastErase = performance.now();
                return lastErase - before < ERASE_AGAIN_MS;
            },
            eraseAll() {
                isErasing = true;
                return actions.eraseAll();
            },
        });
        const taken = (await actions.globalShortcut.findTaken?.(Object.values(keybinds)).catch(() => [])) ?? [];
        if (turn === updates) actions.onTaken([...refused, ...taken]);
    }
    void update();

    return {
        setKeybinds(value: Record<HotkeyAction, string>) {
            keybinds = value;
            void update();
        },
        /** While the page records a combination, no hotkey may act on it or take the keys away. */
        setPaused(value: boolean) {
            if (value === isPaused) return;
            isPaused = value;
            void update();
        },
    };
}
