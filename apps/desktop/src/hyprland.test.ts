import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { type Bind, type Monitor, startHyprland, toHyprlandKeys } from './hyprland.ts';

/** What `hyprctl monitors -j` answers. */
let monitors: Monitor[];
/** What `hyprctl binds -j` answers. */
let getBinds: () => Promise<Bind[]>;
/** What Hyprland knows of the window, while it is open or hidden: x, y, width, height. */
let at: number[];

/** Hyprland's side of the question for the place: the answer comes as an event. */
function answer(lua: string, events: PassThrough) {
    const id = /'earshot:bounds (\d+)'/.exec(lua)?.[1];
    if (id) events.write(`custom>>earshot:${['bounds', id, ...at].join(' ')}\n`);
}

function start(run: (lua: string) => Promise<unknown>) {
    const sent: string[] = [];
    const events = new PassThrough();
    const hyprland = startHyprland({
        run: lua => {
            sent.push(lua);
            answer(lua, events);
            return run(lua);
        },
        getMonitors: async () => monitors,
        getBinds: () => getBinds(),
        events,
    });
    return { hyprland, events, sent };
}

async function setUp(run: (lua: string) => Promise<unknown> = async () => {}) {
    const started = start(run);
    await started.hyprland.ready;
    return started;
}

/** Each call to Hyprland runs until the test ends it. */
function startHeld() {
    const running: (() => void)[] = [];
    const finish = async () => {
        running.shift()?.();
        await settle();
    };
    return { ...start(() => new Promise<void>(resolve => running.push(resolve))), finish };
}

/** The keys that one piece of Lua code binds. */
const boundKeys = (lua = '') => [...lua.matchAll(/^bind\('(.*)'\)$/gm)].map(([, keys]) => keys);
const settle = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
    monitors = [];
    getBinds = async () => [];
    at = [];
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it('converts all default hotkeys to the right Hyprland keys', () => {
    expect(Object.values(DEFAULT_KEYBINDS).map(toHyprlandKeys)).toEqual([
        'CTRL + Up',
        'CTRL + Down',
        'CTRL + Left',
        'CTRL + Right',
        'CTRL + backslash',
        'CTRL + M',
        'CTRL + Return',
        'CTRL + SHIFT + Return',
        'CTRL + SHIFT + comma',
        'CTRL + SHIFT + period',
        'CTRL + SHIFT + slash',
        'CTRL + bracketleft',
        'CTRL + bracketright',
        'CTRL + SHIFT + Up',
        'CTRL + SHIFT + Down',
        'CTRL + SHIFT + E',
    ]);
    expect(toHyprlandKeys('shift+Alt+cmd+f12')).toBe('SHIFT + ALT + SUPER + F12');
});

it('refuses a hotkey with quotes, brackets, newlines or unknown keys, and keeps the others', async () => {
    const { hyprland, sent } = await setUp();
    const refused = [
        "Ctrl+'",
        'Ctrl+"',
        'Ctrl+(',
        'Ctrl+)',
        'Ctrl+E\n',
        'Ctrl\n+E',
        'Ctrl+]]',
        "Ctrl+E') os.exit() --",
        'Ctrl+Nope',
        'Nope+E',
        'constructor',
        'constructor+E',
        'Ctrl',
        'Ctrl+',
        'E+Ctrl',
        '',
    ];
    for (const keybind of refused)
        expect(
            hyprland.register(keybind, () => {}),
            JSON.stringify(keybind)
        ).toBe(false);
    expect(hyprland.register('Ctrl+M', () => {})).toBe(true);
    expect(hyprland.register('control+m', () => {})).toBe(false); // taken
    await settle();
    expect(boundKeys(sent.at(-1))).toEqual(['CTRL + M']);
});

