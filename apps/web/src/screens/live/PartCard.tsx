import { type KeyboardEvent, type PointerEvent, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import type { Part } from '../../capture/screen.ts';
import { closeStill, setPart } from '../../capture/screenshot.ts';

/** Of the width and of the height. */
const MIN_SIZE = 0.05;
const FIRST: Part = { x: 0.25, y: 0.1, width: 0.5, height: 0.8 };
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] };

const between = (min: number, value: number, max: number) => Math.max(min, Math.min(max, value));
const moved = (part: Part, x: number, y: number): Part => ({
    ...part,
    x: between(0, part.x + x, 1 - part.width),
    y: between(0, part.y + y, 1 - part.height),
});
const resized = (part: Part, x: number, y: number): Part => ({
    ...part,
    width: between(MIN_SIZE, part.width + x, 1 - part.x),
    height: between(MIN_SIZE, part.height + y, 1 - part.y),
});

interface Drag {
    readonly kind: 'draw' | 'move' | 'resize';
    readonly x: number;
    readonly y: number;
    /** The part before it. */
    readonly before: Part;
}

/** Here the user draws a frame around what screenshots show. */
export function PartCard({
    element,
    button,
    still,
    part,
}: {
    element: RefObject<HTMLDivElement | null>;
    /** Opened this, and gets the focus back. */
    button: RefObject<HTMLButtonElement | null>;
    still: Uint8Array<ArrayBuffer>;
    part: Part | null;
}) {
    const [chosen, setChosen] = useState(part ?? FIRST);
    const picture = useRef<HTMLDivElement>(null);
    const image = useRef<HTMLImageElement>(null);
    const frame = useRef<HTMLDivElement>(null);
    const drag = useRef<Drag>(null);

    useLayoutEffect(() => {
        const url = URL.createObjectURL(new Blob([still], { type: 'image/jpeg' }));
        image.current!.src = url;
        return () => URL.revokeObjectURL(url);
    }, [still]);
    useLayoutEffect(() => {
        const card = element.current!;
        frame.current!.focus();
        return () => {
            if (card.contains(document.activeElement)) button.current?.focus();
        };
    }, [element, button]);

    /** Where the mouse is on the picture, from 0 to 1. */
    function place({ clientX, clientY }: PointerEvent) {
        const { left, top, width, height } = picture.current!.getBoundingClientRect();
        return { x: between(0, (clientX - left) / width, 1), y: between(0, (clientY - top) / height, 1) };
    }
    const begin = (kind: Drag['kind']) => (event: PointerEvent) => {
        // The frame lies on the picture, and its corner on the frame.
        event.stopPropagation();
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { kind, ...place(event), before: chosen };
    };
    function onMove(event: PointerEvent) {
        if (!drag.current) return;
        const { kind, x, y, before } = drag.current;
        const now = place(event);
        if (kind === 'move') return setChosen(moved(before, now.x - x, now.y - y));
        if (kind === 'resize') return setChosen(resized(before, now.x - x, now.y - y));
        const drawn = { x: Math.min(x, now.x), y: Math.min(y, now.y), width: Math.abs(now.x - x), height: Math.abs(now.y - y) };
        // Too small to be meant, such as a click.
        setChosen(drawn.width < MIN_SIZE || drawn.height < MIN_SIZE ? before : drawn);
    }
    function end() {
        drag.current = null;
        // A press on the picture itself takes the focus away, and the keys with it.
        frame.current!.focus();
    }

    function onArrow(event: KeyboardEvent) {
        const arrow = ARROWS[event.key];
        if (!arrow) return;
        event.preventDefault();
        setChosen((event.shiftKey ? resized : moved)(chosen, ...arrow));
    }

    const percent = (value: number) => `${value * 100}%`;
    return (
        <div
            ref={element}
            className="shrink-0 rounded-[18px] bg-card p-4 inset-ring-1 inset-ring-input"
            onKeyDown={({ key }) => key === 'Escape' && closeStill()}
        >
            <h2 className="text-[17px] font-semibold">Which part should screenshots show?</h2>
            <p className="text-sm text-soft">Drag over it. It counts until the call or the sharing ends.</p>
            <div
                ref={picture}
                className="relative mx-auto my-3 w-fit cursor-crosshair touch-none overflow-hidden rounded-lg select-none"
                onPointerDown={begin('draw')}
                onPointerMove={onMove}
                onPointerUp={end}
                onPointerCancel={end}
            >
                {/* Limited by the screen and not by the window, whose height follows this one. */}
                <img ref={image} alt="Your shared screen" draggable={false} style={{ maxHeight: window.screen.availHeight * 0.35 }} />
                <div
                    ref={frame}
                    // Screen readers keep the arrow keys for themselves in a group.
                    role="application"
                    tabIndex={0}
                    aria-label="Part for screenshots. The arrow keys move it, with Shift they change its size."
                    className="absolute cursor-move border-2 border-ring shadow-[0_0_0_2000px_rgb(0_0_0/0.6)] focus-visible:outline-foreground"
                    style={{ left: percent(chosen.x), top: percent(chosen.y), width: percent(chosen.width), height: percent(chosen.height) }}
                    onPointerDown={begin('move')}
                    onKeyDown={onArrow}
                >
                    <span className="absolute -right-1.5 -bottom-1.5 size-3.5 cursor-nwse-resize rounded bg-ring" onPointerDown={begin('resize')} />
                </div>
            </div>
            <div className="flex gap-2">
                <Button onClick={() => setPart(chosen)}>Use this part</Button>
                <Button variant="secondary" onClick={() => setPart(null)}>
                    Whole screen
                </Button>
            </div>
        </div>
    );
}
