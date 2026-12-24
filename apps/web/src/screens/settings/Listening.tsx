import type { Settings } from '@earshot/contracts';
import { type FormEvent, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { setKey } from '../../client.ts';
import { Keys } from '../../Keys.tsx';
import { AUDIO_MODES, SERVICES } from '../../view.ts';
import { Page, Row, save, Section, SelectRow } from './rows.tsx';

const LANGUAGES = new Map([
    ['en-US', 'English (US)'],
    ['en-GB', 'English (UK)'],
    ['en-AU', 'English (Australia)'],
    ['en-IN', 'English (India)'],
    ['de-DE', 'German (Germany)'],
    ['es-US', 'Spanish (US)'],
    ['es-ES', 'Spanish (Spain)'],
    ['fr-FR', 'French (France)'],
    ['fr-CA', 'French (Canada)'],
    ['hi-IN', 'Hindi (India)'],
    ['pt-BR', 'Portuguese (Brazil)'],
    ['ar-XA', 'Arabic (Generic)'],
    ['id-ID', 'Indonesian (Indonesia)'],
    ['it-IT', 'Italian (Italy)'],
    ['ja-JP', 'Japanese (Japan)'],
    ['tr-TR', 'Turkish (Turkey)'],
    ['vi-VN', 'Vietnamese (Vietnam)'],
    ['bn-IN', 'Bengali (India)'],
    ['gu-IN', 'Gujarati (India)'],
    ['kn-IN', 'Kannada (India)'],
    ['ml-IN', 'Malayalam (India)'],
    ['mr-IN', 'Marathi (India)'],
    ['ta-IN', 'Tamil (India)'],
    ['te-IN', 'Telugu (India)'],
    ['nl-NL', 'Dutch (Netherlands)'],
    ['ko-KR', 'Korean (South Korea)'],
    ['cmn-CN', 'Mandarin Chinese (China)'],
    ['pl-PL', 'Polish (Poland)'],
    ['ru-RU', 'Russian (Russia)'],
    ['th-TH', 'Thai (Thailand)'],
]);

type Service = Settings['transcriptionProvider'];

/** The page never gets a saved key, so the field only takes a new one. */
export function KeyForm({ service, onSaved }: { service: Service; onSaved?: () => void }) {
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

function KeyRow({ service, hasKey }: { service: Service; hasKey: boolean }) {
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

export function Listening({ settings }: { settings: Settings }) {
    const { language, transcriptionProvider: service } = settings;
    const askedId = useId();
    const namesId = useId();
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
                    hint="The language spoken in the call"
                    value={language}
                    options={LANGUAGES.has(language) ? LANGUAGES : [[language, language], ...LANGUAGES]}
                    onChange={value => save({ language: value })}
                />
            </Section>
            <Section title="Answers">
                <Row
                    label="Answer only when I ask"
                    hint={
                        <>
                            What is heard waits until you press <Keys keybind={settings.keybinds.answerNow} />. Otherwise every sentence is answered.
                        </>
                    }
                    controlId={askedId}
                >
                    <Switch id={askedId} checked={settings.onlyWhenAsked} onCheckedChange={onlyWhenAsked => save({ onlyWhenAsked })} />
                </Row>
            </Section>
            <Section title="Turning speech into text">
                <SelectRow
                    label="Service"
                    hint="The sound of the call is sent to this service"
                    value={service}
                    options={Object.entries(SERVICES).map(([id, { name }]) => [id, name])}
                    onChange={value => save({ transcriptionProvider: value as Service })}
                />
                <KeyRow key={service} service={service} hasKey={settings.hasKey[service]} />
                <Row
                    label="Listen for names from your notes"
                    hint="Sends names and terms from “About you” and the notes for the call along with the sound, so that they are spelled right"
                    controlId={namesId}
                >
                    <Switch id={namesId} checked={settings.hearNames} onCheckedChange={hearNames => save({ hearNames })} />
                </Row>
            </Section>
        </Page>
    );
}
