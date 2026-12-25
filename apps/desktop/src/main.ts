import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@earshot/contracts';
import * as Schema from 'effect/Schema';
import { app, globalShortcut, powerMonitor, screen, shell, utilityProcess } from 'electron';
import { startHotkeys } from './hotkeys.ts';
import { startHyprland } from './hyprland.ts';
import { makeLog } from './log.ts';
import { clearProfile, makeProfile } from './profile.ts';
import { startServer, type ForkFunction } from './server.ts';
import { startSpeech } from './speech.ts';
import { findUpdater } from './updater.ts';
import { startUpdates } from './updates.ts';
import { createWindow } from './window.ts';

const dist = join(app.getAppPath(), 'dist');
// Set by scripts/dev.mjs, together with PORT.
const devUrl = app.isPackaged ? undefined : process.env.DEV_URL;
const token = randomBytes(32).toString('hex');
// Otherwise Chromium makes an entry in the user's keyring, itself or through the desktop portal, for a store that holds nothing.
app.commandLine.appendSwitch('password-store', 'basic');
app.commandLine.appendSwitch('disable-features', 'DbusSecretPortal');
const isWindows = process.platform === 'win32';
if (isWindows) {
    // The installer gives it to the shortcuts, so that Windows sees them and the window as one app.
    app.setAppUserModelId('app.earshot');
    // Otherwise a window that opens behind a maximized one is never drawn, and ignores every click also when it is in front.
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}
// There the folder for temporary files belongs to the user alone.
const profile = makeProfile(isWindows ? tmpdir() : process.env.XDG_RUNTIME_DIR, tmpdir());
app.setPath('userData', profile);
const isKeybinds = Schema.is(Settings.fields.keybinds);

/** Of the last server that ended. */
let exitCode = 0;
const fork: ForkFunction = (port, onMessage, onExit) => {
    // Values from the user's shell must not open the socket to another origin or serve another folder.
    const { ALLOWED_ORIGIN, WEB_DIR, ...env } = process.env;
    const child = utilityProcess.fork(join(dist, 'server.cjs'), [], {
        serviceName: 'Earshot server',
        env: {
            ...env,
            TOKEN: token,
            ...(isWindows && { SANDBOX_PROGRAM: join(dist, 'sandbox.exe').replace('app.asar', 'app.asar.unpacked') }),
            ...(devUrl ? { ALLOWED_ORIGIN: new URL(devUrl).origin } : { PORT: String(port), WEB_DIR: join(dist, 'web') }),
        },
    });
    child.on('message', (message: unknown) => {
        const { type, id, isCpuOnly } = (message ?? {}) as { type?: unknown; id?: unknown; isCpuOnly?: unknown };
        if (type === 'speech') startSpeech(child, join(dist, 'speech.cjs'), id, isCpuOnly === true);
        else onMessage(message);
    });
    child.on('exit', code => {
        exitCode = code;
        onExit();
    });
    // child.kill() would not let us choose the signal.
    function kill(signal: 'SIGTERM' | 'SIGKILL') {
        // On Windows every signal ends it at once, before it has ended its session.
        if (isWindows && signal === 'SIGTERM') return child.postMessage({ type: 'stop' });
        // It has no pid until it has spawned.
        if (child.pid === undefined) return void child.once('spawn', () => kill(signal));
        try {
            process.kill(child.pid, signal);
        } catch {
            // It has ended already.
        }
    }
    return { postMessage: message => child.postMessage(message), kill };
};

