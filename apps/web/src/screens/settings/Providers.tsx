import type { ProviderId, ProviderInfo, Settings } from '@earshot/contracts';
import { Check } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { cancelSignIn, refreshProviders, signIn, updateSettings } from '../../client.ts';
import { useStore } from '../../store.ts';
import { PROVIDER_STATES } from '../../view.ts';
import { Page, Row, save, Section } from './rows.tsx';

function dotOf(state: ProviderInfo['state']) {
    if (state === 'checking') return 'bg-muted-foreground';
    return state === 'ready' ? 'bg-ok' : 'bg-warn';
}

function Command({ command }: { command: string }) {
    /** A new object for each try, so that its time begins again. */
    const [copied, setCopied] = useState<{ readonly worked: boolean } | null>(null);
    useEffect(() => {
        if (!copied?.worked) return;
        const timer = setTimeout(() => setCopied(null), 2000);
        return () => clearTimeout(timer);
    }, [copied]);

    async function copy() {
        try {
            await navigator.clipboard.writeText(command);
            setCopied({ worked: true });
        } catch {
            setCopied({ worked: false });
        }
    }

    return (
        <>
            <div className="mt-2 flex items-center gap-2">
                <code className="min-w-0 flex-1 rounded-lg bg-well px-3 py-2 text-[13px] wrap-anywhere">{command}</code>
                <Button variant="secondary" size="sm" aria-live="polite" onClick={copy}>
                    {copied?.worked ? 'Copied' : 'Copy'}
                </Button>
            </div>
            {copied?.worked === false && (
                <p role="alert" className="mt-1 text-sm text-destructive">
                    The command was not copied. Select it and copy it yourself.
                </p>
            )}
        </>
    );
}

/** For a sign-in that the app does itself. */
function SignIn({ id }: { id: ProviderId }) {
    const isWaiting = useStore().signingIn === id;
    return (
        <div className="mt-2 flex items-center gap-3">
            <Button variant="secondary" size="sm" onClick={() => (isWaiting ? cancelSignIn() : void signIn(id))}>
                {isWaiting ? 'Cancel' : 'Sign in'}
            </Button>
            <span role="status" className="text-soft">
                {isWaiting && 'Waiting for you to sign in in the browser...'}
            </span>
        </div>
    );
}

