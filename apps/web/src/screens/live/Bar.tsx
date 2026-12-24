import type { Settings } from '@earshot/contracts';
import { CircleStop, Crop, EyeOff, Keyboard, MessageCircleQuestionMark, ScanLine, X } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { cn } from '@/utils/tailwind.ts';
import { choosePart, takeScreenshot } from '../../capture/screenshot.ts';
import { answerNow, stopAnswer, stopSession } from '../../client.ts';
import { showKeys } from '../../keybind.ts';
import { Keys } from '../../Keys.tsx';
import { useStore } from '../../store.ts';
import { elapsed } from '../../view.ts';
import { EraseAgain } from '../EraseAgain.tsx';

const SCREEN_BUTTON = { off: 'Share screen', asking: 'Share screen', on: 'Screenshot', taking: 'Taking a screenshot...' };
/** The server's own messages begin with these, unless they say more. */
const STATES = { idle: '', starting: 'Starting', listening: 'Listening', answering: 'Answering' };
const WAVE = [6, 13, 18, 10, 15, 7];

function Timer({ startedAt }: { startedAt: number }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);
    return (
        <span role="timer" aria-label="Session time" className="font-semibold tabular-nums">
            {elapsed(startedAt, now)}
        </span>
    );
}

/** The bar has little room: closer together, and very long keys are cut. */
const NARROW_BUTTON = 'has-[>svg]:px-1.5';
const NARROW_KEYS = 'max-w-26 gap-0.5 overflow-hidden';

function Line({ children }: { children: ReactNode }) {
    return <div className="flex items-center gap-3 border-t px-4 py-1.5 text-sm wrap-anywhere text-soft">{children}</div>;
}

/** With the message as its key, it comes back when it says something else. */
function ClosableLine({ message }: { message: string }) {
    const [isClosed, setClosed] = useState(false);
    if (isClosed || !message) return null;
    return (
        <Line>
            <p role="status" className="flex-1">
                {message}
            </p>
            <Button variant="ghost" size="icon-xs" aria-label="Close the message" title="Close the message" onClick={() => setClosed(true)}>
                <X />
            </Button>
        </Line>
    );
}

function StopButton({ typeButton }: { typeButton: RefObject<HTMLButtonElement | null> }) {
    const button = useRef<HTMLButtonElement>(null);
    // The focus would be lost with it, also when the answer ends by itself.
    useLayoutEffect(() => {
        const element = button.current;
        return () => {
            if (document.activeElement === element) typeButton.current?.focus();
        };
    }, [typeButton]);
    return (
        <Button
            ref={button}
            variant="ghost"
            size="sm"
            className={`${NARROW_BUTTON} text-foreground`}
            aria-label="Stop the answer"
            title="Stop the answer"
            onClick={stopAnswer}
        >
            <CircleStop />
        </Button>
    );
}