async function start() {
    const hyprland = process.env.HYPRLAND_INSTANCE_SIGNATURE ? startHyprland() : undefined;
    const shortcuts = hyprland ?? globalShortcut;
    let server: ReturnType<typeof startServer> | undefined;
    let isQuitting = false;
    let hasStopped = false;
    let isUpdating = false;
    let isLive = false;
    let isErasing = false;
    const found = findUpdater();
    const log = makeLog(message => server?.post(message) ?? false);
    app.on('will-quit', event => {
        if (hasStopped) return;
        event.preventDefault();
        if (isQuitting) return;
        isQuitting = true;
        app.removeAllListeners('second-instance');
        shortcuts.unregisterAll();
        // Whatever fails here, no process without a window may stay.
        void Promise.allSettled([server?.stop(), hyprland?.stop()]).then(() => {
            hasStopped = true;
            if (isUpdating) found?.onQuit();
            app.quit();
        });
    });
    // Before the window opens, so that it floats from the beginning.
    await hyprland?.ready;
    if (isQuitting) return;

    const run = () =>
        startServer({
            fork,
            onReady: port => showPage(devUrl ?? `http://127.0.0.1:${port}`),
            onGone(willRestart) {
                log({ event: 'serverGone', code: exitCode, willRestart });
                if (!willRestart) showGone();
            },
            onErased: () => app.quit(),
        });
    const { window, isOwnFrame, showPage, showGone, setLive, setListed, setHeight, toggleClickThrough, show, minimize, moveBy } = createWindow({
        preload: join(dist, 'preload.cjs'),
        token,
        hyprland,
        onRestart() {
            server = run();
            log();
        },
    });
    server = run();
    log({ event: 'start', version: app.getVersion(), platform: process.platform, arch: process.arch });
    window.on('unresponsive', () => log({ event: 'pageFrozen' }));
    window.on('responsive', () => log({ event: 'pageBack' }));
    app.on('child-process-gone', (_event, { type, reason }) => {
        if (type === 'GPU' && reason !== 'clean-exit') log({ event: 'drawingGone', reason });
    });

    let taken: string[] = [];
    const hotkeys = startHotkeys({
        globalShortcut: shortcuts,
        window,
        show,
        moveBy,
        moveStep() {
            const { width, height } = screen.getPrimaryDisplay().workAreaSize;
            return Math.floor(Math.min(width, height) * 0.1);
        },
        toggleClickThrough,
        onTaken(keybinds) {
            taken = keybinds;
            if (!window.isDestroyed()) window.webContents.send('taken', taken);
        },
        forward: action => window.webContents.send('hotkey', action),
        async eraseAll() {
            // Nothing may show the window again.
            isErasing = true;
            app.removeAllListeners('second-instance');
            await server?.eraseAll();
        },
        quit: () => app.quit(),
    });
    // One by one: `on` has a type of its own for each event.
    window.on('show', hotkeys.update);
    window.on('hide', hotkeys.update);
    window.on('minimize', hotkeys.update);
    window.on('restore', hotkeys.update);
    const updates = startUpdates({
        updater: found?.updater,
        current: app.getVersion(),
        async install(file) {
            // A restart would cut off a call, or bring back an app that was told to end. Installing can take a while, so both can still begin.
            const mustStay = () => isLive || isErasing || isQuitting;
            if (!mustStay()) await found?.install(file);
            if (mustStay()) throw new Error('Not now.');
            isUpdating = true;
            app.quit();
        },
        onChange(state) {
            if (!window.isDestroyed()) window.webContents.send('update', state);
        },
    });
    powerMonitor.on('resume', updates.checkSoon);
    app.on('second-instance', () => {
        if (window.isMinimized()) window.restore();
        show();
    });
    // A page that is gone can no longer end its recording.
    window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
        if (isMainFrame && !isSameDocument) hotkeys.setPaused(false);
    });
    window.webContents.on('render-process-gone', (_event, { reason }) => {
        hotkeys.setPaused(false);
        if (reason !== 'clean-exit') log({ event: 'pageGone', reason });
    });

    function on(channel: string, handler: (value: unknown) => void) {
        window.webContents.ipc.on(channel, (event, value: unknown) => {
            if (isOwnFrame(event.senderFrame)) handler(value);
        });
    }
    on('minimize', minimize);
    on('hide', () => window.hide());
    on('quit', () => app.quit());
    on('setLive', value => {
        isLive = value === true;
        setLive(isLive);
        hotkeys.setLive(isLive);
    });
    on('setListed', isListed => setListed(isListed === true));
    on('setLiveHeight', height => {
        if (typeof height === 'number') setHeight(height);
    });
    on('setKeybinds', keybinds => {
        if (isKeybinds(keybinds)) hotkeys.setKeybinds(keybinds);
    });
    on('pauseHotkeys', isPaused => hotkeys.setPaused(isPaused === true));
    on('showTaken', () => window.webContents.send('taken', taken));
    on('showUpdate', () => window.webContents.send('update', updates.getState()));
    on('update', action => {
        if (action === 'check' || action === 'download' || action === 'install') void updates.run(action);
    });
    on('openExternal', url => {
        if (typeof url !== 'string' || !URL.canParse(url) || new URL(url).protocol !== 'https:') return;
        shell.openExternal(url).catch(() => console.warn('Could not open the link.'));
    });
}

// Two instances would share the hotkeys and the data.
if (app.requestSingleInstanceLock()) {
    // What Chromium wrote after the end of the last one, or what a crash left.
    clearProfile(profile);
    app.on('quit', () => clearProfile(profile));
    // Windows has no signal with which scripts/dev.mjs could end the app.
    if (isWindows && devUrl) process.once('disconnect', () => app.quit());
    void app.whenReady().then(start);
} else app.quit();
