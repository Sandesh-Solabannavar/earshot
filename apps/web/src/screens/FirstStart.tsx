import { DEFAULT_MODELS, type ProviderId, type ProviderInfo, type Settings, SPEECH_MODEL_MB, type SpeechModel } from '@earshot/contracts';
import { Check } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { updateSettings } from '../client.ts';
import { useStore } from '../store.ts';
import { canListen, PROVIDER_STATES, SERVICE_NAMES, SERVICES } from '../view.ts';
import type { Draft, OnDraft } from './settings/Context.tsx';
import { DownloadBar, KeyForm, SpeechModelButton } from './settings/Listening.tsx';
import { save } from './settings/rows.tsx';
import type { SettingsTarget } from './settings/SettingsDialog.tsx';
import { WindowStrip } from './WindowStrip.tsx';

const list = new Intl.ListFormat('en-GB');

function answersSentence(providers: ReadonlyArray<ProviderInfo>) {
    const inState = (state: ProviderInfo['state']) => providers.filter(provider => provider.state === state);
    const names = (some: ReadonlyArray<ProviderInfo>) => list.format(some.map(({ name }) => name));
    const be = (some: ReadonlyArray<ProviderInfo>) => (some.length === 1 ? 'is' : 'are');
    const ready = inState('ready');
    const signedOut = inState('signedOut');
    const checking = inState('checking');
    const parts: string[] = [];
    if (ready.length > 0) {
        parts.push(`${names(ready)} ${be(ready)} signed in on this computer.`);
        if (signedOut.length > 0) parts.push(`${names(signedOut)} ${be(signedOut)} not.`);
    } else if (checking.length === 0) parts.push('No provider is ready on this computer yet.');
    else if (signedOut.length > 0) parts.push(`${names(signedOut)} ${be(signedOut)} not signed in on this computer.`);
    for (const { name, state } of providers) {
        if (state !== 'ready' && state !== 'signedOut' && state !== 'checking') parts.push(`${name}: ${PROVIDER_STATES[state].toLowerCase()}.`);
    }
    if (checking.length > 0) parts.push(`Checking ${names(checking)}...`);
    return parts.join(' ');
}

function Step({
    isDone,
    words = ['Not done yet', 'Done'],
    title,
    children,
}: {
    isDone: boolean;
    /** What the sign says before and after. */
    words?: readonly [string, string];
    title: ReactNode;
    children: ReactNode;
}) {
    return (
        <section className="grid grid-cols-[30px_1fr] gap-3 border-t py-4">
            <div className="pt-0.5">
                {isDone ? (
                    <Check aria-hidden className="size-5.25 text-ok" />
                ) : (
                    <span aria-hidden className="block size-5.25 rounded-full border-2 border-muted-foreground" />
                )}
                <span className="sr-only">{words[isDone ? 1 : 0]}</span>
            </div>
            <div className="min-w-0 wrap-anywhere">
                <h2 className="text-[17px] font-semibold">{title}</h2>
                {children}
            </div>
        </section>
    );
}

function ListeningText({
    settings: { transcriptionProvider: service, hasKey },
    speechModel,
}: {
    settings: Settings;
    speechModel: SpeechModel | null;
}) {
    let text = 'A key turns the sound of the call into text. It is saved on this computer.';
    if (service === 'local') {
        text = `Turns the sound of the call into text on this computer, for free. It needs a download of ${SPEECH_MODEL_MB} MB, once.`;
        if (speechModel?.status === 'ready') text = 'The speech model is on this computer. The sound of your calls stays here.';
        if (speechModel?.status === 'loading') {
            text = `Downloading, ${speechModel.megabytes} of ${SPEECH_MODEL_MB} MB. You can go on in the meantime.`;
        }
    } else if (hasKey[service]) text = `The ${SERVICES[service].name} key is saved on this computer.`;
    const error = service === 'local' && speechModel?.error;
    // While it counts up, a screen reader would read every megabyte.
    const role = service === 'local' && speechModel?.status === 'loading' ? undefined : 'status';
    return (
        <>
            <p role={error ? 'alert' : role} className={error ? 'text-destructive' : 'text-soft'}>
                {error || text}
            </p>
            {service === 'local' && speechModel?.status === 'loading' && <DownloadBar megabytes={speechModel.megabytes} />}
        </>
    );
}

