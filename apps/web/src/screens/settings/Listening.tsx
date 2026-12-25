import { type Settings, SPEECH_MODEL_MB, type SpeechModel, type SpeechService, worksOnComputer } from '@earshot/contracts';
import { type FormEvent, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { downloadSpeechModel, removeSpeechModel, setKey } from '../../client.ts';
import { Keys } from '../../Keys.tsx';
import { useStore } from '../../store.ts';
import { ANSWERS, AUDIO_MODES, SERVICE_NAMES, SERVICES } from '../../view.ts';
import { LANGUAGES } from './languages.ts';
import { Page, Row, save, Section, SelectRow } from './rows.tsx';

/** The page never gets a saved key, so the field only takes a new one. */
export function KeyForm({ service, onSaved }: { service: SpeechService; onSaved?: () => void }) {
    const [text, setText] = useState('');
    const input = useRef<HTMLInputElement>(null);

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (!text.trim() || !(await setKey(service, text))) return;
        // More was typed in the meantime.
        if (input.current?.value !== text) return;
        setText('');
        onSaved?.();
    }

    return (
        <form className="flex min-w-0 flex-1 gap-2" onSubmit={submit}>
            <Input
                ref={input}
                type="password"
                autoComplete="off"
                aria-label={`${SERVICES[service].name} key`}
                placeholder="Paste your key"
                value={text}
                onChange={({ target }) => setText(target.value)}
            />
            <Button type="submit" variant="secondary" disabled={!text.trim()}>
                Save key
            </Button>
        </form>
    );
}

function KeyRow({ service, hasKey }: { service: SpeechService; hasKey: boolean }) {
    const [isEditing, setEditing] = useState(!hasKey);
    const [isRemoving, setRemoving] = useState(false);
    const controls = useRef<HTMLDivElement>(null);
    const { name } = SERVICES[service];

    /** The focus would be lost with the control that is replaced. */
    function show(isEditing: boolean) {
        const hadFocus = controls.current?.contains(document.activeElement);
        flushSync(() => setEditing(isEditing));
        if (hadFocus) controls.current!.querySelector<HTMLElement>('input, button')!.focus();
    }

    async function remove() {
        setRemoving(true);
        if (await setKey(service, '')) show(true);
        setRemoving(false);
    }

    // The page hears that the key is gone before the removal is over.
    const isSaved = (hasKey || isRemoving) && !isEditing;
    // Not `disabled`, which would take the focus away.
    const whileRemoving = { 'aria-disabled': isRemoving, className: 'aria-disabled:opacity-50' };
    return (
        <Row
            label={`${name} key`}
            hint={
                isSaved ? (
                    <>
                        <span className="text-ok">Saved</span> on this computer, never shown again
                    </>
                ) : (
                    'Needed to turn the sound of the call into text'
                )
            }
        >
            <div ref={controls} className="flex min-w-0 gap-2">
                {isSaved ? (
                    <>
                        <Button variant="secondary" size="sm" {...whileRemoving} onClick={() => !isRemoving && show(true)}>
                            Replace
                        </Button>
                        <Button variant="destructive" size="sm" {...whileRemoving} onClick={() => !isRemoving && remove()}>
                            Remove
                        </Button>
                    </>
                ) : (
                    <KeyForm service={service} onSaved={() => show(false)} />
                )}
            </div>
        </Row>
    );
}

export function DownloadBar({ megabytes }: { megabytes: number }) {
    return (
        <div
            role="progressbar"
            aria-label="Download of the speech model"
            aria-valuemin={0}
            aria-valuemax={SPEECH_MODEL_MB}
            aria-valuenow={megabytes}
            className="mt-2 h-1.5 max-w-80 overflow-hidden rounded-full bg-secondary"
        >
            <div className="h-full rounded-full bg-primary" style={{ width: `${(megabytes / SPEECH_MODEL_MB) * 100}%` }} />
        </div>
    );
}

/** One button for all of it, so that it keeps the focus. */
export function SpeechModelButton({ model: { status, error }, size, onFocusLost }: { model: SpeechModel; size?: 'sm'; onFocusLost?: () => void }) {
    const button = useRef<HTMLButtonElement>(null);
    const leave = useEffectEvent(() => document.activeElement === button.current && onFocusLost?.());
    // The button can go away when the download is over. A layout effect still finds it on the page.
    useLayoutEffect(() => () => void leave(), []);
    const label = { missing: error ? 'Try again' : 'Download', loading: 'Cancel', ready: 'Remove' }[status];
    return (
        <Button
            ref={button}
            type="button"
            variant={status === 'ready' ? 'destructive' : 'secondary'}
            size={size}
            // The second click of a double click would undo the first one.
            onClick={({ detail }) => detail < 2 && void (status === 'missing' ? downloadSpeechModel() : removeSpeechModel())}
        >
            {label}
        </Button>
    );
}

