import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { Bounds } from './layout.ts';

const MODIFIERS = new Map([
    ['ctrl', 'CTRL'],
    ['control', 'CTRL'],
    ['commandorcontrol', 'CTRL'],
    ['cmdorctrl', 'CTRL'],
    ['shift', 'SHIFT'],
    ['alt', 'ALT'],
    ['super', 'SUPER'],
    ['meta', 'SUPER'],
    ['cmd', 'SUPER'],
    ['command', 'SUPER'],
]);

const KEYS = new Map([
    ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].map(key => [key.toLowerCase(), key] as const),
    ...Array.from({ length: 24 }, (_, index) => [`f${index + 1}`, `F${index + 1}`] as const),
    ['up', 'Up'],
    ['down', 'Down'],
    ['left', 'Left'],
    ['right', 'Right'],
    ['enter', 'Return'],
    ['return', 'Return'],
    ['space', 'space'],
    ['tab', 'Tab'],
    ['escape', 'Escape'],
    ['esc', 'Escape'],
    ['backspace', 'BackSpace'],
    ['delete', 'Delete'],
    ['insert', 'Insert'],
    ['home', 'Home'],
    ['end', 'End'],
    ['pageup', 'Page_Up'],
    ['pagedown', 'Page_Down'],
    ['\\', 'backslash'],
    ['[', 'bracketleft'],
    [']', 'bracketright'],
    [',', 'comma'],
    ['.', 'period'],
    ['/', 'slash'],
    [';', 'semicolon'],
    ['`', 'grave'],
    ['-', 'minus'],
    ['=', 'equal'],
]);

/**
 * `Ctrl+Shift+E` becomes `CTRL + SHIFT + E`, anything unknown becomes undefined.
 * The result goes into Lua code, so it is only ever put together from the names above.
 */
export function toHyprlandKeys(keybind: string) {
    const parts = keybind.toLowerCase().split('+');
    const key = KEYS.get(parts.pop() ?? '');
    const modifiers = parts.map(part => MODIFIERS.get(part));
    if (key === undefined || modifiers.includes(undefined)) return undefined;
    return [...modifiers, key].join(' + ');
}

const EVENT = 'earshot:';
const WINDOW = `pid:${process.pid}`;

// `earshot` is a Lua global. It outlives the app but not a config reload, which drops the binds as well.
const CLEAR = `if earshot and earshot.pid == ${process.pid} then earshot.clear() end`;

