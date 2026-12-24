// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Part } from '../../capture/screen.ts';
import { setPart } from '../../capture/screenshot.ts';
import { PartCard } from './PartCard.tsx';

vi.mock('../../capture/screenshot.ts');

const frame = () => screen.getByRole('application', { name: /^Part for screenshots/ });
const picture = () => frame().parentElement!;
const corner = () => frame().firstElementChild!;
/** What "Use this part" would take, in percent. */
function chosen() {
    fireEvent.click(screen.getByRole('button', { name: 'Use this part' }));
    const { x, y, width, height } = vi.mocked(setPart).mock.lastCall![0]!;
    return [x, y, width, height].map(value => Math.round(value * 100));
}
const show = (part: Part | null) =>
    render(<PartCard still={new Uint8Array([1])} part={part} button={{ current: null }} element={{ current: null }} />);

/** The picture is 500 x 200 and begins at 100, 50. */
const at = (x: number, y: number) => ({ clientX: 100 + x * 5, clientY: 50 + y * 2, button: 0, pointerId: 1 });
const drag = (from: Element, start: [number, number], ...way: Array<[number, number]>) =>
    act(async () => {
        fireEvent.pointerDown(from, at(...start));
        for (const point of way) fireEvent.pointerMove(from, at(...point));
        fireEvent.pointerUp(from);
    });

const middle = { x: 0.4, y: 0.4, width: 0.2, height: 0.2 };

beforeEach(() => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 50, width: 500, height: 200 } as DOMRect);
    Element.prototype.setPointerCapture = vi.fn();
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

it('begins with the part in use, and has the focus for the arrow keys', () => {
    show(middle);
    expect(chosen()).toEqual([40, 40, 20, 20]);
    expect(document.activeElement).toBe(frame());
});

it.each<[string, Array<[number, number]>, number[]]>([
    [
        'down to the right',
        [
            [10, 20],
            [30, 70],
        ],
        [10, 20, 20, 50],
    ],
    [
        'up to the left',
        [
            [30, 70],
            [10, 20],
        ],
        [10, 20, 20, 50],
    ],
    [
        'past the edge',
        [
            [80, 80],
            [150, 170],
        ],
        [80, 80, 20, 20],
    ],
])('draws a new part %s', async (_name, [start, end], expected) => {
    show(middle);
    await drag(picture(), start!, end!);
    expect(chosen()).toEqual(expected);
});

it('shows the still picture, and lets go of it afterwards', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const { unmount } = show(null);
    const { src } = screen.getByRole<HTMLImageElement>('img');
    expect(src).toMatch(/^blob:/);
    expect(revoke).not.toHaveBeenCalled();
    unmount();
    expect(revoke.mock.calls).toEqual([[src]]);
});

it('the keys work after a new part was drawn', async () => {
    show(middle);
    fireEvent.pointerDown(picture(), at(10, 10));
    // The browser does this for a press on something that takes no focus.
    frame().blur();
    fireEvent.pointerUp(picture());
    expect(document.activeElement).toBe(frame());
});

it('keeps the part when the picture is only clicked', async () => {
    show(middle);
    await drag(picture(), [10, 10], [11, 11]);
    expect(chosen()).toEqual([40, 40, 20, 20]);
});

it('moves the part, but not off the screen', async () => {
    show(middle);
    await drag(frame(), [50, 50], [60, 45]);
    expect(chosen()).toEqual([50, 35, 20, 20]);
    await drag(frame(), [55, 40], [200, -100]);
    expect(chosen()).toEqual([80, 0, 20, 20]);
});

it('changes the size at the corner, never to nothing and not past the edge', async () => {
    show(middle);
    await drag(corner(), [60, 60], [70, 90]);
    expect(chosen()).toEqual([40, 40, 30, 50]);
    await drag(corner(), [70, 90], [0, 0]);
    expect(chosen()).toEqual([40, 40, 5, 5]);
    await drag(corner(), [45, 45], [200, 200]);
    expect(chosen()).toEqual([40, 40, 60, 60]);
});

it('does nothing when the mouse only passes over it, or with the right button', async () => {
    show(middle);
    fireEvent.pointerMove(picture(), at(90, 90));
    fireEvent.pointerDown(picture(), { ...at(10, 10), button: 2 });
    fireEvent.pointerMove(picture(), at(90, 90));
    expect(chosen()).toEqual([40, 40, 20, 20]);
});

it('works with the arrow keys, and with Shift for the size', () => {
    show(middle);
    const press = (key: string, shiftKey = false) => fireEvent.keyDown(frame(), { key, shiftKey });
    press('ArrowLeft');
    press('ArrowDown');
    press('ArrowRight', true);
    press('ArrowUp', true);
    expect(chosen()).toEqual([39, 41, 21, 19]);
});
