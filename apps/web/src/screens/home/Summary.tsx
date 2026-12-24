import type { SessionRecord, Settings } from '@earshot/contracts';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { writeSummary } from '../../client.ts';
import { CopyAnswer, CopyButton } from '../../Copy.tsx';
import { Markdown } from '../../Markdown.tsx';
import { useStore } from '../../store.ts';
import { answererName } from '../../view.ts';

/** What the page knows of a summary beside its saved text. */
interface Writing {
    /** Undefined when it has ended. */
    readonly stop?: () => void;
    readonly error: string;
}

/** Writes summaries, also while another call is shown. All of them end with Home: a session needs the usage for itself. */
export function useSummaries(onWritten: (id: string, summary: string) => void) {
    const [writings, setWritings] = useState<Readonly<Record<string, Writing>>>({});
    const running = useRef(new Set<() => void>());
    useEffect(() => () => running.current.forEach(stop => stop()), []);

    async function write(id: string) {
        const { ended, stop } = writeSummary(id);
        running.current.add(stop);
        setWritings(others => ({ ...others, [id]: { stop, error: '' } }));
        const { summary, error } = await ended;
        running.current.delete(stop);
        if (summary) onWritten(id, summary);
        setWritings(others => ({ ...others, [id]: { error } }));
    }
    return { writings, write };
}

const HEADING = /^#{1,6} *\**(Summary|Next steps|Follow-up email)\**:? *$/im;

/** The parts that the prompt asks for. Nothing is left out: what comes before them belongs to the summary, and a part that comes twice is joined. */
export function splitSummary(text: string) {
    const [before = '', ...pieces] = text.split(HEADING);
    const join = (texts: readonly string[]) =>
        texts
            .map(text => text.trim())
            .filter(Boolean)
            .join('\n\n');
    const part = (name: string) => join(pieces.filter((_, index) => index % 2 === 1 && pieces[index - 1]!.toLowerCase() === name));
    const email = part('follow-up email');
    const [, subject = '', body = email] = /^\**Subject:\** *(.*)\n([^]*)$/i.exec(email) ?? [];
    return { summary: join([before, part('summary')]), nextSteps: part('next steps'), subject: subject.trim(), email: body.trim() };
}

const Part = ({ title, copy, children }: { title: string; copy: ReactNode; children: ReactNode }) => (
    <section className="border-t py-4 wrap-anywhere first:border-t-0">
        <div className="mb-1.5 flex items-center justify-between gap-2">
            <h3 className="text-[16.5px] leading-snug font-semibold">{title}</h3>
            {copy}
        </div>
        {children}
    </section>
);

/** With what the user has to fill in, such as [name], in colour. */
const EmailText = ({ text, className }: { text: string; className: string }) => (
    <p className={className}>
        {text.split(/(\[[^[\]\n]{1,40}\])/).map((piece, index) =>
            index % 2 === 0 ? (
                piece
            ) : (
                <mark key={index} className="rounded-[3px] bg-mark px-1 font-semibold text-mark-foreground">
                    {piece}
                </mark>
            )
        )}
    </p>
);

export function Summary({
    call,
    settings: { defaultModel, fallbackModel },
    writing,
    onWrite,
}: {
    call: SessionRecord;
    settings: Settings;
    writing: Writing | undefined;
    onWrite: () => void;
}) {
    const { providers } = useStore();
    const isExam = call.profile === 'exam';
    const { summary, nextSteps, subject, email } = splitSummary(call.summary ?? '');
    const stop = writing?.stop;
    const error = writing?.error;
    const isNew = !call.summary && !stop && !error;
    const name = answererName(providers, defaultModel.provider, defaultModel.model);
    const fallback = fallbackModel && answererName(providers, fallbackModel.provider, fallbackModel.model);

    if (call.conversationHistory.length + call.screenAnalysisHistory.length === 0 && !call.fullText)
        return <p className="py-4 text-soft">Nothing was saved here.</p>;
    return (
        <>
            {summary && (
                <Part title="Summary" copy={<CopyAnswer label="Copy the summary" text={summary} />}>
                    <div className="text-soft">
                        <Markdown text={summary} hasMarker={false} />
                    </div>
                </Part>
            )}
            {nextSteps && (
                <Part title="Next steps" copy={<CopyAnswer label="Copy the next steps" text={nextSteps} />}>
                    <div className="text-soft">
                        <Markdown text={nextSteps} hasMarker={false} />
                    </div>
                </Part>
            )}
            {email && (
                <Part title="Follow-up email" copy={<CopyButton label="Copy the email" getText={() => email} />}>
                    <div className="rounded-lg bg-well px-4 py-3">
                        {subject && (
                            <div className="mb-3 flex items-center justify-between gap-2 border-b pb-2">
                                <EmailText text={subject} className="font-semibold" />
                                <CopyButton label="Copy the subject" getText={() => subject} className="-mr-2" />
                            </div>
                        )}
                        <EmailText text={email} className="whitespace-pre-wrap" />
                    </div>
                </Part>
            )}
            <div className={isNew ? 'max-w-120 py-5' : 'flex flex-wrap items-center gap-x-4 gap-y-2 border-t py-4 first:border-t-0'}>
                <p role={error ? 'alert' : 'status'} className={error ? 'flex-1 basis-60 text-destructive' : 'flex-1 basis-60 text-soft'}>
                    {isNew
                        ? `Get a short summary${isExam ? '' : ', the next steps and a draft of your follow-up email'}.`
                        : stop
                          ? 'Writing. This can take a minute...'
                          : error ||
                            `Made from what Earshot heard and suggested. Check it before you use it${isExam ? '' : ', above all what you promised'}.`}
                </p>
                {/* The same button all the time, so that it keeps the focus. */}
                <Button
                    variant={isNew ? 'default' : 'secondary'}
                    className={isNew ? 'my-3.5' : ''}
                    // The second click of a double-click would stop it at once.
                    onClick={({ detail }) => detail < 2 && (stop ? stop() : onWrite())}
                >
                    {stop ? 'Stop' : error ? 'Try again' : !isNew ? 'Write again' : isExam ? 'Write summary' : 'Write summary and follow-up'}
                </Button>
                {isNew && (
                    <p className="text-sm text-muted-foreground">
                        Sends this call{call.fullText && ' with its full text'} to {name}
                        {fallback && `, or to ${fallback} when the usage has run out,`} and uses your subscription.
                    </p>
                )}
            </div>
        </>
    );
}
