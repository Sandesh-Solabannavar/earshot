import type { Settings } from '@earshot/contracts';
import { Check, Copy } from 'lucide-react';
import { type ReactNode, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { cn } from '@/utils/tailwind';
import { deleteHistory, getReport, restoreDefaults } from '../../client.ts';
import { useCopy } from '../../Copy.tsx';
import { Keys } from '../../Keys.tsx';
import { Page, Row, save } from './rows.tsx';

/** Asks before it does something that cannot be undone. */
function ConfirmRow({
    label,
    hint,
    action,
    question,
    done,
    onConfirm,
}: {
    label: string;
    hint: string;
    /** The word on the button. */
    action: 'Restore' | 'Delete';
    question: string;
    /** Shown once it has worked. */
    done: string;
    onConfirm: () => Promise<boolean>;
}) {
    const [state, setState] = useState<'idle' | 'asking' | 'running' | 'done'>('idle');
    const isAsking = state === 'asking';
    const trigger = useRef<HTMLButtonElement>(null);
    const id = useId();

    function close(next: 'idle' | 'running') {
        flushSync(() => setState(next));
        trigger.current!.focus();
    }
    async function confirm() {
        close('running');
        setState((await onConfirm()) ? 'done' : 'idle');
    }

    let text: ReactNode = hint;
    if (isAsking) text = <span id={id}>{question}</span>;
    if (state === 'done') text = <span role="status">{done}</span>;
    return (
        <div role={isAsking ? 'alertdialog' : undefined} aria-label={isAsking ? label : undefined} aria-describedby={isAsking ? id : undefined}>
            <Row label={label} hint={text}>
                {isAsking ? (
                    <>
                        <Button variant="secondary" size="sm" autoFocus onClick={() => close('idle')}>
                            Keep
                        </Button>
                        {/* It is where the first button was, so the second click of a double-click lands on it. */}
                        <Button variant="destructive" size="sm" onClick={({ detail }) => detail < 2 && confirm()}>
                            Yes, {action.toLowerCase()}
                        </Button>
                    </>
                ) : (
                    <Button
                        ref={trigger}
                        variant={action === 'Delete' ? 'destructive' : 'secondary'}
                        size="sm"
                        className="aria-disabled:opacity-50"
                        aria-label={label}
                        // Not `disabled`, which would take the focus away.
                        aria-disabled={state === 'running'}
                        onClick={() => state !== 'running' && setState('asking')}
                    >
                        {action}
                    </Button>
                )}
            </Row>
        </div>
    );
}

/** Asks only before it is switched on: that saves the words of other people. */
function FullTextRow({ isOn }: { isOn: boolean }) {
    const [isAsking, setAsking] = useState(false);
    const [wasOn, setWasOn] = useState(false);
    const toggle = useRef<HTMLButtonElement>(null);
    const id = useId();
    const label = 'Save the full text of calls';

    function close() {
        flushSync(() => setAsking(false));
        toggle.current!.focus();
    }

    let hint = 'Now only what goes to your AI is saved, not the rest of what is said.';
    if (wasOn) hint = 'Off from the next call on. Texts that are already saved stay until you delete their calls.';
    if (isOn) hint = 'From the next call on, everything Earshot hears is saved as text, not encrypted. The sound is not saved.';
    if (!isAsking)
        return (
            <Row label={label} hint={hint} controlId={id}>
                <Switch
                    ref={toggle}
                    id={id}
                    checked={isOn}
                    onCheckedChange={isWanted => {
                        if (isWanted) return setAsking(true);
                        setWasOn(true);
                        save({ fullText: false });
                    }}
                />
            </Row>
        );
    return (
        <div role="alertdialog" aria-label={label} aria-describedby={id}>
            <Row
                label={label}
                hint={
                    <span id={id} className="text-foreground">
                        This saves everything Earshot hears as text, also what other people say. It is not encrypted. The sound is not saved. In some
                        places you need their permission first.
                    </span>
                }
            >
                <Button variant="secondary" size="sm" autoFocus onClick={close}>
                    Keep off
                </Button>
                <Button
                    size="sm"
                    // The second click of a double-click on the switch can land here.
                    onClick={({ detail }) => {
                        if (detail > 1) return;
                        close();
                        save({ fullText: true });
                    }}
                >
                    Yes, save it
                </Button>
            </Row>
        </div>
    );
}

/** Outside the component, or each render would take the focus again. */
const focus = (element: HTMLElement | null) => element?.focus();

/** Shows the report before it can be copied, so that nobody passes on what they have not seen. */
function ReportRow() {
    const [report, setReport] = useState<string>();
    const [isLoading, setLoading] = useState(false);
    const { copied, copy } = useCopy();
    const trigger = useRef<HTMLButtonElement>(null);
    const label = 'Problem report';

    async function show() {
        setLoading(true);
        setReport(await getReport());
        setLoading(false);
    }
    function close() {
        flushSync(() => setReport(undefined));
        trigger.current!.focus();
    }

    if (report === undefined)
        return (
            <Row label={label} hint="Errors and delays of the last 7 days, to send to somebody who can help. No words from your calls.">
                <Button
                    ref={trigger}
                    variant="secondary"
                    size="sm"
                    className="aria-disabled:opacity-50"
                    aria-label="Show the problem report"
                    // Not `disabled`, which would take the focus away.
                    aria-disabled={isLoading}
                    onClick={() => !isLoading && show()}
                >
                    Show
                </Button>
            </Row>
        );
    return (
        <div>
            <Row label={label} hint="This is all of it. Earshot does not send it, you decide where to paste it.">
                <Button variant="secondary" size="sm" aria-label="Close the problem report" onClick={close}>
                    Close
                </Button>
                <Button
                    variant={copied ? 'secondary' : 'default'}
                    size="sm"
                    className={cn(copied?.worked && 'text-ok', copied?.worked === false && 'text-destructive')}
                    aria-live="polite"
                    onClick={() => copy(report)}
                >
                    {copied?.worked ? <Check /> : <Copy />}
                    {copied ? (copied.worked ? 'Copied' : 'Not copied') : 'Copy'}
                </Button>
            </Row>
            <pre
                ref={focus}
                // It scrolls, also by keyboard.
                tabIndex={0}
                role="region"
                aria-label={label}
                className="mb-3 max-h-65 overflow-y-auto rounded-lg bg-well px-3.5 py-3 font-mono text-[12.5px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-soft"
            >
                {report}
            </pre>
        </div>
    );
}

export function YourData({
    settings: { fullText, keybinds },
    onRestored,
    onErase,
}: {
    settings: Settings;
    onRestored: () => void;
    onErase: () => Promise<boolean>;
}) {
    const signIn = window.desktop?.isWindows ? "this app's Codex and Antigravity sign-ins" : "this app's Codex sign-in";
    return (
        <Page
            title="Your data"
            intro="Past calls, settings and your key are saved on this computer. During a call, the sound goes to your speech service, unless that is this computer, and questions and screenshots go to your provider."
        >
            <div className="mt-3">
                <FullTextRow isOn={fullText} />
                <ReportRow />
                <ConfirmRow
                    label="Restore default settings"
                    hint="Past calls and your key stay"
                    action="Restore"
                    question="This resets the pages General and Shortcuts, what is listened to, the speech language and the kind of call, and empties About you, the notes for each kind of call and the text for screenshots. The full text of calls is not saved any more, and VS Code on other computers cannot connect. Past calls and your keys stay, and so do the provider, the models and the speech service."
                    done="The default settings are back."
                    onConfirm={async () => {
                        const isRestored = await restoreDefaults();
                        if (isRestored) onRestored();
                        return isRestored;
                    }}
                />
                <ConfirmRow
                    label="Delete past calls"
                    hint="Settings and your key stay"
                    action="Delete"
                    question="This deletes all past calls with their answers and full texts. It cannot be undone."
                    done="All past calls are deleted."
                    onConfirm={deleteHistory}
                />
                <ConfirmRow
                    label="Delete everything"
                    hint={`Past calls, settings, the key, the speech model and ${signIn}. This cannot be undone.`}
                    action="Delete"
                    question={`This deletes all past calls, settings, keys, About you, your notes, the speech model and ${signIn}.${window.desktop ? ' Then the app closes.' : ''} It cannot be undone.`}
                    done="All data is deleted."
                    onConfirm={onErase}
                />
                {window.desktop && (
                    <Row label="In a hurry" hint="Press this twice within 5 seconds. It deletes everything and quits.">
                        <Keys keybind={keybinds.emergencyErase} />
                    </Row>
                )}
            </div>
        </Page>
    );
}
