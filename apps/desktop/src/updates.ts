import type { UpdateAction, UpdateState } from './bridge.ts';

const START_DELAY_MS = 15_000;
const INTERVAL_MS = 60 * 60_000;

/** The part of electron-updater that is used. */
export interface Updater {
    checkForUpdates(): Promise<{ readonly isUpdateAvailable: boolean; readonly updateInfo: { readonly version: string } } | null>;
    /** Resolves to the paths of the files. */
    downloadUpdate(): Promise<string[]>;
    on(event: 'download-progress', listener: (progress: { readonly percent: number }) => void): unknown;
}

/** Looks for a new version by itself. Only the user downloads and installs it. */
export function startUpdates({
    updater,
    current,
    install,
    onChange,
}: {
    /** Missing in an app that cannot replace itself. */
    updater: Updater | undefined;
    current: string;
    /** Rejects when nothing was installed. Otherwise the app has to quit now. */
    install(file: string): Promise<void>;
    onChange(state: UpdateState): void;
}) {
    let state: UpdateState = { current, status: updater ? 'idle' : 'off', version: null, percent: 0, error: '' };
    let file: string | undefined;

    function set(change: Partial<UpdateState>) {
        state = { ...state, ...change };
        onChange(state);
    }

    const actions: Record<UpdateAction, (updater: Updater) => Promise<void>> = {
        async check(updater) {
            const { status } = state;
            if (status === 'checking' || status === 'downloading' || status === 'installing') return;
            // What was found stays on the screen meanwhile.
            const isFound = status === 'available' || status === 'downloaded';
            if (!isFound) set({ status: 'checking', error: '' });
            const result = await updater.checkForUpdates().catch(() => undefined);
            // The user has gone on with what was found.
            if (state.status !== (isFound ? status : 'checking')) return;
            const version = result?.isUpdateAvailable ? result.updateInfo.version : undefined;
            if (version !== undefined && version !== state.version) set({ status: 'available', version, error: '' });
            else if (!isFound) {
                if (result === undefined) set({ status: 'idle', error: 'Could not look for a new version. Check your internet connection.' });
                else set({ status: 'newest' });
            }
        },
        async download(updater) {
            if (state.status !== 'available') return;
            set({ status: 'downloading', percent: 0, error: '' });
            try {
                [file] = await updater.downloadUpdate();
                set({ status: 'downloaded' });
            } catch {
                set({ status: 'available', error: 'The download failed. Try again.' });
            }
        },
        async install() {
            if (state.status !== 'downloaded' || file === undefined) return;
            set({ status: 'installing', error: '' });
            try {
                await install(file);
            } catch {
                set({ status: 'downloaded', error: 'The new version was not installed. Try again.' });
            }
        },
    };

    async function run(action: UpdateAction) {
        if (updater) await actions[action](updater);
    }
    /** A moment later, when the app has started or the network is back. */
    function checkSoon() {
        if (updater) setTimeout(() => void run('check'), START_DELAY_MS);
    }

    updater?.on('download-progress', progress => {
        const percent = Math.floor(progress.percent);
        if (state.status === 'downloading' && percent !== state.percent) set({ percent });
    });
    checkSoon();
    if (updater) setInterval(() => void run('check'), INTERVAL_MS);

    return { getState: () => state, run, checkSoon };
}
