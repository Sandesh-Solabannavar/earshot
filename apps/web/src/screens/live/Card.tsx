import type { Answer, Settings } from '@earshot/contracts';
import { ChevronLeft, ChevronRight, History, ScanLine, TextAlignStart, X } from 'lucide-react';
import { type ReactNode, type RefObject, useLayoutEffect } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { CopyAnswer } from '../../Copy.tsx';
import { showKeys } from '../../keybind.ts';
import { Keys } from '../../Keys.tsx';
import { Markdown } from '../../Markdown.tsx';
import type { CardEvent } from '../../view.ts';

function AskButton({
    label,
    keybind,
    canAsk,
    onAsk,
    children,
}: {
    label: string;
    keybind: string;
    canAsk: boolean;
    onAsk: () => void;
    children: ReactNode;
}) {
    return (
        <Button
            variant="secondary"
            size="sm"
            className="max-w-full aria-disabled:opacity-50"
            aria-label={label}
            title={`${label} (${showKeys(keybind)})`}
            // Not `disabled`, which would take the focus away.
            aria-disabled={!canAsk}
            onClick={onAsk}
        >
            {children}
            <Keys keybind={keybind} className="gap-0.5 overflow-hidden" />
        </Button>
    );
}

export function Card({
    element,
    view,
    content,
    box,
    answer,
    index,
    count,
    problem,
    fontSize,
    hasMarker,
    keybinds,
    canAsk,
    onShorter,
    onRecap,
    text,
    onText,
    onSend,
    onChange,
}: {
    element: RefObject<HTMLDivElement | null>;
    view: RefObject<HTMLElement | null>;
    content: RefObject<HTMLDivElement | null>;
    box: RefObject<HTMLInputElement | null>;
    /** Undefined while there is none. */
    answer: Answer | undefined;
    index: number;
    count: number;
    problem: string;
    fontSize: number;
    hasMarker: boolean;
    keybinds: Settings['keybinds'];
    /** Not while an answer is on its way. */
    canAsk: boolean;
    onShorter: () => void;
    onRecap: () => void;
    text: string;
    onText: (text: string) => void;
    onSend: () => void;
    onChange: (event: CardEvent) => void;
}) {
    // A growing answer never moves what is being read. Another answer begins at its top.
    useLayoutEffect(() => {
        view.current?.scrollTo(0, 0);
    }, [view, answer?.id]);

    return (
        // Without overflow-hidden: Live measures what does not fit.
        <div ref={element} className="flex min-h-0 flex-col rounded-[18px] bg-card inset-ring-1 inset-ring-input">
            {problem && (
                <p role="alert" className="max-h-40 shrink-0 overflow-y-auto px-[22px] pt-4 pb-2 text-[17px] font-semibold wrap-anywhere">
                    {problem}
                </p>
            )}
            {answer && (
                <section
                    ref={view}
                    aria-label="Answer"
                    aria-busy={!answer.done}
                    tabIndex={0}
                    className="min-h-0 overflow-y-auto rounded-t-[18px] wrap-anywhere focus-visible:-outline-offset-2"
                    style={{ fontSize }}
                >
                    <div ref={content} className="px-[22px] pt-4 pb-4">
                        {/* Reversed, so that a long one shows its end: what was asked last. */}
                        <div className="mb-2 flex max-h-[4lh] flex-col-reverse overflow-y-auto text-[15px] text-soft">
                            {answer.kind === 'screen' ? (
                                <p className="flex items-center gap-2">
                                    <ScanLine aria-hidden className="size-[17px]" />
                                    Screenshot
                                </p>
                            ) : (
                                <p className="whitespace-pre-wrap">{answer.question}</p>
                            )}
                        </div>
                        <Markdown key={answer.id} text={answer.text} hasMarker={hasMarker} isGrowing={!answer.done} />
                    </div>
                </section>
            )}
            <div className="flex shrink-0 flex-wrap gap-2 px-[22px] pb-3.5 first:pt-3.5">
                {answer && (
                    <AskButton label="Make the answer shorter" keybind={keybinds.shorter} canAsk={canAsk} onAsk={onShorter}>
                        <TextAlignStart />
                        Shorter
                    </AskButton>
                )}
                <AskButton label="Recap of the call so far" keybind={keybinds.recap} canAsk={canAsk} onAsk={onRecap}>
                    <History />
                    Recap
                </AskButton>
            </div>
            <form
                className="flex shrink-0 items-center gap-1 p-2.5 border-t"
                onSubmit={event => {
                    event.preventDefault();
                    onSend();
                }}
            >
                <Input
                    ref={box}
                    className="mr-1.5 flex-1"
                    aria-label="Question"
                    placeholder="Type a question"
                    value={text}
                    onChange={({ target }) => onText(target.value)}
                    onKeyDown={({ key }) => key === 'Escape' && onChange('close')}
                />
                {answer && (
                    <>
                        <CopyAnswer key={answer.id} text={answer.text} />
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Previous answer"
                            title="Previous answer"
                            disabled={index <= 0}
                            onClick={() => onChange('previous')}
                        >
                            <ChevronLeft />
                        </Button>
                        <span className="shrink-0 text-sm tabular-nums">
                            {index + 1} of {count}
                        </span>
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Next answer"
                            title="Next answer"
                            disabled={index >= count - 1}
                            onClick={() => onChange('next')}
                        >
                            <ChevronRight />
                        </Button>
                    </>
                )}
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Close the answer"
                    title="Close the answer"
                    onClick={() => onChange('close')}
                >
                    <X />
                </Button>
            </form>
        </div>
    );
}
