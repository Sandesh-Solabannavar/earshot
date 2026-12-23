import { DEFAULT_MODELS, type ProviderId, type ProviderInfo, type Settings } from '@earshot/contracts';
import { Check } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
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

/** For a Claude model that is not in the list. */
function OtherModel({ provider, chosen }: { provider: ProviderInfo; chosen: Settings['defaultModel'] }) {
    // Without a list yet, nobody knows whether the name is one of it.
    const isListed = provider.models.length === 0 || provider.models.some(({ id }) => id === chosen.model);
    const custom = chosen.provider === 'claude' && !isListed ? chosen.model : '';
    const id = useId();
    /** The text that is not saved yet, or null. */
    const [draft, setDraft] = useState<string | null>(null);

    function saveModel(model: string) {
        // Nobody knows the levels of a model that is not in the list.
        return updateSettings({ defaultModel: model ? { provider: 'claude', model, effort: null } : DEFAULT_MODELS.claude });
    }
    async function submit(event: FormEvent) {
        event.preventDefault();
        if (draft === null) return;
        if (draft.trim() === custom || (await saveModel(draft.trim()))) setDraft(current => (current === draft ? null : current));
    }

    return (
        <form onSubmit={submit}>
            <Row label="Another model" hint="Answers with any model name that Claude knows. Empty is the default one." controlId={id}>
                <Input
                    id={id}
                    className="w-45"
                    placeholder="Model name"
                    value={draft ?? custom}
                    onChange={({ target }) => setDraft(target.value === custom ? null : target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={draft === null}>
                    Use model
                </Button>
            </Row>
        </form>
    );
}

function Provider({ provider, settings, isChecking }: { provider: ProviderInfo; settings: Settings; isChecking: boolean }) {
    const { id, name, state, message, signInCommand } = provider;
    const isUsed = id === settings.defaultModel.provider;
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
                        onClick={() => !isUsed && save({ defaultModel: DEFAULT_MODELS[id] })}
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
            {id === 'claude' && (
                <Section title="Model">
                    <OtherModel provider={provider} chosen={settings.defaultModel} />
                </Section>
            )}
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
                            {id === settings.defaultModel.provider && state === 'ready' ? 'In use' : PROVIDER_STATES[state]}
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
