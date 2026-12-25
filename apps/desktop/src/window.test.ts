import { beforeEach, expect, it, vi } from 'vitest';
import { createWindow } from './window.ts';

const log: unknown[] = [];
/** What keeps the screen on, and the id with which that ends. */
const awake: unknown[] = [];
const AREA = { x: -1920, y: 0, width: 1920, height: 1040 };
const RIGHT_AREA = { x: 0, y: 0, width: 2560, height: 1400 };
const NORMAL = { x: -1500, y: 100, width: 1000, height: 720 };
let bounds = NORMAL;
let isMinimized = false;
let isMaximized = false;
/** X11 tells the new place only after a while. */
let isSlow = false;
const place = {
    getBounds: async () => bounds,
    setBounds: (value: typeof bounds) => void (bounds = value),
    workArea: async (value: typeof bounds) => (value.x < 0 ? AREA : RIGHT_AREA),
};
let onRestore = () => {};
let onTitle: ((event: { preventDefault(): void }) => void) | undefined;
let options: object;
let onGone: (event: null, details: { reason: string }) => void;
let isCrashed = false;
type Request = (contents: null, permission: string, callback: (isAllowed: boolean) => void, details: { requestingUrl: string }) => void;
type Check = (contents: null, permission: string, origin: string) => boolean;
let request: Request;
let check: Check;
type Share = (request: { frame: object; audioRequested: boolean }, callback: (streams: object | null) => void) => Promise<void>;
let share: Share;
const { FRAME, SCREENS } = vi.hoisted(() => ({
    FRAME: { url: 'http://127.0.0.1:1/' },
    SCREENS: [{ display_id: '2' }, { display_id: '1' }],
}));

vi.mock('electron', () => ({
    screen: { getDisplayMatching: (value: typeof bounds) => (value.x < 0 ? { id: 1, workArea: AREA } : { id: 2, workArea: RIGHT_AREA }) },
    desktopCapturer: { getSources: async () => SCREENS },
    powerSaveBlocker: { start: (type: string) => (awake.push(type), 7), stop: (id: number) => awake.push(id) },
    BrowserWindow: class {
        constructor(value: object) {
            options = value;
        }
        webContents = {
            setWindowOpenHandler() {},
            on(event: string, listener: typeof onGone) {
                if (event === 'render-process-gone') onGone = listener;
            },
            isCrashed: () => isCrashed,
            reload: () => ((isCrashed = false), log.push('reload')),
            mainFrame: FRAME,
            send: (...message: unknown[]) => log.push(message),
            session: {
                setPermissionRequestHandler: (handler: Request) => (request = handler),
                setPermissionCheckHandler: (handler: Check) => (check = handler),
                setDisplayMediaRequestHandler: (handler: Share) => (share = handler),
            },
        };
        on(event: string, listener: () => void) {
            if (event === 'restore') onRestore = listener;
            if (event === 'page-title-updated') onTitle = listener;
        }
        isMinimized = () => isMinimized;
        minimize = () => void (isMinimized = true);
        isMaximized = () => isMaximized;
        isDestroyed = () => false;
        unmaximize = () => void (isMaximized = false);
        getBounds = () => (isMaximized ? AREA : bounds);
        getNormalBounds = () => bounds;
        setBounds(value: typeof bounds) {
            if (isMaximized) return;
            if (isSlow) setTimeout(place.setBounds, 5, value);
            else place.setBounds(value);
        }
        setMinimumSize = (...size: number[]) => log.push(['at least', ...size]);
        setContentProtection() {}
        showInactive() {}
        loadURL = () => Promise.resolve();
        setAlwaysOnTop = (isOn: boolean, level: string) => log.push(['on top', isOn, level]);
        setSkipTaskbar = (isOff: boolean) => log.push(['off the task bar', isOff]);
        setTitle = (title: string) => log.push(['title', title]);
        setVisibleOnAllWorkspaces() {}
        setMaximizable = (isOn: boolean) => log.push(['can be maximized', isOn]);
        setIgnoreMouseEvents = (isOn: boolean) => log.push(['ignores the mouse', isOn]);
    },
}));

beforeEach(() => {
    log.length = 0;
    awake.length = 0;
    bounds = NORMAL;
    isMinimized = false;
    isMaximized = false;
    isSlow = false;
    isCrashed = false;
    onRestore = () => {};
    onTitle = undefined;
});