export function FirstStart({
    settings,
    onSettings,
    draft,
    onDraft,
}: {
    settings: Settings;
    onSettings: (target: SettingsTarget) => void;
    draft: Draft;
    onDraft: OnDraft;
}) {
    const { isConnected, providers, speechModel, error } = useStore();
    const [isSaving, setSaving] = useState(false);
    const keyRow = useRef<HTMLDivElement>(null);
    const ready = providers.filter(({ state }) => state === 'ready');
    const isChosenReady = ready.some(({ id }) => id === settings.defaultModel.provider);
    const service = settings.transcriptionProvider;
    const aboutYou = draft.customPrompt ?? settings.customPrompt;

    /** The button that had the focus is off once the field is empty again. */
    function keepFocus() {
        const input = keyRow.current?.querySelector('input');
        if (input?.form?.contains(document.activeElement)) input.focus();
    }

    async function goHome() {
        if (isSaving) return;
        setSaving(true);
        if (await updateSettings({ onboarded: true, customPrompt: aboutYou })) onDraft(({ customPrompt: _, ...notes }) => notes);
        setSaving(false);
    }

    return (
        <div className="h-full overflow-y-auto text-[15px]">
            <WindowStrip />
            <div className="mx-auto max-w-157 px-6 pb-6">
                <h1 className="text-[33px] leading-tight font-bold tracking-tight">Set up once, then just start.</h1>
                <p className="mt-1.5 mb-5 text-soft">You can change all of this later in Settings.</p>

                <Step isDone={isChosenReady} title="Answers">
                    <p role="status" className="text-soft">
                        {answersSentence(providers)}
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        {ready.length > 0 && (
                            <NativeSelect
                                aria-label="Answer with"
                                className="border-transparent bg-secondary font-semibold"
                                value={isChosenReady ? settings.defaultModel.provider : ''}
                                onChange={({ target }) => save({ defaultModel: DEFAULT_MODELS[target.value as ProviderId] })}
                            >
                                {!isChosenReady && (
                                    <NativeSelectOption value="" disabled>
                                        Choose a provider
                                    </NativeSelectOption>
                                )}
                                {ready.map(({ id, name }) => (
                                    <NativeSelectOption key={id} value={id}>
                                        Answer with {name}
                                    </NativeSelectOption>
                                ))}
                            </NativeSelect>
                        )}
                        {providers
                            .filter(({ state }) => state !== 'ready' && state !== 'checking')
                            .map(({ id, name }) => (
                                <Button key={id} type="button" variant="secondary" onClick={() => onSettings({ page: 'providers', provider: id })}>
                                    Set up {name}
                                </Button>
                            ))}
                    </div>
                </Step>

                <Step isDone={canListen(settings, speechModel)} title="Listening">
                    <ListeningText settings={settings} speechModel={speechModel} />
                    <div ref={keyRow} className="mt-2.5 flex items-center gap-2">
                        <NativeSelect
                            aria-label="Service"
                            className="border-transparent bg-secondary font-semibold"
                            value={service}
                            onChange={({ target }) => save({ transcriptionProvider: target.value as Settings['transcriptionProvider'] })}
                        >
                            {Object.entries(SERVICE_NAMES).map(([id, name]) => (
                                <NativeSelectOption key={id} value={id}>
                                    {name}
                                </NativeSelectOption>
                            ))}
                        </NativeSelect>
                        {service !== 'local' && <KeyForm key={service} service={service} onSaved={keepFocus} />}
                        {service === 'local' && speechModel && speechModel.status !== 'ready' && (
                            <SpeechModelButton model={speechModel} onFocusLost={() => keyRow.current?.querySelector('select')?.focus()} />
                        )}
                    </div>
                </Step>

                <Step
                    isDone={aboutYou.trim() !== ''}
                    words={['Optional', 'Filled in']}
                    title={
                        <>
                            About you <span className="font-normal text-muted-foreground">(optional)</span>
                        </>
                    }
                >
                    <p className="text-soft">Your CV or notes make the answers sound like you.</p>
                    <Textarea
                        aria-label="About you"
                        className="mt-2.5 field-sizing-fixed h-22 resize-none text-[15px] md:text-[15px]"
                        placeholder="Paste your CV, the job post or your notes"
                        // What is typed during the save would be lost.
                        readOnly={isSaving}
                        value={aboutYou}
                        onChange={({ target }) => onDraft(draft => ({ ...draft, customPrompt: target.value }))}
                    />
                </Step>

                {!isConnected && (
                    <p role="status" className="mt-1 text-soft">
                        Connecting...
                    </p>
                )}
                {error && (
                    <p role="alert" className="mt-1 wrap-anywhere text-destructive">
                        {error}
                    </p>
                )}
                <div className="mt-4 flex flex-wrap items-center gap-4.5">
                    {/* Not `disabled`, which would take the focus away. */}
                    <Button
                        type="button"
                        className="h-auto rounded-[14px] px-5.5 py-3.5 text-lg font-semibold aria-disabled:opacity-50"
                        aria-disabled={isSaving}
                        onClick={goHome}
                    >
                        Go to Home
                    </Button>
                    <p className="text-muted-foreground">
                        {service === 'local' ? 'Without the download you can still look around.' : 'Without a key you can still look around.'}
                    </p>
                </div>
            </div>
        </div>
    );
}
