export const LIVE_WIDTH = 566;
export const BAR_HEIGHT = 50;
/** The window outside of a session. */
export const NORMAL = { width: 1000, height: 720, minWidth: 760, minHeight: 560 };
const FROM_RIGHT = 26;
const FROM_TOP = 22;
const MAX_PART = 0.8;

export interface Bounds {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

interface Surface {
    /** Undefined when nobody knows, for example while the window is minimized on Windows. */
    getBounds(): Promise<Bounds | undefined>;
    setBounds(bounds: Bounds): void;
    setMinimumSize(width: number, height: number): void;
    /** The free part of the screen that the bounds are on, or else of one near them. */
    workArea(bounds: Bounds): Promise<Bounds>;
}

const isOn = (bounds: Bounds, area: Bounds) =>
    bounds.x < area.x + area.width && bounds.x + bounds.width > area.x && bounds.y < area.y + area.height && bounds.y + bounds.height > area.y;

const isNear = (one: Bounds, other: Bounds) => (['x', 'y', 'width', 'height'] as const).every(side => Math.abs(one[side] - other[side]) <= 1);

const atTopRight = (area: Bounds): Bounds => ({
    x: area.x + area.width - FROM_RIGHT - LIVE_WIDTH,
    y: area.y + FROM_TOP,
    width: LIVE_WIDTH,
    height: BAR_HEIGHT,
});

function inTheMiddle({ width, height }: Bounds, area: Bounds): Bounds {
    const size = {
        width: Math.max(Math.min(width, area.width), NORMAL.minWidth),
        height: Math.max(Math.min(height, area.height), NORMAL.minHeight),
    };
    return {
        x: area.x + Math.max(Math.round((area.width - size.width) / 2), 0),
        y: area.y + Math.max(Math.round((area.height - size.height) / 2), 0),
        ...size,
    };
}

/** The size and place of the window: a normal window, and a bar as high as the page during a session. */
export function makeLayout(surface: Surface) {
    let isLive = false;
    let height = BAR_HEIGHT;
    /** The normal window from before the session. Undefined while it is not a bar. */
    let normal: Bounds | undefined;
    let lastBar: Bounds | undefined;
    /** When the bar had to move up to have room: its top before and after. */
    let raised: { readonly from: number; readonly to: number } | undefined;
    let told: Bounds | undefined;
    /** Where the window was before that. X11 still answers this until the change is done. */
    let left: Bounds | undefined;
    /** The last height that `apply` finished using while live. Undefined until then. */
    let appliedHeight: number | undefined;

    function put(bounds: Bounds, before: Bounds) {
        surface.setBounds(bounds);
        told = bounds;
        left = before;
    }

    const topOf = (bar: Bounds) => (raised?.to === bar.y ? raised.from : bar.y);
    const targetHeight = (value: number) => Math.max(Math.ceil(value), BAR_HEIGHT);

    async function apply() {
        next = undefined;
        const now = await surface.getBounds();
        if (!now) {
            appliedHeight = undefined;
            return;
        }
        // On a screen with 125% the window answers up to 1 px beside what it was told. With each new height it would creep on.
        const isThere = told !== undefined && isNear(now, told);
        if (isThere || !left || !isNear(now, left)) left = undefined;
        const bounds = told && (isThere || left) ? told : now;

        // The state changes only after the last question to the surface: that can fail, and a session can begin or end meanwhile.
        if (!isLive) {
            appliedHeight = undefined;
            if (!normal) return;
            const area = await surface.workArea(normal);
            // Its screen may be gone, and the window would be out of reach.
            const target = isOn(normal, area) ? normal : inTheMiddle(normal, await surface.workArea(bounds));
            if (isLive) return;
            surface.setMinimumSize(NORMAL.minWidth, NORMAL.minHeight);
            put(target, now);
            lastBar = { ...bounds, y: topOf(bounds), width: LIVE_WIDTH, height: BAR_HEIGHT };
            normal = undefined;
            raised = undefined;
            return;
        }

        const isStart = !normal;
        let bar = isStart && lastBar ? lastBar : bounds;
        let area = await surface.workArea(bar);
        if (isStart && !(lastBar && isOn(lastBar, area))) {
            if (lastBar) area = await surface.workArea(bounds);
            bar = atTopRight(area);
        }
        if (!isLive) return;
        const requested = targetHeight(height);
        const wanted = Math.min(requested, Math.floor(area.height * MAX_PART));
        const isRightHeight = wanted === bar.height;
        if (isRightHeight && !isStart) {
            appliedHeight = requested;
            return;
        }
        const from = topOf(bar);
        const y = isRightHeight ? from : Math.min(from, area.y + area.height - wanted);
        if (isStart) surface.setMinimumSize(LIVE_WIDTH, BAR_HEIGHT);
        put({ x: bar.x, y, width: LIVE_WIDTH, height: wanted }, now);
        raised = y === from ? undefined : { from, to: y };
        normal ??= bounds;
        appliedHeight = requested;
    }

    let last = Promise.resolve();
    let next: Promise<void> | undefined;
    /** Once for all changes made in one go, and not before the change under way has ended. */
    function update() {
        next ??= last = last.then(apply).catch(() => console.warn('Could not change the size of the window.'));
        return next;
    }

    return {
        setLive(value: boolean) {
            if (value && !isLive) {
                height = BAR_HEIGHT;
                appliedHeight = undefined;
            }
            if (!value) appliedHeight = undefined;
            isLive = value;
            return update();
        },
        /** How high the page is. Ignored without a session. */
        setHeight(value: number) {
            if (!isLive || !Number.isFinite(value) || value < 0) return;
            const requested = targetHeight(value);
            if (normal !== undefined && appliedHeight === requested && !next) return;
            height = value;
            appliedHeight = undefined;
            void update();
        },
        /** After the window was hidden: what changed meanwhile counts now. */
        onShow: () => void update(),
    };
}
