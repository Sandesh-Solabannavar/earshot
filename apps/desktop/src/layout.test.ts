import { afterEach, expect, it, vi } from 'vitest';
import { BAR_HEIGHT, type Bounds, LIVE_WIDTH, makeLayout } from './layout.ts';

const FULL_HD: Bounds = { x: 0, y: 30, width: 1920, height: 1050 };
const LEFT_OF_IT: Bounds = { x: -1280, y: -200, width: 1280, height: 700 };
const NORMAL: Bounds = { x: 300, y: 100, width: 1100, height: 800 };
const BAR: Bounds = { x: 1920 - 26 - LIVE_WIDTH, y: 30 + 22, width: LIVE_WIDTH, height: BAR_HEIGHT };

const isInside = ({ x, y }: Bounds, area: Bounds) => x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;

function setUp({ screens = [FULL_HD], bounds = NORMAL }: { screens?: Bounds[]; bounds?: Bounds } = {}) {
    const window = { bounds, isKnown: true, screens, calls: [] as unknown[], reads: 0, questions: 0, failures: 0 };
    const layout = makeLayout({
        getBounds: async () => {
            window.reads++;
            return window.isKnown ? window.bounds : undefined;
        },
        setBounds(value) {
            window.bounds = value;
            window.calls.push(value);
        },
        setMinimumSize: (width, height) => void window.calls.push(['at least', width, height]),
        async workArea(bounds) {
            window.questions++;
            if (window.failures-- > 0) throw new Error('no answer');
            return window.screens.find(area => isInside(bounds, area)) ?? window.screens[0]!;
        },
    });
    return { layout, window };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

afterEach(() => void vi.restoreAllMocks());

it('a session makes the window a bar at the top right', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    // The smallest size first: the other way round the old one would hold the window back.
    expect(window.calls).toEqual([['at least', LIVE_WIDTH, BAR_HEIGHT], BAR]);
    expect([LIVE_WIDTH, BAR_HEIGHT]).toEqual([566, 50]);

    const other = setUp({ screens: [FULL_HD, LEFT_OF_IT], bounds: { ...NORMAL, x: -1000 } });
    await other.layout.setLive(true);
    expect(other.window.bounds).toEqual({ ...BAR, x: -26 - LIVE_WIDTH, y: -200 + 22 });
});

it('the end gives the old window back', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    layout.setHeight(400);
    await settle();
    window.calls.length = 0;
    await layout.setLive(false);
    expect(window.calls).toEqual([['at least', 760, 560], NORMAL]);
    await layout.setLive(false);
    expect(window.calls).toHaveLength(2);
});

it('the old window comes back within reach when its screen is gone', async () => {
    const { layout, window } = setUp({ screens: [FULL_HD, LEFT_OF_IT], bounds: { ...NORMAL, x: -1200, y: 0 } });
    await layout.setLive(true);
    window.screens = [FULL_HD];
    await layout.setLive(false);
    expect(window.bounds).toEqual({ x: 410, y: 155, width: 1100, height: 800 });
});

it('the old window is never larger than the free area, and its top never above it', async () => {
    const { layout, window } = setUp({ screens: [FULL_HD, LEFT_OF_IT], bounds: { x: -1280, y: -100, width: 1280, height: 1000 } });
    await layout.setLive(true);
    window.screens = [{ x: 0, y: 30, width: 1200, height: 770 }];
    await layout.setLive(false);
    expect(window.bounds).toEqual({ x: 0, y: 30, width: 1200, height: 770 });

    // Its smallest size is larger than the screen.
    const small = setUp({ screens: [FULL_HD, LEFT_OF_IT], bounds: { ...NORMAL, x: -1200, y: -100 } });
    await small.layout.setLive(true);
    small.window.screens = [{ x: 0, y: 30, width: 700, height: 500 }];
    await small.layout.setLive(false);
    expect(small.window.bounds).toEqual({ x: 0, y: 30, width: 760, height: 560 });
});

it('a start that fails changes nothing, and the next try starts again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layout, window } = setUp();
    window.failures = 1;
    await layout.setLive(true);
    expect(window.calls).toEqual([]);
    layout.setHeight(300);
    await settle();
    expect(window.bounds).toEqual({ ...BAR, height: 300 });
    await layout.setLive(false);
    expect(window.bounds).toEqual(NORMAL);
    expect(warn).toHaveBeenCalledTimes(1);
});

it('an end that fails is done when the window is shown again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layout, window } = setUp({ screens: [FULL_HD, LEFT_OF_IT], bounds: { ...NORMAL, x: -1200, y: 0 } });
    await layout.setLive(true);
    window.screens = [FULL_HD];
    window.bounds = { ...window.bounds, x: 700, y: 60 };
    window.failures = 1;
    await layout.setLive(false);
    layout.onShow();
    await settle();
    expect(window.bounds).toEqual({ x: 410, y: 155, width: 1100, height: 800 });
    await layout.setLive(true);
    expect(window.bounds).toEqual({ ...BAR, x: 700, y: 60 });
});