/** `custom` is the chosen model when it is not in the list, or empty. */
function OtherModel({ custom, onSave }: { custom: string; onSave: (model: string) => Promise<boolean> }) {
    const id = useId();
    /** The text that is not saved yet, or null. */
    const [draft, setDraft] = useState<string | null>(null);

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (draft === null) return;
        if (draft.trim() === custom || (await onSave(draft.trim()))) setDraft(current => (current === draft ? null : current));
    }

    return (
        <form onSubmit={submit}>
            <Row label="Another model" hint="Type a model name Claude knows. Empty is the default one." controlId={id}>
                <Input
                    id={id}
                    className="w-45"
                    placeholder="Model name"
                    value={draft ?? custom}
                    onChange={({ target }) => setDraft(target.value === custom ? null : target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={draft === null}>
                    Add
                </Button>
            </Row>
        </form>
    );
}

function Models({ provider, models }: { provider: ProviderInfo; models: Settings['models'] }) {
    const { id, name, state } = provider;
    // The saved choice is known before the server has sent its new list of providers.
    const chosen = models[id].trim() || provider.selectedModel;
    const isListed = provider.models.some(model => model.id === chosen);
    const choices = isListed ? provider.models : [...provider.models, { id: chosen, label: chosen }];
    const saveModel = (model: string) => updateSettings({ models: { ...models, [id]: model } });

    return (
        <Section title="Model">
            {provider.models.length === 0 && (
                <p className="mb-1 text-soft">
                    {state === 'signedOut' ? 'The models appear after you sign in.' : `The other models appear when ${name} is ready.`}
                </p>
            )}
            <RadioGroup aria-label="Model" className="gap-0" value={chosen} onValueChange={saveModel}>
                {choices.map(({ id, label }) => (
                    <label key={id} className="flex items-center gap-3 border-t py-2.5 font-semibold wrap-anywhere first:border-t-0">
                        <RadioGroupItem value={id} />
                        {label}
                    </label>
                ))}
            </RadioGroup>
            {/* Without a list yet, nobody knows whether the name is one of it. */}
            {id === 'claude' && <OtherModel custom={isListed || provider.models.length === 0 ? '' : chosen} onSave={saveModel} />}
        </Section>
    );
}

function Provider({ provider, settings, isChecking }: { provider: ProviderInfo; settings: Settings; isChecking: boolean }) {
    const { id, name, state, message, signInCommand } = provider;
    const isUsed = id === settings.provider;
    const isKnown = state === 'ready' || state === 'checking';
    const canSignIn = state !== 'notInstalled' && state !== 'noSandbox';
    /** Then the part below says it already. */
    const isRepeated = canSignIn && (signInCommand === null ? state === 'signedOut' : message.includes(signInCommand));
    const terminal = window.desktop?.isWindows ? 'PowerShell' : 'a terminal';

    return (
        <>
            <Section title={name}>
                <Row
                    label="Status"
                    hint={
                        <span role="status">
                            <span className={state === 'ready' ? 'text-ok' : isKnown ? '' : 'text-warn'}>{PROVIDER_STATES[state]}</span>
                            {!isKnown && !isRepeated && `. ${message}`}
                        </span>
                    }
                >
                    {/* Not `disabled`, which would take the focus away. */}
                    <Button
                        variant="secondary"
                        size="sm"
                        className="aria-disabled:opacity-50"
                        aria-disabled={isChecking}
                        onClick={() => !isChecking && refreshProviders()}
                    >
                        Check again
                    </Button>
                </Row>
                <Row label={`Use ${name} for answers`} hint="From the next session on">
                    <Button
                        variant={isUsed ? 'ghost' : 'secondary'}
                        size="sm"
                        className={isUsed ? 'text-ok hover:bg-transparent hover:text-ok' : undefined}
                        aria-disabled={isUsed}
                        onClick={() => !isUsed && save({ provider: id })}
                    >
                        {isUsed && <Check />}
                        {isUsed ? 'In use' : 'Use'}
                    </Button>
                </Row>
            </Section>
            {canSignIn && (
                <Section title={state === 'signedOut' ? 'Sign in' : 'Sign in again'}>
                    <p className="text-soft">
                        {(id === 'codex' || signInCommand === null) && `This app keeps its own ${name} sign-in. `}
                        {state !== 'signedOut' && !isRepeated && 'Only needed when the status says so. '}
                        {signInCommand === null
                            ? 'Your browser opens for it.'
                            : `Run this in ${terminal}${state === 'signedOut' || isRepeated ? ', then check again' : ''}.`}
                    </p>
                    {signInCommand === null ? <SignIn id={id} /> : <Command command={signInCommand} />}
                </Section>
            )}
            <Models provider={provider} models={settings.models} />
        </>
    );
}

export function Providers({ settings, shown, onShow }: { settings: Settings; shown: ProviderId; onShow: (id: ProviderId) => void }) {
    const { providers } = useStore();
    const provider = providers.find(({ id }) => id === shown);

    return (
        <Page title="Providers" intro="Answers come from the subscriptions you already have.">
            <div
                role="group"
                aria-label="Provider"
                className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] gap-1 rounded-xl bg-well p-1"
            >
                {providers.map(({ id, name, state }) => (
                    <button
                        key={id}
                        type="button"
                        aria-pressed={id === shown}
                        className="flex flex-col rounded-lg px-3 py-2 text-left leading-snug font-semibold aria-pressed:bg-secondary aria-pressed:inset-ring-1 aria-pressed:inset-ring-input"
                        onClick={() => onShow(id)}
                    >
                        {name}{' '}
                        <span className="flex items-center gap-1.5 text-sm font-normal text-soft">
                            <span className={`size-2 shrink-0 rounded-full ${dotOf(state)}`} />
                            {id === settings.provider && state === 'ready' ? 'In use' : PROVIDER_STATES[state]}
                        </span>
                    </button>
                ))}
            </div>
            {provider && (
                <Provider
                    key={provider.id}
                    provider={provider}
                    settings={settings}
                    isChecking={providers.some(({ state }) => state === 'checking')}
                />
            )}
        </Page>
    );
}
