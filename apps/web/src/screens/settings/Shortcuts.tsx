import { DEFAULT_KEYBINDS, type HotkeyAction, type Settings } from '@earshot/contracts';
import { type KeyboardEvent, type ReactNode, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { isSameKeybind, readKeybind } from '../../keybind.ts';
import { Keys } from '../../Keys.tsx';
import { useStore } from '../../store.ts';
import { Page, save, Section } from './rows.tsx';

const ACTIONS: Record<HotkeyAction, string> = {
    nextStep: 'Start, then take a screenshot',
    answerNow: 'Answer now, without waiting for a pause',
    shorter: 'Make the answer shorter',
    recap: 'Recap of the call so far',
    typeCode: 'Type the code of the answer in VS Code',
    previousResponse: 'Previous answer',
    nextResponse: 'Next answer',
    scrollUp: 'Scroll the answer up',
    scrollDown: 'Scroll the answer down',
    toggleVisibility: 'Show or hide',
    toggleClickThrough: 'Let clicks pass through',
    moveUp: 'Move up',
    moveDown: 'Move down',
    moveLeft: 'Move left',
    moveRight: 'Move right',
    emergencyErase: 'Erase everything and quit (press twice)',
};
const ACTION_IDS = Object.keys(ACTIONS) as HotkeyAction[];
const GROUPS: Record<string, readonly HotkeyAction[]> = {
    'During a call': ACTION_IDS.slice(0, 9),
    Window: ACTION_IDS.slice(9, 15),
    Emergency: ACTION_IDS.slice(15),
};

const RECORDING = 'Press the new keys, or Escape';

interface Recording {
    readonly action: HotkeyAction;
    /** Pressed and not released yet, with the `code` of its main key. */
    readonly pressed?: { readonly keybind: string; readonly code: string };
    readonly problem?: ReactNode;
}

export function Shortcuts({ keybinds }: { keybinds: Settings['keybinds'] }) {
    /** One for all rows, so that the end of one cannot bring the hotkeys back while another one records. */
    const [recording, setRecording] = useState<Recording | null>(null);
    const isRecording = recording !== null;
    const { takenKeys } = useStore();
    const { desktop } = window;

    useEffect(() => {
        if (!isRecording) return;
        desktop?.pauseHotkeys(true);
        return () => desktop?.pauseHotkeys(false);
    }, [desktop, isRecording]);

    function onKeyDown(event: KeyboardEvent, action: HotkeyAction) {
        // Tab alone leaves the field, which ends the recording.
        if (recording?.action !== action || (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey)) return;
        event.preventDefault();
        if (event.repeat) return;
        if (event.key === 'Escape') return setRecording(null);
        const read = readKeybind(event.nativeEvent);
        if (!read) return;
        if ('problem' in read) return setRecording({ action, problem: read.problem });
        const { keybind } = read;
        const owner = ACTION_IDS.find(other => other !== action && isSameKeybind(keybinds[other], keybind));
        setRecording(
            owner
                ? {
                      action,
                      problem: (
                          <>
                              <Keys keybind={keybind} /> is already used for "{ACTIONS[owner]}".
                          </>
                      ),
                  }
                : { action, pressed: { keybind, code: event.code } }
        );
    }

    // Not while the main key is still held: on X11 it repeats, and would press a hotkey as soon as they are back.
    function onKeyUp(event: KeyboardEvent, action: HotkeyAction) {
        if (recording?.action !== action || recording.pressed?.code !== event.code) return;
        setRecording(null);
        save({ keybinds: { ...keybinds, [action]: recording.pressed.keybind } });
    }

    function row(action: HotkeyAction) {
        const own = recording?.action === action ? recording : null;
        const keybind = own ? own.pressed?.keybind : keybinds[action];
        const takenId = !own && takenKeys.includes(keybinds[action]) ? `taken-${action}` : undefined;
        return (
            <li key={action} className="border-t py-1.5 first:border-t-0">
                <div className="flex items-center justify-between gap-4">
                    <span>{ACTIONS[action]}</span>
                    <button
                        type="button"
                        className="flex min-h-7 shrink-0 items-center rounded-md"
                        aria-label={`${ACTIONS[action]}: ${keybind ?? RECORDING}`}
                        aria-describedby={takenId}
                        aria-pressed={own !== null}
                        // Escape ends only the recording then, see SettingsDialog.
                        data-recording={own ? '' : undefined}
                        onClick={({ currentTarget }) => {
                            // A click by assistive technology or a script does not do that.
                            currentTarget.focus();
                            setRecording({ action });
                        }}
                        onKeyDown={event => onKeyDown(event, action)}
                        onKeyUp={event => onKeyUp(event, action)}
                        onBlur={() => setRecording(current => (current?.action === action ? null : current))}
                    >
                        {keybind === undefined ? (
                            <span className="rounded-md bg-secondary px-2 py-1.5 text-[13px] leading-none text-secondary-foreground">
                                {RECORDING}
                            </span>
                        ) : (
                            <Keys keybind={keybind} />
                        )}
                    </button>
                </div>
                {takenId && (
                    <p id={takenId} className="text-sm text-warn">
                        Another program uses these keys. Click them to choose others.
                    </p>
                )}
                {own?.problem && (
                    <p role="alert" className="text-sm text-destructive">
                        {own.problem}
                    </p>
                )}
            </li>
        );
    }

    return (
        <Page
            title="Shortcuts"
            intro="Click a shortcut to change it."
            action={
                <Button variant="secondary" size="sm" onClick={() => save({ keybinds: DEFAULT_KEYBINDS })}>
                    Reset all
                </Button>
            }
        >
            {Object.entries(GROUPS).map(([title, actions]) => (
                <Section key={title} title={title}>
                    <ul>{actions.map(row)}</ul>
                </Section>
            ))}
        </Page>
    );
}
