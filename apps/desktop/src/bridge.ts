import type { HotkeyAction } from '@earshot/contracts';

export type UpdateAction = 'check' | 'download' | 'install';

export interface UpdateState {
    /** The version that runs. */
    readonly current: string;
    /** `off` when this copy of the app cannot replace itself. */
    readonly status: 'off' | 'idle' | 'checking' | 'newest' | 'available' | 'downloading' | 'downloaded' | 'installing';
    /** The new version, from `available` on. */
    readonly version: string | null;
    readonly percent: number;
    /** Why the last step failed, or empty. */
    readonly error: string;
}

/** What the page can ask of the desktop app, as `window.desktop`. */
export interface DesktopBridge {
    token: string;
    /** There a shared screen brings the sound of the computer with it, and the commands are for PowerShell. */
    isWindows: boolean;
    minimize(): void;
    hide(): void;
    quit(): void;
    /** While live, the window is a bar, always on top and on all workspaces. */
    setLive(isLive: boolean): void;
    /** Whether the window is in Alt+Tab and on the task bar, and calls offer it for sharing. Ignored outside Windows. */
    setListed(isListed: boolean): void;
    /** How high the page is during a session, in CSS pixels. Ignored otherwise. */
    setLiveHeight(height: number): void;
    setKeybinds(keybinds: Record<HotkeyAction, string>): void;
    /** Turns all hotkeys off while the page records a combination. They also come back when the page goes away. */
    pauseHotkeys(isPaused: boolean): void;
    /** Ignored unless https: */
    openExternal(url: string): void;
    /** Does nothing when it is not the turn of this step. The last one restarts the app. */
    update(action: UpdateAction): void;
    /** Called with the state at once, and after each change. */
    onUpdate(listener: (state: UpdateState) => void): () => void;
    /** Called at once and after each change with the keybinds that another program uses, as far as the system tells. */
    onTaken(listener: (keybinds: string[]) => void): () => void;
    onHotkey(listener: (action: HotkeyAction) => void): () => void;
    onClickThrough(listener: (isOn: boolean) => void): () => void;
}
