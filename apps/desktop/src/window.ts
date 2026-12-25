import { BrowserWindow, desktopCapturer, powerSaveBlocker, screen, type WebFrameMain } from 'electron';
import type { Hyprland } from './hyprland.ts';
import { BAR_HEIGHT, LIVE_WIDTH, makeLayout, NORMAL } from './layout.ts';

const isWindows = process.platform === 'win32';
const RESTART_URL = 'https://restart.invalid/';

const GONE_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Earshot</title>
<style>
    body { margin: 0; padding: 32px; min-height: 100vh; box-sizing: border-box; background: #171717; color: #f5f5f5; font: 16px/1.5 system-ui, sans-serif; }
    a { display: inline-block; padding: 8px 16px; border-radius: 8px; background: #f5f5f5; color: #171717; text-decoration: none; }
</style>
<h1>The app stopped working</h1>
<p>Its server stopped twice, so it was not started again. The running session is lost. Saved answers are kept.</p>
<p><a href="${RESTART_URL}">Restart</a></p>
</html>`;

export function createWindow({
    preload,
    token,
    hyprland,
    onRestart,
}: {
    preload: string;
    token: string;
    hyprland: Hyprland | undefined;
    onRestart(): void;
}) {
    const window = new BrowserWindow({
        ...NORMAL,
        // There a smaller minimum would arrive after the new bounds, and Hyprland would undo those. So it never changes.
        // shortcut: the normal window can be shrunk by hand to 566x50 there, use a rule with min_size once that no longer moves the bar
        ...(hyprland && { minWidth: LIVE_WIDTH, minHeight: BAR_HEIGHT }),
        frame: false,
        transparent: true,
        hasShadow: false,
        backgroundColor: '#00000000',
        // Until `setListed`. Linux keeps its place on the task bar.
        skipTaskbar: isWindows,
        webPreferences: {
            preload,
            additionalArguments: [`--token=${token}`],
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
        },
    });
    window.setContentProtection(true);
    if (isWindows) {
        // Calls list the windows that can be shared, and leave out those without a title.
        window.on('page-title-updated', event => event.preventDefault());
        window.setTitle('');
    }

    /** Origin of the page from the server, or undefined while that page is not shown. */
    let origin: string | undefined;
    /** True while the error page is shown and Restart was not clicked yet. */
    let canRestart = false;
    let isClickThrough = false;
    /** Keeps the screen on. */
    let blocker: number | undefined;

    const isOwnPage = (url: string) => origin !== undefined && URL.canParse(url) && new URL(url).origin === origin;
    const isAllowed = (permission: string, url: string) =>
        ['media', 'display-capture', 'clipboard-sanitized-write'].includes(permission) && isOwnPage(url);

    const { webContents } = window;
    const isOwnFrame = (frame: WebFrameMain | null) => frame !== null && frame === webContents.mainFrame && isOwnPage(frame.url);

    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Also covers frames inside the page, which will-navigate does not.
    webContents.on('will-frame-navigate', event => {
        if (isOwnPage(event.url)) return;
        event.preventDefault();
        if (canRestart && event.url === RESTART_URL) {
            canRestart = false;
            onRestart();
        }
    });
    webContents.on('will-redirect', event => {
        if (!isOwnPage(event.url)) event.preventDefault();
    });
    /** When the page was loaded again after a crash. */
    let reloadedAt = -Infinity;
    // A call goes on without its page, so the user could neither see nor end it.
    webContents.on('render-process-gone', (_event, { reason }) => {
        // One that crashes at once again could do that for ever. Then `show` loads it.
        if (reason === 'clean-exit' || window.isDestroyed() || Date.now() - reloadedAt < 10_000) return;
        reloadedAt = Date.now();
        webContents.reload();
    });
    webContents.session.setPermissionRequestHandler((_contents, permission, callback, details) =>
        callback(isAllowed(permission, details.requestingUrl))
    );
    webContents.session.setPermissionCheckHandler((_contents, permission, requestingOrigin) => isAllowed(permission, requestingOrigin));
    webContents.session.setDisplayMediaRequestHandler(async ({ frame, audioRequested }, callback) => {
        if (!isOwnFrame(frame)) return callback(null);
        const screens = await desktopCapturer.getSources({ types: ['screen'] }).catch(() => []);
        // Linux asks the user. Windows gives all of them, and the call is most likely where the app is.
        const id = isWindows && !window.isDestroyed() ? String(screen.getDisplayMatching(window.getBounds()).id) : undefined;
        const video = screens.find(({ display_id }) => display_id === id) ?? screens[0];
        try {
            callback(video && isOwnFrame(frame) ? { video, ...(isWindows && audioRequested && { audio: 'loopback' }) } : null);
        } catch {
            // The page went away while the picker was open.
        }
    });

    // On native Wayland, Electron can neither read nor change the place.
    const layout = makeLayout(
        hyprland ?? {
            async getBounds() {
                if (window.isMinimized()) return undefined;
                return window.isMaximized() ? window.getNormalBounds() : window.getBounds();
            },
            setBounds(bounds) {
                if (window.isMaximized()) window.unmaximize();
                window.setBounds(bounds);
            },
            setMinimumSize: (width, height) => window.setMinimumSize(width, height),
            workArea: async bounds => screen.getDisplayMatching(bounds).workArea,
        }
    );
    window.on('restore', layout.onShow);

    function setClickThrough(isOn: boolean) {
        isClickThrough = isOn;
        // Electron's own way has no effect on native Wayland.
        if (hyprland) hyprland.setClickThrough(isOn);
        else window.setIgnoreMouseEvents(isOn);
        webContents.send('clickThrough', isOn);
    }

    function setLive(isLive: boolean) {
        // Who only listens touches neither mouse nor keyboard.
        if (isLive) blocker ??= powerSaveBlocker.start('prevent-display-sleep');
        else if (blocker !== undefined) {
            powerSaveBlocker.stop(blocker);
            blocker = undefined;
        }
        if (hyprland) hyprland.setLive(isLive);
        else {
            // Lower levels go right behind the task bar of Windows, and so behind every window once a full-screen one takes that off the top.
            window.setAlwaysOnTop(isLive, 'pop-up-menu');
            window.setVisibleOnAllWorkspaces(isLive);
            // On Windows a double click on the bar would lay the window over the whole call.
            window.setMaximizable(!isLive);
        }
        void layout.setLive(isLive);
        // Also when it stays on: a page that has loaded again does not know it yet.
        setClickThrough(isLive && isClickThrough);
    }

    return {
        window,
        /** True for the main frame while it shows the page from the server. */
        isOwnFrame,
        /** Does nothing when the page is already open: it reconnects by itself. */
        showPage(url: string) {
            if (isOwnPage(url)) return;
            const newOrigin = new URL(url).origin;
            origin = newOrigin;
            canRestart = false;
            window.loadURL(url).catch(() => {
                // The server stopped before the page was loaded. The next start loads it again.
                if (origin === newOrigin) origin = undefined;
            });
        },
        showGone() {
            origin = undefined;
            canRestart = true;
            setLive(false);
            // Fails only when another page or the end of the app cuts it short.
            window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(GONE_PAGE)}`).catch(() => {});
        },
        setLive,
        /** Ctrl+\ also finds the window when it is not listed. */
        setListed(isListed: boolean) {
            if (!isWindows) return;
            // Takes it out of Alt+Tab as well.
            window.setSkipTaskbar(!isListed);
            window.setTitle(isListed ? 'Earshot' : '');
        },
        setHeight: layout.setHeight,
        toggleClickThrough: () => setClickThrough(!isClickThrough),
        show() {
            // Hyprland tells every window that it is maximized. Electron would ask for that again and then never appear.
            if (hyprland) window.unmaximize();
            if (webContents.isCrashed()) webContents.reload();
            window.showInactive();
            layout.onShow();
        },
        minimize() {
            // Hyprland leaves the window where it is, but Electron would take it for minimized until it gets the focus again.
            if (!hyprland) window.minimize();
        },
        moveBy(x: number, y: number) {
            if (hyprland) return hyprland.moveBy(x, y);
            const [currentX, currentY] = window.getPosition();
            window.setPosition(currentX + x, currentY + y);
        },
    };
}