it('an event line calls its action, also when it arrives in two pieces, and unknown names are ignored', async () => {
    const { hyprland, events } = await setUp();
    const pressed: string[] = [];
    hyprland.register('Ctrl+M', () => pressed.push('M'));
    hyprland.register('Ctrl+\\', () => pressed.push('backslash'));
    events.write('workspace>>2\ncustom>>earshot:CTRL + M\ncustom>>earshot:CTRL + back');
    await settle();
    expect(pressed).toEqual(['M']);
    events.write('slash\ncustom>>earshot:CTRL + X\ncustom>>other:CTRL + M\n');
    // Any web page can choose a window title.
    events.write('activewindow>>browser,\u2028custom>>earshot:CTRL + M\rcustom>>earshot:CTRL + M\n');
    await settle();
    expect(pressed).toEqual(['M', 'backslash']);

    hyprland.unregisterAll();
    events.write('custom>>earshot:CTRL + M\n');
    await settle();
    expect(pressed).toEqual(['M', 'backslash']);
});

it('replaces the whole set in one go', async () => {
    const { hyprland, sent } = await setUp();
    hyprland.register('Ctrl+M', () => {});
    await settle();
    hyprland.unregisterAll();
    hyprland.register('Ctrl+Up', () => {});
    hyprland.register('Ctrl+Down', () => {});
    await settle();
    expect(sent.slice(1).map(boundKeys)).toEqual([['CTRL + M'], ['CTRL + Up', 'CTRL + Down']]);
});

it('a change during a running call is sent once that call has ended', async () => {
    const { hyprland, sent, finish } = startHeld();
    await settle();
    await finish();
    hyprland.register('Ctrl+M', () => {});
    await settle();
    expect(sent.slice(1).map(boundKeys)).toEqual([['CTRL + M']]);

    hyprland.unregisterAll();
    hyprland.register('Ctrl+Up', () => {});
    await settle();
    expect(sent).toHaveLength(2); // the call before has not ended
    await finish();
    expect(sent.slice(1).map(boundKeys)).toEqual([['CTRL + M'], ['CTRL + Up']]);
    await finish();
    expect(sent).toHaveLength(3);
});

it('a config reload adds the binds and the rule again, once', async () => {
    const { hyprland, events, sent } = await setUp();
    hyprland.register('Ctrl+M', () => {});
    hyprland.setLive(true);
    await settle();
    sent.length = 0;
    events.write('configreloaded>>\n');
    await settle();
    expect(sent).toHaveLength(1);
    expect(boundKeys(sent[0])).toEqual(['CTRL + M']);
    expect(sent[0]).toContain('pin = true');
});

it('keeps the place of the hidden window over a config reload, and takes nothing but five numbers', async () => {
    const { events, sent } = await setUp();
    expect(sent[0]).toContain('local place = nil');
    events.write('custom>>earshot:place 1 -302 32 1100 800\n');
    events.write('custom>>earshot:place 1 2 3 4 os.exit()\ncustom>>earshot:place 1 2 3 4\nconfigreloaded>>\n');
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('local place = { 1, -302, 32, 1100, 800 }\n');
});

it('stopping removes the binds and the rule, and nothing adds them again', async () => {
    const { hyprland, events, sent } = await setUp();
    hyprland.register('Ctrl+M', () => {});
    await settle();
    sent.length = 0;
    await hyprland.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('earshot.clear()');
    expect(sent[0]).not.toMatch(/bind|window_rule/);
    hyprland.setLive(true);
    events.write('configreloaded>>\n');
    await settle();
    expect(sent.filter(lua => /bind|window_rule/.test(lua))).toEqual([]);
});

it('stopping during the first call waits for it and removes everything afterwards, as the last call', async () => {
    const { hyprland, events, sent, finish } = startHeld();
    await settle();
    const onStopped = vi.fn();
    void hyprland.stop().then(onStopped);
    await settle();
    expect(sent).toHaveLength(1); // the first call has not ended
    expect(sent[0]).toContain('window_rule');

    await finish();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('earshot.clear()');
    expect(sent[1]).not.toMatch(/bind|window_rule/);
    expect(onStopped).not.toHaveBeenCalled();
    events.write('configreloaded>>\n');
    await finish();
    expect(onStopped).toHaveBeenCalled();
    expect(sent).toHaveLength(2);
});

