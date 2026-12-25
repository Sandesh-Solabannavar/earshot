import { DEFAULT_KEYBINDS, ERASE_AGAIN_MS, type HotkeyAction } from '@earshot/contracts';
import type { BrowserWindow, GlobalShortcut } from 'electron';

interface Actions {
    globalShortcut: Pick<GlobalShortcut, 'register' | 'unregister' | 'unregisterAll'> & {
        /** Where `register` also takes keys that something else uses: which of these are. */
        findTaken?(keybinds: string[]): Promise<string[]>;
    };
    /** Called after each change with the keybinds that something else uses. */
    onTaken(keybinds: string[]): void;
    window: Pick<BrowserWindow, 'isVisible' | 'isMinimized' | 'hide'>;
    show(): void;
    moveBy(x: number, y: number): void;
    moveStep(): number;
    toggleClickThrough(): void;
    /** The page decides what these mean on the current screen. */
    forward(action: HotkeyAction): void;
    eraseAll(): Promise<void>;
    quit(): void;
}

/** Works at any time. The others would only take their keys away from other programs. */
const ALWAYS: readonly HotkeyAction[] = ['toggleVisibility', 'emergencyErase'];

/** Registers the default hotkeys until the page sends others. */
export function startHotkeys({ globalShortcut, onTaken, window, show, moveBy, moveStep, toggleClickThrough, forward, eraseAll, quit }: Actions) {
    let keybinds = DEFAULT_KEYBINDS;
    let isLive = false;
    let isPaused = false;
    let isErasing = false;
    let lastErase = -Infinity;
    let updates = 0;
    const registered = new Set<HotkeyAction>();
    const refused = new Set<HotkeyAction>();

    const move = (x: number, y: number) => () => {
        if (window.isVisible()) moveBy(x * moveStep(), y * moveStep());
    };
    function isSecondErase() {
        const before = lastErase;
        lastErase = performance.now();
        return lastErase - before < ERASE_AGAIN_MS;
    }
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
            // No hotkey may show the window again or start a second erase.
            isErasing = true;
            window.hide();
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
        typeCode: () => forward('typeCode'),
    };
    const all = Object.keys(actions) as HotkeyAction[];

    /** Without a call, `nextStep` starts one from the window that shows it. */
    const isNeeded = (action: HotkeyAction) =>
        isLive || ALWAYS.includes(action) || (action === 'nextStep' && window.isVisible() && !window.isMinimized());

    function register(action: HotkeyAction) {
        let isRegistered = false;
        try {
            isRegistered = globalShortcut.register(keybinds[action], actions[action]);
        } catch {
            // Thrown for a keybind Electron cannot read.
        }
        (isRegistered ? registered : refused).add(action);
        if (!isRegistered) console.warn(`Could not register the hotkey ${keybinds[action]} for ${action}.`);
    }

    /** Leaves the hotkeys that stay alone: a new one would act again on a key that is still held. */
    function dropUnneeded() {
        for (const action of registered) {
            if (isNeeded(action)) continue;
            globalShortcut.unregister(keybinds[action]);
            registered.delete(action);
        }
    }

    async function tellTaken() {
        const turn = ++updates;
        const own = Array.from(refused, action => keybinds[action]);
        const taken = (await globalShortcut.findTaken?.(Object.values(keybinds)).catch(() => [])) ?? [];
        if (turn === updates) onTaken([...own, ...taken]);
    }

    function registerAll() {
        // An emergency erase has turned the hotkeys off for good.
        if (isErasing) return;
        updates++;
        globalShortcut.unregisterAll();
        registered.clear();
        if (isPaused) return;
        refused.clear();
        // Also those of a call, for a moment: the user should know before it that another program uses their keys.
        all.forEach(register);
        dropUnneeded();
        void tellTaken();
    }

    function update() {
        if (isErasing || isPaused) return;
        dropUnneeded();
        const missing = all.filter(action => isNeeded(action) && !registered.has(action));
        if (missing.length === 0) return;
        for (const action of missing) {
            refused.delete(action);
            register(action);
        }
        void tellTaken();
    }
    registerAll();

    return {
        setKeybinds(value: Record<HotkeyAction, string>) {
            keybinds = value;
            registerAll();
        },
        /** While the page records a combination, no hotkey may act on it or take the keys away. */
        setPaused(value: boolean) {
            if (value === isPaused) return;
            isPaused = value;
            registerAll();
        },
        setLive(value: boolean) {
            isLive = value;
            update();
        },
        /** The window was shown, hidden or minimized. */
        update,
    };
}