export function Bar({
    keybinds,
    canWait,
    isClickThrough,
    isEraseAsked,
    hasProblem,
    typeButton,
    partButton,
    onType,
}: {
    keybinds: Settings['keybinds'];
    /** Something that was heard can wait for an answer. */
    canWait: boolean;
    isClickThrough: boolean;
    /** The hotkey was pressed once. */
    isEraseAsked: boolean;
    hasProblem: boolean;
    typeButton: RefObject<HTMLButtonElement | null>;
    partButton: RefObject<HTMLButtonElement | null>;
    onType: () => void;
}) {
    const { isConnected, session, screen, part, still, microphone, callSound } = useStore();
    const { status, message, startedAt, asked, sound, answers } = session;
    const newest = answers.at(-1);
    const isReading = screen.status === 'taking' || asked?.kind === 'screen' || (newest?.kind === 'screen' && !newest.done && !newest.text);
    const working = status === 'listening' && sound === null ? 'No sound yet' : STATES[status];
    const state = hasProblem ? 'Problem' : isReading ? 'Reading' : working;
    const isHeard = isConnected && sound === true;
    const partLabel = part ? 'Change the part of the screen' : 'Choose a part of the screen';
    const { desktop } = window;

    return (
        <div className="shrink-0 rounded-[15px] bg-card inset-ring-1 inset-ring-input">
            <header className="flex h-[50px] items-center gap-4 pr-2.5 pl-4 select-none [-webkit-app-region:drag]">
                <span aria-hidden className="sound flex h-[18px] items-center gap-0.5" data-on={isHeard}>
                    {WAVE.map((height, index) => (
                        <span
                            key={index}
                            className={`w-[3px] rounded-xs ${isHeard ? 'bg-record' : 'bg-muted-foreground'}`}
                            style={{ height: isHeard ? height : 3, animationDelay: `${index * -0.37}s` }}
                        />
                    ))}
                </span>
                {startedAt !== null && <Timer startedAt={startedAt} />}
                <span role="status" className={`min-w-0 flex-1 truncate ${hasProblem ? 'text-warn' : 'text-soft'}`}>
                    {state}
                </span>
                <div className="flex shrink-0 items-center gap-1 text-soft [-webkit-app-region:no-drag]">
                    {/* The first one, so that the others stay in their places. */}
                    {status === 'answering' && <StopButton typeButton={typeButton} />}
                    {/* There is no room for more keys beside its own. The tooltips have them. */}
                    {canWait && (
                        <Button
                            variant="ghost"
                            size="sm"
                            className={NARROW_BUTTON}
                            aria-label="Answer now"
                            title={`Answer now (${showKeys(keybinds.answerNow)})`}
                            disabled={status === 'starting'}
                            onClick={answerNow}
                        >
                            <MessageCircleQuestionMark />
                            <Keys keybind={keybinds.answerNow} className={NARROW_KEYS} />
                        </Button>
                    )}
                    <Button
                        ref={typeButton}
                        variant="ghost"
                        size="sm"
                        className={NARROW_BUTTON}
                        aria-label="Type a question"
                        title="Type a question"
                        onClick={onType}
                    >
                        <Keyboard />
                    </Button>
                    <Button
                        variant="ghost"
                        size="sm"
                        className={NARROW_BUTTON}
                        aria-label={SCREEN_BUTTON[screen.status]}
                        title={`${SCREEN_BUTTON[screen.status]} (${showKeys(keybinds.nextStep)})`}
                        disabled={status === 'starting' || screen.status === 'asking' || screen.status === 'taking' || still !== null}
                        onClick={takeScreenshot}
                    >
                        <ScanLine />
                        {!canWait && <Keys keybind={keybinds.nextStep} className={NARROW_KEYS} />}
                    </Button>
                    <Button
                        ref={partButton}
                        variant="ghost"
                        size="sm"
                        className={cn(NARROW_BUTTON, part && 'bg-ring/20 text-ring')}
                        aria-label={partLabel}
                        title={partLabel}
                        aria-expanded={still !== null}
                        disabled={status === 'starting' || screen.status === 'asking'}
                        onClick={choosePart}
                    >
                        <Crop />
                    </Button>
                    {desktop && (
                        <Button
                            variant="ghost"
                            size="sm"
                            className={NARROW_BUTTON}
                            aria-label="Hide"
                            title={`Hide (${showKeys(keybinds.toggleVisibility)})`}
                            onClick={() => desktop.hide()}
                        >
                            <EyeOff />
                            {!canWait && <Keys keybind={keybinds.toggleVisibility} className={NARROW_KEYS} />}
                        </Button>
                    )}
                    <Button
                        size="icon-sm"
                        aria-label="End"
                        title="End the session"
                        className="ml-1.5 bg-record hover:bg-record/90"
                        onClick={stopSession}
                    >
                        <span className="size-[11px] rounded-xs bg-record-foreground" />
                    </Button>
                </div>
            </header>
            {isEraseAsked && (
                <Line>
                    <EraseAgain keybind={keybinds.emergencyErase} />
                </Line>
            )}
            {asked && asked.kind !== 'screen' && (
                <Line>
                    <p role="status" className="line-clamp-2">
                        {asked.question}
                    </p>
                </Line>
            )}
            {isClickThrough && (
                <Line>
                    <p role="status">
                        Clicks pass through. <Keys keybind={keybinds.toggleClickThrough} /> turns that off.
                    </p>
                </Line>
            )}
            {!isConnected && (
                <Line>
                    <p role="status">Connecting...</p>
                </Line>
            )}
            {!session.isError && message && !message.startsWith(STATES[status]) && (
                <Line>
                    <p role="status">{message}</p>
                </Line>
            )}
            {callSound && (
                <Line>
                    <p role="status">{callSound}</p>
                </Line>
            )}
            <ClosableLine key={`screen ${screen.message}`} message={screen.message} />
            <ClosableLine key={`microphone ${microphone}`} message={microphone} />
        </div>
    );
}