it('a start asks for the free area once, and moves the window once', async () => {
    const { layout, window } = setUp();
    void layout.setLive(true);
    layout.setHeight(300);
    await settle();
    expect(window.questions).toBe(1);
    expect(window.calls).toEqual([['at least', LIVE_WIDTH, BAR_HEIGHT], { ...BAR, height: 300 }]);
});

it('the next session begins where the bar was left', async () => {
    const { layout, window } = setUp({ screens: [FULL_HD, LEFT_OF_IT] });
    await layout.setLive(true);
    window.bounds = { ...window.bounds, x: -900, y: 40 };
    layout.setHeight(300);
    await settle();
    await layout.setLive(false);
    expect(window.bounds).toEqual(NORMAL);
    await layout.setLive(true);
    expect(window.bounds).toEqual({ ...BAR, x: -900, y: 40 });
});

it('a bar left on a screen that is gone comes back at the top right', async () => {
    const { layout, window } = setUp({ screens: [FULL_HD, LEFT_OF_IT] });
    await layout.setLive(true);
    window.bounds = { ...window.bounds, x: -900, y: 40 };
    await layout.setLive(false);
    window.screens = [FULL_HD];
    await layout.setLive(true);
    expect(window.bounds).toEqual(BAR);
});

it('a reload changes nothing', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    layout.setHeight(400);
    await settle();
    window.calls.length = 0;
    await layout.setLive(true);
    expect(window.calls).toEqual([]);
    await layout.setLive(false);
    expect(window.bounds).toEqual(NORMAL);
});

it('the height follows the page, within 80% of the screen', async () => {
    const { layout, window } = setUp();
    layout.setHeight(300);
    await settle();
    expect(window.calls).toEqual([]);

    await layout.setLive(true);
    const heightAfter = async (height: number) => {
        layout.setHeight(height);
        await settle();
        expect(window.bounds).toEqual({ ...BAR, height: window.bounds.height });
        return window.bounds.height;
    };
    expect(await heightAfter(123.2)).toBe(124);
    expect(await heightAfter(5000)).toBe(840);
    expect(await heightAfter(3)).toBe(BAR_HEIGHT);
});

it('a height from a hidden window counts when it is shown', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    window.isKnown = false;
    layout.setHeight(200);
    layout.setHeight(300);
    await settle();
    expect(window.bounds).toEqual(BAR);
    window.isKnown = true;
    layout.onShow();
    await settle();
    expect(window.bounds).toEqual({ ...BAR, height: 300 });

    window.isKnown = false;
    await layout.setLive(false);
    window.isKnown = true;
    layout.onShow();
    await settle();
    expect(window.bounds).toEqual(NORMAL);
});

it('growing at the bottom of the screen moves the window up', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    window.bounds = { ...window.bounds, x: 100, y: 1000 };
    layout.setHeight(400);
    await settle();
    expect(window.bounds).toEqual({ x: 100, y: 680, width: LIVE_WIDTH, height: 400 });
    // Back where the user put it, not where it had to go.
    layout.setHeight(BAR_HEIGHT);
    await settle();
    expect(window.bounds).toEqual({ ...BAR, x: 100, y: 1000 });

    layout.setHeight(400);
    await settle();
    await layout.setLive(false);
    await layout.setLive(true);
    expect(window.bounds).toEqual({ ...BAR, x: 100, y: 1000 });
});

it('NaN, Infinity and negative heights do nothing', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    layout.setHeight(300);
    await settle();
    window.calls.length = 0;
    for (const height of [NaN, Infinity, -Infinity, -1]) layout.setHeight(height);
    await settle();
    layout.onShow();
    await settle();
    expect(window.calls).toEqual([]);
});

it('a session that ends at once leaves the normal window', async () => {
    const { layout, window } = setUp();
    void layout.setLive(true);
    layout.setHeight(300);
    await layout.setLive(false);
    expect(window.bounds).toEqual(NORMAL);

    // The same while the start already waits for an answer: no bar for a moment.
    void layout.setLive(true);
    while (window.questions === 0) await Promise.resolve();
    await layout.setLive(false);
    expect(window.calls).toEqual([]);
});

it('a window that answers one pixel beside what it was told does not creep away', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    for (let height = 60; height <= 300; height += 10) {
        window.bounds = { ...window.bounds, x: window.bounds.x - 1, y: window.bounds.y - 1 };
        layout.setHeight(height);
        await settle();
    }
    expect(window.bounds).toEqual({ ...BAR, height: 300 });
});

it('an unchanged height asks the surface nothing', async () => {
    const { layout, window } = setUp();
    await layout.setLive(true);
    layout.setHeight(300);
    await settle();
    window.reads = 0;
    window.questions = 0;
    window.calls.length = 0;

    layout.setHeight(300);
    await settle();
    layout.setHeight(299.4);
    await settle();
    expect(window.reads).toBe(0);
    expect(window.questions).toBe(0);
    expect(window.calls).toEqual([]);

    layout.setHeight(301);
    await settle();
    expect(window.reads).toBe(1);
    expect(window.questions).toBe(1);
    expect(window.bounds).toEqual({ ...BAR, height: 301 });
});