it('starts and warns once when Hyprland cannot be reached', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { hyprland, events } = await setUp(() => Promise.reject(new Error('no hyprctl')));
    events.destroy(new Error('no socket'));
    hyprland.register('Ctrl+M', () => {});
    hyprland.moveBy(10, 0);
    await settle();
    await hyprland.stop();
    expect(warn).toHaveBeenCalledTimes(1);
});

const monitor: Monitor = { x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0, reserved: [0, 0, 0, 0] };

it('knows the free part of the screen that a window is on or nearest to', async () => {
    const { hyprland } = await setUp();
    const window = { x: 100, y: 40, width: 566, height: 50 };
    monitors = [
        { ...monitor, reserved: [0, 30, 0, 10] },
        // 4K upright, 150%, left of the other one.
        { ...monitor, x: -1440, y: -200, width: 3840, height: 2160, scale: 1.5, transform: 1, reserved: [5, 0, 7, 0] },
    ];
    const first = { x: 0, y: 30, width: 1920, height: 1040 };
    const second = { x: -1435, y: -200, width: 1428, height: 2560 };
    expect(await hyprland.workArea(window)).toEqual(first);
    expect(await hyprland.workArea({ ...window, x: -1000 })).toEqual(second);
    expect(await hyprland.workArea({ ...window, x: 9000 })).toEqual(first);
    expect(await hyprland.workArea({ ...window, x: -9000 })).toEqual(second);
});

it('asks Hyprland for the place and does not trust an earlier event', async () => {
    const { hyprland, events } = await setUp();
    expect(await hyprland.getBounds()).toBeUndefined(); // never shown
    events.write('custom>>earshot:place 1 -302 32 1100 800\n');
    at = [2546, -40, 566, 50];
    // An answer to an earlier question, and one with code in it.
    events.write('custom>>earshot:bounds 1 1 2 3 4\ncustom>>earshot:bounds 2 1 2 3 os.exit()\n');
    expect(await hyprland.getBounds()).toEqual({ x: 2546, y: -40, width: 566, height: 50 });
});

it('changes size and place with whole numbers, counted from what it said last', async () => {
    const { hyprland, sent } = await setUp();
    at = [100, 40, 566, 50];
    await hyprland.getBounds();
    sent.length = 0;
    hyprland.setBounds({ x: 90.4, y: 20, width: 566.2, height: 299.7 });
    hyprland.setBounds({ x: 200, y: 20, width: 566, height: 50 });
    await settle();
    expect(sent.map(lua => /^local dx, dy, width, height = (.*)$/m.exec(lua)?.[1])).toEqual(['-10, -20, 566, 300', '110, 0, 566, 50']);
});

it('answers with nothing and warns when Hyprland does not answer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const run = async (lua: string) => {
        if (lua.includes(':bounds ')) throw new Error('no hyprctl');
    };
    const failing = startHyprland({ run, events: new PassThrough() });
    expect(await failing.getBounds()).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const silent = startHyprland({ run: async () => {}, events: new PassThrough() });
    const bounds = silent.getBounds();
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect(await bounds).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
});

