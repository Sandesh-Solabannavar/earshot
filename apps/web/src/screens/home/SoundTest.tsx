import { SOUND_TEST_SECONDS, type SoundTest as Progress, type TestedSource } from '@earshot/contracts';
import { Check, CircleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.tsx';
import { cn } from '@/utils/tailwind';
import { closeSound, openSound } from '../../capture/heard.ts';
import { testSound } from '../../client.ts';
import { getState, useStore } from '../../store.ts';

const BARS = 16;
/** Loudness is heard in decibels: -50 dB is no bar, and -10 dB is all of them. Speech counts from -40 dB. */
const barsOf = (loudness: number) => Math.round(((20 * Math.log10(loudness) + 50) / 40) * BARS);

const Level = ({ loudness }: { loudness: number }) => (
    <span aria-hidden className="flex gap-0.75">
        {Array.from({ length: BARS }, (_, index) => (
            <span key={index} className={cn('h-3.5 w-1 rounded-full', index < barsOf(loudness) ? 'bg-ok' : 'bg-secondary')} />
        ))}
    </span>
);

const withStop = (sentence: string) => sentence.replace(/\.?$/, '.');

function describeSource({ hasSound, text, error }: TestedSource, isOver: boolean, silence: string) {
    if (text) return `“${text}”`;
    if (error) return withStop(hasSound ? `Sound arrives, but ${error}` : error);
    if (hasSound) return isOver ? 'Sound arrives, but no words were understood.' : 'Sound arrives. Waiting for words...';
    return isOver ? `No sound came. ${silence}` : 'Nothing heard yet';
}

function Source({
    name,
    source,
    isOver,
    silence,
    onSettings,
}: {
    name: string;
    source: TestedSource;
    isOver: boolean;
    /** What to do when nothing was heard. */
    silence: string;
    onSettings: () => void;
}) {
    const { loudness, hasSound, text, error } = source;
    return (
        <div className="border-t py-3">
            <div className="flex min-h-5 items-center justify-between gap-3">
                <p className="font-semibold">{name}</p>
                {text ? (
                    <Check aria-hidden className="size-4.5 shrink-0 text-ok" />
                ) : isOver || error ? (
                    <CircleAlert aria-hidden className="size-4.5 shrink-0 text-warn" />
                ) : (
                    <Level loudness={loudness} />
                )}
            </div>
            <div className={cn('mt-0.5 text-sm wrap-anywhere', !text && 'text-muted-foreground')}>
                {describeSource(source, isOver, silence)}
                {isOver && hasSound && !text && (
                    <>
                        {' '}
                        <Button variant="link" className="h-auto p-0 underline" onClick={onSettings}>
                            {error ? 'Check the service and key' : 'Check the speech language'}
                        </Button>
                    </>
                )}
            </div>
        </div>
    );
}

const whatToDo = ({ call, me }: Progress) =>
    [call && 'Play a video or join your call', me && (call ? 'and say a few words' : 'Say a few words')].filter(Boolean).join(', ') + '.';

/** The title and the line below it when the test is over. */
function sumUp(test: Progress): readonly [string, string] {
    const { call, me } = test;
    const sources = [call, me].filter(source => source !== null);
    const failed = sources.filter(({ text }) => !text);
    if (failed.length === 0) return ['The sound works', `Earshot understood ${sources.length === 2 ? 'both sides' : call ? 'the call' : 'you'}.`];

    const isNotUnderstood = failed.some(({ hasSound }) => hasSound);
    const silent = failed.length === 2 ? 'Nothing was heard' : failed[0] === call ? 'The call was not heard' : 'You were not heard';
    const title = isNotUnderstood ? 'The sound was not understood' : silent;
    if (failed.length < sources.length) return [title, `Only ${failed[0] === call ? 'your own voice' : 'the call'} works right now.`];
    const isBroken = isNotUnderstood || failed.some(({ error }) => error);
    return [title, isBroken ? 'Earshot cannot answer speech until this is fixed.' : `${whatToDo(test)} Then test again.`];
}

/** What the page could not record is not known to the server. */
const withProblem = (source: TestedSource | null, error: string) =>
    source && error && !source.error ? { ...source, hasSound: false, error } : source;

/** Begins at once, and shows for each source whether it is heard and understood. */
export function SoundTest({ onClose, onSettings }: { onClose: () => void; onSettings: () => void }) {
    const store = useStore();
    const [round, setRound] = useState(0);
    const [heard, setHeard] = useState<Progress | null>(null);
    /** What could not be recorded, from when the sound is closed on. The store forgets it then. */
    const [closed, setClosed] = useState<{ readonly microphone: string; readonly callSound: string } | null>(null);
    /** Why the test itself failed, or empty. Null until it is over. */
    const [end, setEnd] = useState<string | null>(null);
    const [opener] = useState(() => document.activeElement);
    const endButton = useRef<HTMLButtonElement>(null);
    const isOver = end !== null;

    useEffect(() => {
        let isGone = false;
        let isClosed = false;
        function close() {
            // A session can have opened the sound again since.
            if (isClosed) return;
            isClosed = true;
            if (!isGone) setClosed(getState());
            closeSound();
        }
        openSound();
        // The server can fall silent. First it can load the speech model, and gives up on that after a minute at most.
        let timer = setTimeout(close, 70_000);
        let isHeard = false;
        const { ended, stop } = testSound(test => {
            if (isGone) return;
            if (!isHeard) {
                isHeard = true;
                clearTimeout(timer);
                // Turning the rest into text can take longer.
                timer = setTimeout(close, SOUND_TEST_SECONDS * 1000);
            }
            setHeard(test);
        });
        void ended.then(error => {
            if (isGone) return;
            close();
            setEnd(error);
        });
        return () => {
            isGone = true;
            stop();
            close();
        };
    }, [round]);

    function again() {
        // This button goes away.
        endButton.current?.focus();
        setHeard(null);
        setClosed(null);
        setEnd(null);
        setRound(round + 1);
    }

    const { microphone, callSound } = closed ?? store;
    const test = heard && {
        ...heard,
        // The message of a session says that it tries again, which a test that is over does not.
        call: withProblem(heard.call, callSound && 'The call cannot be heard right now'),
        me: withProblem(heard.me, microphone),
    };
    const [title, intro] = end ? ['The test stopped', ''] : isOver && test ? sumUp(test) : ['Testing the sound', test && whatToDo(test)];

    return (
        <Dialog open onOpenChange={onClose}>
            <DialogContent
                showCloseButton={false}
                aria-describedby={undefined}
                // Home below it drags the window.
                className="gap-0 rounded-2xl p-5 text-[15px] [-webkit-app-region:no-drag] sm:max-w-105"
                onCloseAutoFocus={event => {
                    event.preventDefault();
                    // The settings can have opened in its place.
                    const isTaken = document.activeElement?.closest('[role=dialog]');
                    if (!isTaken && opener instanceof HTMLElement) opener.focus();
                }}
            >
                <DialogTitle className="leading-tight tracking-tight">{title}</DialogTitle>
                {intro && <p className="mt-1 text-sm text-soft">{intro}</p>}
                {end ? (
                    <p role="alert" className="mt-2 wrap-anywhere text-destructive">
                        {end}
                    </p>
                ) : (
                    <div aria-live="polite" className="mt-3">
                        {test?.call && (
                            <Source
                                name="The call"
                                source={test.call}
                                isOver={isOver}
                                silence="Earshot hears the default sound output of this computer, so check that your call plays there."
                                onSettings={onSettings}
                            />
                        )}
                        {test?.me && (
                            <Source
                                name="You"
                                source={test.me}
                                isOver={isOver}
                                silence="Earshot hears the default microphone of this computer, so check that it is the right one and not muted."
                                onSettings={onSettings}
                            />
                        )}
                    </div>
                )}
                <div className="mt-3 flex items-center gap-2">
                    <p className="mr-auto text-sm text-soft">
                        {!isOver &&
                            test &&
                            (test.secondsLeft > 0
                                ? `${test.secondsLeft} ${test.secondsLeft === 1 ? 'second' : 'seconds'} left`
                                : 'Turning it into text...')}
                    </p>
                    {isOver && (
                        <Button variant="secondary" onClick={again}>
                            Test again
                        </Button>
                    )}
                    <Button key="end" ref={endButton} variant={isOver ? 'default' : 'secondary'} onClick={onClose}>
                        {isOver ? 'Done' : 'Stop'}
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    );
}