// shortcut: the first press after a crash is lost to the cleanup, clean up when the window closes if that gets in the way
function overlayCode(keys: Iterable<string>, isLive: boolean, isClickThrough: boolean, place: readonly number[] | undefined) {
    return `
local before = earshot
local noted = before and before.clear()
local match = { class = '^earshot$' }
-- no_anim: with animations on, a growing window would stay behind its page for a quarter of a second.
local rule = hl.window_rule({
    name = 'earshot', enabled = true, match = match,
    float = true, no_anim = true, pin = ${isLive}, no_focus = ${isClickThrough},
})
-- The window is larger than what the page shows of the bar and the card. A rule of its own: a value once set cannot be taken back.
local bar_rule = hl.window_rule({
    name = 'earshot-bar', enabled = ${isLive}, match = match,
    border_size = 0, rounding = 0, no_shadow = true, no_glow = true, no_blur = true,
})

-- Where the window was when it was hidden: monitor, position on it, size. Hyprland itself would put it in the middle.
local place = ${place ? `{ ${place.join(', ')} }` : 'nil'}
-- Hidden while this code was on its way here: the app has not heard of it yet.
if noted and before.pid == ${process.pid} then place = noted end
local place_rule
-- The workspace is the one on that monitor now. Only 'silent' leaves the focus on another monitor.
local function use_place()
    local monitor = place and (hl.get_monitor(place[1]) or hl.get_active_monitor())
    local workspace = monitor and monitor.active_workspace
    if not workspace then return end
    place_rule = hl.window_rule({
        name = 'earshot-place', enabled = true, match = match, no_initial_focus = true,
        workspace = workspace.addressable_name .. ' silent',
        move = { place[2], place[3] }, size = { place[4], place[5] },
    })
end
-- A window that was moved to another monitor still names the old one. The one it lies on counts.
local function note_place(x, y, width, height, old_monitor)
    local monitor = hl.get_monitor_at(x + width / 2, y + height / 2) or old_monitor
    place = { monitor.id, x - monitor.x, y - monitor.y, width, height }
    use_place()
    hl.dispatch(hl.dsp.event('${EVENT}place ' .. table.concat(place, ' ')))
end
local on_close = hl.on('window.close', function(window)
    -- Not floating: it was shown just after a config reload, before the rule was back.
    if window.pid ~= ${process.pid} or not window.monitor or not window.floating then return end
    note_place(window.at.x, window.at.y, window.size.x, window.size.y, window.monitor)
end)
-- A second start of the app shows the window without a hotkey, which would do this.
local on_workspace = hl.on('workspace.active', function()
    if not hl.get_window('${WINDOW}') then use_place() end
end)
-- The rule keeps the whole window on the screen, also when it was partly outside.
local on_open = hl.on('window.open', function(window)
    if window.pid ~= ${process.pid} or not place or not window.monitor or window.monitor.id ~= place[1] then return end
    local x, y = window.monitor.x + place[2], window.monitor.y + place[3]
    hl.dispatch(hl.dsp.window.move({ window = '${WINDOW}', x = x, y = y }))
end)

local binds = {}
local function clear()
    for _, bind in ipairs(binds) do bind:remove() end
    on_close:remove()
    on_open:remove()
    on_workspace:remove()
    rule:set_enabled(false)
    bar_rule:set_enabled(false)
    if place_rule then place_rule:set_enabled(false) end
    earshot = nil
    return place
end
-- For the hidden window: where it will be shown again.
local function get_bounds()
    local monitor = place and (hl.get_monitor(place[1]) or hl.get_active_monitor())
    if monitor then return monitor.x + place[2], monitor.y + place[3], place[4], place[5], monitor end
end
local function set_bounds(dx, dy, width, height)
    local x, y, _, _, monitor = get_bounds()
    if monitor then note_place(x + dx, y + dy, width, height, monitor) end
end
earshot = { pid = ${process.pid}, clear = clear, get_bounds = get_bounds, set_bounds = set_bounds }

-- The app's start time, or nil once it has ended. Another program may have its pid by then.
local function started()
    local file = io.open('/proc/${process.pid}/stat')
    if not file then return nil end
    local stat = file:read('a') or ''
    file:close()
    local state, time = stat:match('%) (%S) ' .. ('%S+ '):rep(18) .. '(%d+)')
    return state ~= 'Z' and time or nil
end
local start = started()
local function bind(keys)
    table.insert(binds, hl.bind(keys, function()
        -- After a crash the first press gives the keys back to the other programs.
        if not start or started() ~= start then clear() return end
        use_place()
        hl.dispatch(hl.dsp.event('${EVENT}' .. keys))
    end))
end
${Array.from(keys, key => `bind('${key}')`).join('\n')}
-- The app may be about to show the window.
use_place()

local window = hl.get_window('${WINDOW}')
if window and window.pinned ~= ${isLive} then
    hl.dispatch(hl.dsp.window.pin({ window = '${WINDOW}', action = '${isLive ? 'on' : 'off'}' }))
end`;
}

/** The answer comes as an event. It has no numbers when nobody knows. */
const questionCode = (id: number) => `
local window = hl.get_window('${WINDOW}')
local x, y, width, height
if window and window.mapped then
    x, y, width, height = window.at.x, window.at.y, window.size.x, window.size.y
elseif earshot then
    x, y, width, height = earshot.get_bounds()
end
local answer = x and ' ' .. table.concat({ x, y, width, height }, ' ') or ''
hl.dispatch(hl.dsp.event('${EVENT}bounds ${id}' .. answer))`;

/**
 * Moves by a distance, so that a move by the user in between is kept. Resizing alone would keep the middle in its place.
 * It would also make the window 1 px too large when an edge lands on half a pixel above or left of zero. So it is done further away.
 */