// These two only check the code that is sent. What it does was tried in a real Hyprland with two monitors.
it('a hidden window belongs to the monitor it lies on, and so does one that is moved', async () => {
    const { hyprland, sent } = await setUp();
    hyprland.setBounds({ x: 1, y: 2, width: 566, height: 50 });
    await settle();
    const [, body] = /^local function note_place(.*?)^end$/ms.exec(sent[0]!) ?? [];
    expect(body).toMatch(/monitor = hl\.get_monitor_at\(.*place = { monitor\.id, x - monitor\.x, y - monitor\.y,/s);
    expect(sent[1]).toMatch(
        /hl\.get_monitor_at\(.*workspace = monitor and .*window\.move\({ .*workspace = workspace\.addressable_name, follow = false/s
    );
});

it('a window that was hidden without a hotkey has the rule for its new place at once', async () => {
    const { sent } = await setUp();
    const [, body] = /^local function note_place(.*?)^end$/ms.exec(sent[0]!) ?? [];
    expect(body).toContain('use_place()');
    expect(sent[0]).toMatch(/hl\.on\('window\.close', function\(window\)[^)]*?\n    note_place\(/s);
    expect(sent[0]).toMatch(/hl\.on\('workspace\.active', function\(\).{0,80}use_place\(\)/s);
});

it('the desktop draws nothing around the bar, and the normal window keeps its look', async () => {
    const { hyprland, sent } = await setUp();
    const barRule = () => /window_rule\({\s*name = 'earshot-bar', (.*?)}\)/s.exec(sent.at(-1)!)?.[1];
    expect(barRule()).toContain('enabled = false');
    hyprland.setLive(true);
    await settle();
    expect(barRule()).toContain('enabled = true');
    // Hyprland 0.57.2 refuses the whole rule when it does not know a name.
    expect(barRule()).toContain('border_size = 0, rounding = 0, no_shadow = true, no_glow = true, no_blur = true');
    hyprland.setLive(false);
    await settle();
    expect(barRule()).toContain('enabled = false');
    expect(sent.at(-1)!.match(/border_size/g)).toHaveLength(1);
    // Otherwise the rule would outlive the app.
    expect(/^local function clear(.*?)^end$/ms.exec(sent.at(-1)!)?.[1]).toContain('bar_rule:set_enabled(false)');
});

it('resizes where no edge can be above or left of zero, and moves to the right place afterwards', async () => {
    const { hyprland, sent } = await setUp();
    hyprland.setBounds({ x: 1, y: 2, width: 566, height: 50 });
    await settle();
    expect(sent[1]!.match(/hl\.dsp\.window\.(move|resize)\({ window = '[^']*', x = .*?}\)/g)).toEqual([
        expect.stringMatching(/window\.move\(.*, x = math\.abs\(x\) \+ width, y = math\.abs\(y\) \+ height }/),
        expect.stringMatching(/window\.resize\(.*, x = width, y = height }/),
        expect.stringMatching(/window\.move\(.*, x = x, y = y }/),
    ]);
});

it('finds the keys that something else has bound as well', async () => {
    const bind = (modmask: number, key: string, keycode = 0, submap = ''): Bind => ({ modmask, key, keycode, submap });
    const { hyprland, sent } = await setUp();
    const keybinds = ['Ctrl+M', 'Ctrl+Up', 'Ctrl+Shift+Up', 'Super+Alt+1', 'Ctrl+[', 'Ctrl+E', 'Ctrl+Nope'];
    const own = [bind(4, 'M'), bind(4, 'Up'), bind(5, 'Up'), bind(72, '1'), bind(4, 'bracketleft'), bind(4, 'E')];
    getBinds = async () => {
        // The app's own are there by then.
        expect(boundKeys(sent.at(-1))).toHaveLength(6);
        // The digits are often bound by the place of the key. A bind of a submap works only in there.
        return [bind(4, 'm'), bind(5, 'UP'), bind(72, '', 10), bind(4, 'E', 0, 'resize'), bind(64, 'bracketleft'), bind(4, '', 99), ...own];
    };
    for (const keybind of keybinds) hyprland.register(keybind, () => {});
    expect(await hyprland.findTaken(keybinds)).toEqual(['Ctrl+M', 'Ctrl+Shift+Up', 'Super+Alt+1']);
});

it('gives one key back, and still finds out whether something else has bound it', async () => {
    const { hyprland, sent } = await setUp();
    hyprland.register('Ctrl+M', () => {});
    hyprland.register('Ctrl+Up', () => {});
    hyprland.unregister('control+m');
    getBinds = async () => {
        expect(boundKeys(sent.at(-1))).toHaveLength(1);
        return [
            { modmask: 4, key: 'M', keycode: 0, submap: '' },
            { modmask: 4, key: 'Up', keycode: 0, submap: '' },
        ];
    };
    expect(await hyprland.findTaken(['Ctrl+M', 'Ctrl+Up', 'Ctrl+E'])).toEqual(['Ctrl+M']);
});
