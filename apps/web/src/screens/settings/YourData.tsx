import { type ReactNode, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button.tsx';
import { deleteHistory, restoreDefaults } from '../../client.ts';
import { Keys } from '../../Keys.tsx';
import { Page, Row } from './rows.tsx';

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
                        <Button variant="destructive" size="sm" onClick={confirm}>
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

export function YourData({
    eraseKeys,
    onRestored,
    onErase,
}: {
    /** The hotkey that erases at the second press. */
    eraseKeys: string;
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
                <ConfirmRow
                    label="Restore default settings"
                    hint="Past calls and your key stay"
                    action="Restore"
                    question="This resets the pages General and Shortcuts, what is listened to, the speech language and the kind of call, and empties About you, the notes for each kind of call and the text for screenshots. Past calls and your keys stay, and so do the provider, the models and the speech service."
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
                    question="This deletes all past calls with their answers. It cannot be undone."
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
                        <Keys keybind={eraseKeys} />
                    </Row>
                )}
            </div>
        </Page>
    );
}
