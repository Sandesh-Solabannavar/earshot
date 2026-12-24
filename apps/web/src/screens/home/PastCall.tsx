import type { HeardLine, ProviderInfo, SearchHit, SessionRecord, Settings } from '@earshot/contracts';
import { Check, Copy, Trash2 } from 'lucide-react';
import { type ComponentProps, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { cn } from '@/utils/tailwind';
import { CopyAnswer, useCopy, withoutMarker } from '../../Copy.tsx';
import { Markdown } from '../../Markdown.tsx';
import { useStore } from '../../store.ts';
import { answererName, dayLabel, formatDate, formatLength, formatTime, profileName, wordPattern } from '../../view.ts';
import { Summary } from './Summary.tsx';

interface Entry {
    readonly timestamp: number;
    readonly title: string;
    readonly answer: string;
}

/** Colours the words in the questions and answers, without a change to the elements. The colour is in index.css. */
function highlight(root: Element, query: string) {
    const pattern = wordPattern(query);
    if (!pattern) return;
    const found = new Highlight();
    for (const element of root.querySelectorAll('[data-searched]')) {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        while (walker.nextNode()) nodes.push(walker.currentNode as Text);
        let index = 0;
        let before = 0;
        /** The node with this place of the whole text. It only goes forward. */
        const seek = (place: number) => {
            while (place > before + nodes[index]!.length) before += nodes[index++]!.length;
            return [nodes[index]!, place - before] as const;
        };
        // All nodes together: the colours of code cut "console.log" into three.
        for (const match of nodes
            .map(({ data }) => data)
            .join('')
            .matchAll(pattern)) {
            const range = new Range();
            range.setStart(...seek(match.index));
            range.setEnd(...seek(match.index + match[0].length));
            found.add(range);
        }
    }
    CSS.highlights.set('found', found);
    return () => void CSS.highlights.delete('found');
}

/** Begins at the element with the number `start`, and highlights the words of the search. */
function useFound(list: RefObject<HTMLElement | null>, query: string, start: number | undefined) {
    useLayoutEffect(() => {
        const entry = start === undefined ? undefined : list.current?.children[start];
        // Not scrollIntoView: that also moves what is around the panel.
        const panel = entry?.closest('[role=tabpanel]');
        if (entry && panel) panel.scrollTop += entry.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    }, [start]);
    useEffect(() => (list.current ? highlight(list.current, query) : undefined), [query]);
}

function Entries({
    entries,
    hasMarker,
    query,
    start,
}: {
    entries: ReadonlyArray<Entry>;
    hasMarker: boolean;
    query: string;
    /** The one to begin at. */
    start: number | undefined;
}) {
    const list = useRef<HTMLDivElement>(null);
    useFound(list, query, start);
    if (entries.length === 0) return <p className="py-4 text-soft">Nothing was saved here.</p>;
    return (
        <div ref={list}>
            {entries.map(({ timestamp, title, answer }, index) => (
                <article key={index} className="grid grid-cols-[3.6rem_minmax(0,1fr)] border-t py-4 first:border-t-0">
                    <p className="pt-0.5 text-sm text-muted-foreground tabular-nums">{formatTime(timestamp)}</p>
                    <div className="wrap-anywhere">
                        <div className="mb-1.5 flex items-start gap-2">
                            {title.trim() && (
                                <h3 data-searched className="flex-1 text-[16.5px] leading-snug font-semibold whitespace-pre-wrap">
                                    {title}
                                </h3>
                            )}
                            <CopyAnswer text={answer} className="-my-1 ml-auto" />
                        </div>
                        <div data-searched className="text-soft">
                            <Markdown text={answer} hasMarker={hasMarker} />
                        </div>
                    </div>
                </article>
            ))}
        </div>
    );
}

const speaker = ({ isOwn }: HeardLine) => (isOwn ? 'You' : 'The call');

function FullText({
    lines,
    getText,
    query,
    start,
}: {
    lines: ReadonlyArray<HeardLine>;
    getText: () => string;
    query: string;
    start: number | undefined;
}) {
    const list = useRef<HTMLDivElement>(null);
    useFound(list, query, start);
    return (
        <>
            <div className="flex items-center justify-between gap-3 pt-2.5 pb-1 text-sm text-muted-foreground">
                Everything Earshot heard
                <CopyTextButton label="Copy full text" getText={getText} className="-mr-2.5" />
            </div>
            <div ref={list}>
                {lines.map((line, index) => {
                    const isSame = lines[index - 1]?.isOwn === line.isOwn;
                    return (
                        <div key={index} className={cn('grid grid-cols-[3.6rem_minmax(0,1fr)]', isSame ? 'pt-1' : 'pt-3.5')}>
                            <p className={cn('text-sm text-muted-foreground tabular-nums', isSame && 'pt-0.5')}>{formatTime(line.timestamp)}</p>
                            <div className="wrap-anywhere">
                                {!isSame && (
                                    <p className={cn('text-sm font-semibold', line.isOwn ? 'text-ok' : 'text-muted-foreground')}>{speaker(line)}</p>
                                )}
                                <p data-searched className="whitespace-pre-wrap">
                                    {line.text}
                                </p>
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}

const hasAnswers = ({ conversationHistory, screenAnalysisHistory }: SessionRecord) => conversationHistory.length + screenAnalysisHistory.length > 0;

/** "Today at 09:00, 24 minutes, answered by Claude Sonnet 5.6" */
function describe(call: SessionRecord, day: string, providers: ReadonlyArray<ProviderInfo>) {
    const { createdAt, lastUpdated, provider, model, fallback } = call;
    const facts = [
        `${day} at ${formatTime(createdAt)}`,
        formatLength(lastUpdated - createdAt),
        // Versions before 0.0.1 saved none.
        provider && hasAnswers(call) && `answered by ${answererName(providers, provider, model ?? '')}`,
        fallback && hasAnswers(call) && `then ${answererName(providers, fallback.provider, fallback.model)}`,
    ];
    return facts.filter(Boolean).join(', ');
}

const titleText = (call: SessionRecord, providers: ReadonlyArray<ProviderInfo>) =>
    `${profileName(call.profile)}\n${describe(call, formatDate(call.createdAt), providers)}`;

/** The call as plain text for other programs. Without the notes: they are private, and the text is often for somebody else. */
function callText(call: SessionRecord, providers: ReadonlyArray<ProviderInfo>): string {
    const entries = [
        ...call.conversationHistory.map(({ timestamp, transcription, ai_response }) => {
            return { timestamp, title: transcription.trim() && `Question: ${transcription}`, answer: ai_response };
        }),
        ...call.screenAnalysisHistory.map(({ timestamp, response }) => ({ timestamp, title: 'Screenshot', answer: response })),
    ].toSorted((a, b) => a.timestamp - b.timestamp);
    return [
        titleText(call, providers),
        ...entries.map(({ timestamp, title, answer }) =>
            [formatTime(timestamp), title, answer && `Answer: ${withoutMarker(answer)}`].filter(Boolean).join('\n')
        ),
    ].join('\n\n');
}

const ACTION = 'text-[15px] text-muted-foreground';

function CopyTextButton({ label, getText, disabled, className }: { label: string; getText: () => string; disabled?: boolean; className?: string }) {
    const { copied, copy } = useCopy();
    return (
        <Button
            variant="ghost"
            size="sm"
            className={cn(ACTION, copied && (copied.worked ? 'text-ok hover:text-ok' : 'text-destructive hover:text-destructive'), className)}
            aria-live="polite"
            disabled={disabled}
            onClick={() => copy(getText())}
        >
            {copied?.worked ? <Check /> : <Copy />}
            {copied ? (copied.worked ? 'Copied' : 'Not copied') : label}
        </Button>
    );
}

const PANEL = 'min-h-0 overflow-y-auto pr-8.5 pb-6 pl-8.5 focus-visible:-outline-offset-2 max-md:px-6';

/** Everything in it comes from the database, so it is untrusted text. */
export function PastCall({
    call,
    place,
    query,
    settings,
    writing,
    onSummarize,
    isDeleting,
    onDelete,
}: {
    call: SessionRecord;
    /** Where to begin. Without one, at the top. */
    place: SearchHit | undefined;
    /** Its words are highlighted. */
    query: string;
    settings: Settings;
    /** Of its summary. */
    writing: ComponentProps<typeof Summary>['writing'];
    onSummarize: () => void;
    /** This one or another. */
    isDeleting: boolean;
    onDelete: () => void;
}) {
    const { providers, error } = useStore();
    const [isAsking, setAsking] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const id = useId();
    const { createdAt, profile, conversationHistory, screenAnalysisHistory, fullText } = call;
    const answers = conversationHistory.map(({ timestamp, transcription, ai_response }) => ({
        timestamp,
        title: transcription,
        answer: ai_response,
    }));
    // The saved question is the long prompt that goes with every screenshot.
    const screenshots = screenAnalysisHistory.map(({ timestamp, response }) => ({ timestamp, title: 'Screenshot', answer: response }));

    const first = place
        ? { question: 'conversation', screen: 'screenshots', heard: 'heard' }[place.kind]
        : fullText && !hasAnswers(call)
          ? 'heard'
          : 'conversation';

    function close() {
        setAsking(false);
        trigger.current!.focus();
    }

    return (
        <Tabs defaultValue={first} className="min-h-72 flex-1 gap-0">
            <div className="px-8.5 pb-2.5 wrap-anywhere max-md:px-6">
                <h2 className="text-[25px] leading-tight font-bold tracking-tight">{profileName(profile)}</h2>
                <p className="mt-1 text-muted-foreground">{describe(call, dayLabel(createdAt, Date.now()), providers)}</p>
                {error && (
                    <p role="alert" className="mt-2 text-destructive">
                        {error}
                    </p>
                )}
            </div>
            {/* In a small window the buttons go above the tabs, which stay on the line. */}
            <div className="mx-8.5 flex flex-wrap-reverse items-center gap-x-2 border-b max-md:mx-6">
                <TabsList variant="line" className="gap-5.5 px-0">
                    {(
                        [
                            ['conversation', 'Conversation'],
                            ...(fullText ? [['heard', 'Full text'] as const] : []),
                            ['screenshots', `Screenshots, ${screenshots.length}`],
                            ['summary', 'Summary'],
                        ] as const
                    ).map(([value, name]) => (
                        <TabsTrigger key={value} value={value} className="px-0 text-[15px] font-semibold">
                            {name}
                        </TabsTrigger>
                    ))}
                </TabsList>
                <div className="-mr-2.5 ml-auto flex">
                    <CopyTextButton label="Copy call" disabled={!hasAnswers(call)} getText={() => callText(call, providers)} />
                    {/* Not `disabled`, which would take the focus away. */}
                    <Button
                        ref={trigger}
                        variant="ghost"
                        size="sm"
                        className={cn(ACTION, 'aria-disabled:opacity-50')}
                        aria-expanded={isAsking}
                        aria-disabled={isDeleting}
                        onClick={() => !isDeleting && setAsking(true)}
                    >
                        <Trash2 />
                        Delete
                    </Button>
                </div>
            </div>
            {isAsking && (
                <div
                    role="alertdialog"
                    aria-label="Delete"
                    aria-describedby={id}
                    className="mx-8.5 flex flex-wrap items-center gap-x-4.5 gap-y-2 border-b py-3 max-md:mx-6"
                >
                    <p id={id} className="flex-1 basis-60">
                        This deletes the call with all its answers{fullText && ' and its full text'}. It cannot be undone.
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
                    ['conversation', answers, 'question'],
                    ['screenshots', screenshots, 'screen'],
                ] as const
            ).map(([value, entries, kind]) => (
                <TabsContent key={value} value={value} className={PANEL}>
                    <Entries entries={entries} hasMarker={settings.marker} query={query} start={place?.kind === kind ? place.position : undefined} />
                </TabsContent>
            ))}
            {fullText && (
                <TabsContent value="heard" className={PANEL}>
                    <FullText
                        lines={fullText}
                        getText={() =>
                            [
                                titleText(call, providers),
                                fullText.map(line => `${formatTime(line.timestamp)} ${speaker(line)}: ${line.text}`).join('\n'),
                            ].join('\n\n')
                        }
                        query={query}
                        start={place?.kind === 'heard' ? place.position : undefined}
                    />
                </TabsContent>
            )}
            <TabsContent value="summary" className={PANEL}>
                <Summary call={call} settings={settings} writing={writing} onWrite={onSummarize} />
            </TabsContent>
        </Tabs>
    );
}
