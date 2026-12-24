import type { SessionRecord } from '@earshot/contracts';
import { Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { CopyAnswer } from '../../Copy.tsx';
import { Markdown } from '../../Markdown.tsx';
import { useStore } from '../../store.ts';
import { answererName, dayLabel, formatLength, formatTime, profileName } from '../../view.ts';

interface Entry {
    readonly timestamp: number;
    readonly title: string;
    readonly answer: string;
}

function Entries({ entries, hasMarker }: { entries: ReadonlyArray<Entry>; hasMarker: boolean }) {
    if (entries.length === 0) return <p className="py-4 text-soft">Nothing was saved here.</p>;
    return entries.map(({ timestamp, title, answer }, index) => (
        <article key={index} className="grid grid-cols-[3.6rem_minmax(0,1fr)] border-t py-4 first:border-t-0">
            <p className="pt-0.5 text-sm text-muted-foreground tabular-nums">{formatTime(timestamp)}</p>
            <div className="wrap-anywhere">
                <div className="mb-1.5 flex items-start gap-2">
                    {title.trim() && <h3 className="flex-1 text-[16.5px] leading-snug font-semibold whitespace-pre-wrap">{title}</h3>}
                    <CopyAnswer text={answer} className="-my-1 ml-auto" />
                </div>
                <div className="text-soft">
                    <Markdown text={answer} hasMarker={hasMarker} />
                </div>
            </div>
        </article>
    ));
}

/** Everything in it comes from the database, so it is untrusted text. */
export function PastCall({
    call,
    hasMarker,
    isDeleting,
    onDelete,
}: {
    call: SessionRecord;
    hasMarker: boolean;
    /** This one or another. */
    isDeleting: boolean;
    onDelete: () => void;
}) {
    const { providers, error } = useStore();
    const [isAsking, setAsking] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const id = useId();
    const { createdAt, lastUpdated, profile, provider, model, fallback, conversationHistory, screenAnalysisHistory } = call;
    const facts = [
        `${dayLabel(createdAt, Date.now())} at ${formatTime(createdAt)}`,
        formatLength(lastUpdated - createdAt),
        // Versions before 0.0.1 saved none.
        provider && `answered by ${answererName(providers, provider, model ?? '')}`,
        fallback && `then ${answererName(providers, fallback.provider, fallback.model)}`,
    ];
    const answers = conversationHistory.map(({ timestamp, transcription, ai_response }) => ({
        timestamp,
        title: transcription,
        answer: ai_response,
    }));
    // The saved question is the long prompt that goes with every screenshot.
    const screenshots = screenAnalysisHistory.map(({ timestamp, response }) => ({ timestamp, title: 'Screenshot', answer: response }));

    function close() {
        setAsking(false);
        trigger.current!.focus();
    }

    return (
        <Tabs defaultValue="conversation" className="min-h-72 flex-1 gap-0">
            <div className="px-8.5 pb-2.5 wrap-anywhere max-md:px-6">
                <h2 className="text-[25px] leading-tight font-bold tracking-tight">{profileName(profile)}</h2>
                <p className="mt-1 text-muted-foreground">{facts.filter(Boolean).join(', ')}</p>
                {error && (
                    <p role="alert" className="mt-2 text-destructive">
                        {error}
                    </p>
                )}
            </div>
            <div className="mx-8.5 flex items-center justify-between gap-2 border-b max-md:mx-6">
                <TabsList variant="line" className="gap-5.5 px-0">
                    {(
                        [
                            ['conversation', 'Conversation'],
                            ['screenshots', `Screenshots, ${screenshots.length}`],
                        ] as const
                    ).map(([value, name]) => (
                        <TabsTrigger key={value} value={value} className="px-0 text-[15px] font-semibold">
                            {name}
                        </TabsTrigger>
                    ))}
                </TabsList>
                {/* Not `disabled`, which would take the focus away. */}
                <Button
                    ref={trigger}
                    variant="ghost"
                    size="sm"
                    className="-mr-2.5 text-[15px] text-muted-foreground aria-disabled:opacity-50"
                    aria-expanded={isAsking}
                    aria-disabled={isDeleting}
                    onClick={() => !isDeleting && setAsking(true)}
                >
                    <Trash2 />
                    Delete
                </Button>
            </div>
            {isAsking && (
                <div
                    role="alertdialog"
                    aria-label="Delete"
                    aria-describedby={id}
                    className="mx-8.5 flex flex-wrap items-center gap-x-4.5 gap-y-2 border-b py-3 max-md:mx-6"
                >
                    <p id={id} className="flex-1 basis-60">
                        This deletes the call with all its answers. It cannot be undone.
                    </p>
                    <div className="flex gap-2">
                        <Button variant="secondary" size="sm" autoFocus onClick={close}>
                            Keep
                        </Button>
                        <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => {
                                close();
                                onDelete();
                            }}
                        >
                            Yes, delete
                        </Button>
                    </div>
                </div>
            )}
            {(
                [
                    ['conversation', answers],
                    ['screenshots', screenshots],
                ] as const
            ).map(([value, entries]) => (
                <TabsContent
                    key={value}
                    value={value}
                    className="min-h-0 overflow-y-auto pr-8.5 pb-6 pl-8.5 focus-visible:-outline-offset-2 max-md:px-6"
                >
                    <Entries entries={entries} hasMarker={hasMarker} />
                </TabsContent>
            ))}
        </Tabs>
    );
}