const boundsCode = (dx: number, dy: number, width: number, height: number) => `
local dx, dy, width, height = ${[dx, dy, width, height].map(Math.round).join(', ')}
local window = hl.get_window('${WINDOW}')
if window and window.mapped then
    local x, y = window.at.x + dx, window.at.y + dy
    -- Moving alone leaves it on the workspace of the old monitor.
    local monitor = hl.get_monitor_at(x + width / 2, y + height / 2)
    local workspace = monitor and window.monitor and monitor.id ~= window.monitor.id and monitor.active_workspace
    if workspace then
        hl.dispatch(hl.dsp.window.move({ window = '${WINDOW}', workspace = workspace.addressable_name, follow = false }))
    end
    hl.dispatch(hl.dsp.window.move({ window = '${WINDOW}', x = math.abs(x) + width, y = math.abs(y) + height }))
    hl.dispatch(hl.dsp.window.resize({ window = '${WINDOW}', x = width, y = height }))
    hl.dispatch(hl.dsp.window.move({ window = '${WINDOW}', x = x, y = y }))
elseif earshot then
    earshot.set_bounds(dx, dy, width, height)
end`;

/** What this file reads of `hyprctl monitors -j`. Width and height are in the pixels of the screen, everything else is scaled. */
export interface Monitor {
    x: number;
    y: number;
    width: number;
    height: number;
    scale: number;
    transform: number;
    reserved: [left: number, top: number, right: number, bottom: number];
}

/** What this file reads of `hyprctl binds -j`. */
export interface Bind {
    modmask: number;
    /** Empty when the key was named by its place on the keyboard, the keycode. */
    key: string;
    keycode: number;
    submap: string;
}

const MASKS = new Map([
    ['SHIFT', 1],
    ['CTRL', 4],
    ['ALT', 8],
    ['SUPER', 64],
]);
// shortcut: of the keycodes only the row of digits, add others when people bind them that way
const keyOf = ({ key, keycode }: Bind) => key || '1234567890'[keycode - 10];

async function ask(what: 'monitors' | 'binds') {
    const { stdout } = await promisify(execFile)('hyprctl', [what, '-j'], { timeout: 2000 });
    return JSON.parse(stdout);
}

export type Hyprland = ReturnType<typeof startHyprland>;