function ModelRow({ model }: { model: SpeechModel }) {
    const hints = {
        missing: model.error ? (
            <span role="alert" className="text-destructive">
                {model.error}
            </span>
        ) : (
            `Downloaded once, ${SPEECH_MODEL_MB} MB. Uses about 800 MB of memory during a call.`
        ),
        loading: (
            <>
                Downloading, {model.megabytes} of {SPEECH_MODEL_MB} MB
                <DownloadBar megabytes={model.megabytes} />
            </>
        ),
        ready: (
            <>
                <span className="text-ok">Ready</span> on this computer, {SPEECH_MODEL_MB} MB
            </>
        ),
    };
    return (
        <Row label="Speech model" hint={hints[model.status]}>
            <SpeechModelButton model={model} size="sm" />
        </Row>
    );
}

export function Listening({ settings }: { settings: Settings }) {
    const { language, transcriptionProvider: service } = settings;
    const { speechModel } = useStore();
    const isLocal = service === 'local';
    const namesId = useId();
    const graphicsId = useId();
    return (
        <Page title="Listening">
            <Section title="Sound">
                <SelectRow
                    label="Listen to"
                    hint="Your own voice needs the microphone"
                    value={settings.audioMode}
                    options={Object.entries(AUDIO_MODES)}
                    onChange={value => save({ audioMode: value as Settings['audioMode'] })}
                />
                <SelectRow
                    label="Speech language"
                    hint={
                        isLocal && !worksOnComputer(language) ? (
                            <span role="status" className="text-warn">
                                Does not work on this computer. Choose OpenAI or Groq for it.
                            </span>
                        ) : (
                            'The language spoken in the call'
                        )
                    }
                    value={language}
                    options={LANGUAGES.has(language) ? LANGUAGES : [[language, language], ...LANGUAGES]}
                    groupBy={isLocal ? id => (worksOnComputer(id) ? 'Works on this computer' : 'Needs OpenAI or Groq') : undefined}
                    onChange={value => save({ language: value })}
                />
            </Section>
            <Section title="Answers">
                <SelectRow
                    label="What to answer"
                    hint={
                        settings.answerTo === 'everything' ? (
                            'Every sentence is answered, also small talk.'
                        ) : (
                            <>
                                {settings.answerTo === 'questions'
                                    ? 'Questions are answered at once, in English also requests such as “Tell me about...”. The rest waits for the next question, or until you press '
                                    : 'What is heard waits until you press '}
                                <Keys keybind={settings.keybinds.answerNow} />.
                            </>
                        )
                    }
                    value={settings.answerTo}
                    options={Object.entries(ANSWERS)}
                    onChange={value => save({ answerTo: value as Settings['answerTo'] })}
                />
            </Section>
            <Section title="Turning speech into text">
                <SelectRow
                    label="Service"
                    hint={
                        isLocal
                            ? 'The sound of the call stays on this computer, and you need no key'
                            : 'The sound of the call is sent to this service'
                    }
                    value={service}
                    options={Object.entries(SERVICE_NAMES)}
                    onChange={value => save({ transcriptionProvider: value as Settings['transcriptionProvider'] })}
                />
                {!isLocal && <KeyRow key={service} service={service} hasKey={settings.hasKey[service]} />}
                {isLocal && speechModel && <ModelRow model={speechModel} />}
                {isLocal && (
                    <Row
                        label="Use the graphics card"
                        hint={
                            settings.useGraphicsCard
                                ? 'Less work for the processor. Without a suitable card, the processor is used.'
                                : 'The processor does all the work, and the graphics card stays free'
                        }
                        controlId={graphicsId}
                    >
                        <Switch id={graphicsId} checked={settings.useGraphicsCard} onCheckedChange={useGraphicsCard => save({ useGraphicsCard })} />
                    </Row>
                )}
                <Row
                    label="Listen for names from your notes"
                    hint={
                        isLocal
                            ? 'Only works with OpenAI or Groq'
                            : 'Sends names and terms from “About you” and the notes for the call along with the sound, so that they are spelled right'
                    }
                    controlId={namesId}
                >
                    <Switch
                        id={namesId}
                        disabled={isLocal}
                        checked={settings.hearNames && !isLocal}
                        onCheckedChange={hearNames => save({ hearNames })}
                    />
                </Row>
            </Section>
        </Page>
    );
}