const hyprland = {
    ...place,
    setMinimumSize() {},
    setLive: (isLive: boolean) => log.push(['on top', isLive]),
    setClickThrough: (isOn: boolean) => log.push(['ignores the mouse', isOn]),
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const setUp = (isHyprland: boolean) =>
    createWindow({ preload: '', token: '', hyprland: isHyprland ? (hyprland as never) : undefined, onRestart() {} });

it.each([true, false])('the error page is not kept on top and can be clicked, Hyprland: %s', isHyprland => {
    const window = setUp(isHyprland);
    window.setLive(true);
    window.toggleClickThrough();
    log.length = 0;
    window.showGone();
    expect(log).toContainEqual(isHyprland ? ['on top', false] : ['on top', false, 'pop-up-menu']);
    expect(log).toContainEqual(['ignores the mouse', false]);
});

it('a page that loads again during a session gets to know that click-through is on', () => {
    const window = setUp(true);
    window.setLive(true);
    window.toggleClickThrough();
    log.length = 0;
    // The page reports it as soon as it has the state of the session.
    window.setLive(true);
    expect(log).toContainEqual(['clickThrough', true]);
    window.setLive(false);
    expect(log.at(-1)).toEqual(['clickThrough', false]);
    window.setLive(true);
    expect(log.at(-1)).toEqual(['clickThrough', false]);
});

it.each([true, false])('the error page gets the normal window back, Hyprland: %s', async isHyprland => {
    const window = setUp(isHyprland);
    window.setLive(true);
    window.setHeight(300);
    await settle();
    expect(bounds).toEqual({ x: -26 - 566, y: 22, width: 566, height: 300 });
    window.showGone();
    await settle();
    expect(bounds).toEqual(NORMAL);
    // On Hyprland a change of the smallest size would arrive after the new bounds.
    expect(log.filter(entry => Array.isArray(entry) && entry[0] === 'at least')).toEqual(
        isHyprland
            ? []
            : [
                  ['at least', 566, 50],
                  ['at least', 760, 560],
              ]
    );
    expect(options).toMatchObject(isHyprland ? { minWidth: 566, minHeight: 50 } : { minWidth: 760, minHeight: 560 });
});

it.each([true, false])('is minimized only where that takes the window away, Hyprland: %s', isHyprland => {
    setUp(isHyprland).minimize();
    expect(isMinimized).toBe(!isHyprland);
});

it('a session that begins while the window is minimized makes it a bar once it is back', async () => {
    const window = setUp(false);
    isMinimized = true;
    window.setLive(true);
    await settle();
    expect(bounds).toEqual(NORMAL);
    isMinimized = false;
    onRestore();
    await settle();
    expect(bounds.width).toBe(566);
});

it('the bar comes back on the other screen, also when the window tells its new place late', async () => {
    isSlow = true;
    const window = setUp(false);
    const wait = () => new Promise(resolve => setTimeout(resolve, 20));
    window.setLive(true);
    await wait();
    bounds = { ...bounds, x: 300, y: 500 };
    window.setLive(false);
    await wait();
    expect(bounds).toEqual(NORMAL);
    window.setLive(true);
    await wait();
    expect(bounds).toEqual({ x: 300, y: 500, width: 566, height: 50 });
});

it('a height that comes before the window tells its new place keeps the bar at the top right', async () => {
    isSlow = true;
    const window = setUp(false);
    window.setLive(true);
    await settle();
    expect(bounds).toEqual(NORMAL);
    window.setHeight(300);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(bounds).toEqual({ x: -26 - 566, y: 22, width: 566, height: 300 });
});

it('a session that begins maximized shows the bar, and its end gives back the window from before it was maximized', async () => {
    const window = setUp(false);
    isMaximized = true;
    window.setLive(true);
    await settle();
    expect([isMaximized, bounds]).toEqual([false, { x: -26 - 566, y: 22, width: 566, height: 50 }]);
    // A double click on the part that drags the window.
    isMaximized = true;
    window.setLive(false);
    await settle();
    expect([isMaximized, bounds]).toEqual([false, NORMAL]);
});

it('stays on top when a full-screen window takes the Windows task bar off the top', () => {
    setUp(false).setLive(true);
    // The levels below this one put the window right behind the task bar.
    expect(log).toContainEqual(['on top', true, 'pop-up-menu']);
});

it('is on the task bar on Windows, and offered by calls for sharing, only while it is told to be', () => {
    const isWindows = process.platform === 'win32';
    const listed = () => log.splice(0).filter(entry => Array.isArray(entry) && ['title', 'off the task bar'].includes(entry[0]));
    const window = setUp(false);
    expect((options as { skipTaskbar?: boolean }).skipTaskbar).toBe(isWindows);
    // Without a title, calls do not offer it.
    expect(listed()).toEqual(isWindows ? [['title', '']] : []);
    const preventDefault = vi.fn();
    onTitle?.({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(isWindows ? 1 : 0);
    for (const isListed of [true, false]) {
        window.setListed(isListed);
        const expected = [
            ['off the task bar', !isListed],
            ['title', isListed ? 'Earshot' : ''],
        ];
        expect(listed()).toEqual(isWindows ? expected : []);
    }
});

it('a double click on the bar cannot maximize it over the call, and the normal window can be maximized again', () => {
    const window = setUp(false);
    window.setLive(true);
    expect(log).toContainEqual(['can be maximized', false]);
    window.setLive(false);
    expect(log).toContainEqual(['can be maximized', true]);
});

it('the page may write to the clipboard and not read it', () => {
    const OWN = 'http://127.0.0.1:4000';
    setUp(false).showPage(OWN);
    const isAllowed = (permission: string, origin: string) => {
        let answer: boolean | undefined;
        request(null, permission, value => (answer = value), { requestingUrl: `${origin}/` });
        expect(check(null, permission, origin)).toBe(answer);
        return answer;
    };
    expect(isAllowed('clipboard-sanitized-write', OWN)).toBe(true);
    expect(isAllowed('clipboard-read', OWN)).toBe(false);
    expect(isAllowed('clipboard-sanitized-write', 'https://example.com')).toBe(false);
});

it('gives the page a screen, on Windows the one with the app and the sound of the computer if it asks for that', async () => {
    const isWindows = process.platform === 'win32';
    const window = setUp(false);
    window.showPage(FRAME.url);
    const given = async (audioRequested: boolean, frame = FRAME) => {
        let streams: object | null | undefined;
        await share({ frame, audioRequested }, value => (streams = value));
        return streams;
    };
    expect(await given(false)).toEqual({ video: SCREENS[isWindows ? 1 : 0] });
    bounds = { ...NORMAL, x: 100 };
    expect(await given(true)).toEqual({ video: SCREENS[0], ...(isWindows && { audio: 'loopback' }) });
    expect(await given(true, { url: FRAME.url })).toBe(null);
});

it.each([true, false])('keeps the screen on during a session, and not after it or on the error page, Hyprland: %s', isHyprland => {
    const window = setUp(isHyprland);
    window.setLive(false);
    expect(awake).toEqual([]);
    window.setLive(true);
    // A page that has loaded again says it a second time.
    window.setLive(true);
    expect(awake).toEqual(['prevent-display-sleep']);
    window.setLive(false);
    window.setLive(false);
    expect(awake).toEqual(['prevent-display-sleep', 7]);
    window.setLive(true);
    window.showGone();
    expect(awake).toEqual(['prevent-display-sleep', 7, 'prevent-display-sleep', 7]);
});

it('a page that crashes is loaded again, and one that crashes at once again only when the window is shown', () => {
    vi.useFakeTimers();
    try {
        const window = setUp(false);
        const reloads = () => log.splice(0).filter(entry => entry === 'reload').length;
        const crash = (reason: string) => {
            isCrashed = true;
            onGone(null, { reason });
            return reloads();
        };
        window.show();
        expect(reloads()).toBe(0);
        expect(crash('crashed')).toBe(1);
        vi.advanceTimersByTime(9_000);
        // Otherwise it could go on for ever.
        expect(crash('oom')).toBe(0);
        window.show();
        expect(reloads()).toBe(1);
        vi.advanceTimersByTime(11_000);
        expect(crash('killed')).toBe(1);
        vi.advanceTimersByTime(11_000);
        expect(crash('clean-exit')).toBe(0);
    } finally {
        vi.useRealTimers();
    }
});