/** On Hyprland, Electron's global hotkeys, always on top, moving and resizing the window do nothing. This asks Hyprland itself. */
export function startHyprland({
    run = lua => promisify(execFile)('hyprctl', ['eval', lua], { timeout: 2000 }),
    getMonitors = (): Promise<Monitor[]> => ask('monitors'),
    getBinds = (): Promise<Bind[]> => ask('binds'),
    events = connect(`${process.env.XDG_RUNTIME_DIR}/hypr/${process.env.HYPRLAND_INSTANCE_SIGNATURE}/.socket2.sock`),
}: { run?(lua: string): Promise<unknown>; getMonitors?(): Promise<Monitor[]>; getBinds?(): Promise<Bind[]>; events?: Readable } = {}) {
    const callbacks = new Map<string, () => void>();
    let isLive = false;
    let isClickThrough = false;
    /** Where the window was when it was hidden: monitor, position on it, size. */
    let place: readonly number[] | undefined;
    let questions = 0;
    let onAnswer = (_id: number, _bounds: Bounds | undefined) => {};
    /** What the layout knows. */
    let known: Bounds = { x: 0, y: 0, width: 0, height: 0 };
    let isStopped = false;
    let hasWarned = false;

    function warn() {
        if (!hasWarned) console.warn('Could not reach Hyprland. Hotkeys and staying on top may not work.');
        hasWarned = true;
    }

    let last = Promise.resolve();
    let next: Promise<void> | undefined;
    /** Sends the whole state, once for all changes made in one go. */
    function sync() {
        next ??= last = last
            .then(() => {
                next = undefined;
                return run(isStopped ? CLEAR : overlayCode(callbacks.keys(), isLive, isClickThrough, place));
            })
            .then(() => {}, warn);
        return next;
    }

    let rest = '';
    events.setEncoding('utf8');
    events.on('error', warn);
    events.on('data', (chunk: string) => {
        // Not readline: it also splits at characters that a web page can put into its window title.
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
            if (line.startsWith('configreloaded>>')) void sync();
            if (!line.startsWith(`custom>>${EVENT}`)) continue;
            const event = line.slice(`custom>>${EVENT}`.length);
            // Any program can send this, and it goes into Lua code.
            if (/^place( -?\d+){5}$/.test(event)) place = event.split(' ').slice(1).map(Number);
            const answer = /^bounds (\d+)(?: (-?\d+) (-?\d+) (\d+) (\d+))?$/.exec(event);
            if (answer) {
                const [id, x, y, width, height] = answer.slice(1).map(Number);
                onAnswer(id!, answer[2] ? { x: x!, y: y!, width: width!, height: height! } : undefined);
            }
            callbacks.get(event)?.();
        }
    });

    return {
        /** Resolves when windows opened from now on follow the rules, or when Hyprland cannot be reached. */
        ready: sync(),
        /** Like Electron's globalShortcut.register. */
        register(keybind: string, callback: () => void) {
            const keys = toHyprlandKeys(keybind);
            if (keys === undefined || callbacks.has(keys)) return false;
            callbacks.set(keys, callback);
            void sync();
            return true;
        },
        unregister(keybind: string) {
            const keys = toHyprlandKeys(keybind);
            if (keys !== undefined && callbacks.delete(keys)) void sync();
        },
        /** Those that something else has bound. Hyprland then does both. */
        async findTaken(keybinds: string[]) {
            await last;
            const binds = await getBinds();
            return keybinds.filter(keybind => {
                const keys = toHyprlandKeys(keybind);
                const parts = keys?.split(' + ') ?? [];
                const key = parts.pop()?.toLowerCase();
                const modmask = parts.reduce((mask, part) => mask | MASKS.get(part)!, 0);
                const same = binds.filter(bind => !bind.submap && bind.modmask === modmask && keyOf(bind)?.toLowerCase() === key);
                const own = keys !== undefined && callbacks.has(keys) ? 1 : 0;
                return key !== undefined && same.length > own;
            });
        },
        unregisterAll() {
            callbacks.clear();
            void sync();
        },
        /** Pinned: on top of the other windows and on all workspaces. */
        setLive(value: boolean) {
            isLive = value;
            void sync();
        },
        setClickThrough(value: boolean) {
            isClickThrough = value;
            void sync();
        },
        /** While the window is hidden: where it will be shown again. Undefined before it was ever shown, or without an answer. */
        async getBounds() {
            await last;
            const id = ++questions;
            // Not the last event about the place: it may be on its way still.
            let timer: NodeJS.Timeout | undefined;
            const bounds = await new Promise<Bounds | undefined>((resolve, reject) => {
                timer = setTimeout(reject, 2000);
                onAnswer = (answered, bounds) => {
                    if (answered === id) resolve(bounds);
                };
                run(questionCode(id)).catch(reject);
            }).catch(warn);
            clearTimeout(timer);
            if (bounds) known = bounds;
            return bounds ?? undefined;
        },
        setBounds(bounds: Bounds) {
            const code = boundsCode(bounds.x - known.x, bounds.y - known.y, bounds.width, bounds.height);
            known = bounds;
            last = last.then(() => run(code)).then(() => {}, warn);
        },
        /** The minimum of the window is as small as the bar from the start, see window.ts. */
        setMinimumSize() {},
        async workArea(bounds: Bounds): Promise<Bounds> {
            const x = bounds.x + bounds.width / 2;
            const y = bounds.y + bounds.height / 2;
            const screens = (await getMonitors()).map(({ width, height, scale, transform, ...monitor }) => {
                // Odd: turned by 90 degrees.
                const [across, down] = transform % 2 ? [height, width] : [width, height];
                const right = monitor.x + Math.round(across / scale);
                const bottom = monitor.y + Math.round(down / scale);
                const distance = Math.hypot(Math.max(monitor.x - x, 0, x - right), Math.max(monitor.y - y, 0, y - bottom));
                return { ...monitor, right, bottom, distance };
            });
            const { reserved, ...nearest } = screens.reduce((one, other) => (other.distance < one.distance ? other : one));
            const left = nearest.x + reserved[0];
            const top = nearest.y + reserved[1];
            return { x: left, y: top, width: nearest.right - reserved[2] - left, height: nearest.bottom - reserved[3] - top };
        },
        moveBy(x: number, y: number) {
            run(`hl.dispatch(hl.dsp.window.move({ window = '${WINDOW}', x = ${x}, y = ${y}, relative = true }))`).catch(warn);
        },
        async stop() {
            isStopped = true;
            callbacks.clear();
            events.destroy();
            await sync();
        },
    };
}
