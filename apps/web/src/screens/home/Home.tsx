import { type ProviderInfo, type SearchHit, type SessionRecord, type Settings, SPEECH_MODEL_MB, worksOnComputer } from '@earshot/contracts';
import { AudioLines, Check, CircleAlert, FileText, Plus } from 'lucide-react';
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { deleteSession, getSession, loadUsage, searchCalls, updateSettings } from '../../client.ts';
import { Keys } from '../../Keys.tsx';
import { setState, useStore } from '../../store.ts';
import { articleOf, canListen, describeUsage, PROFILES, SERVICES } from '../../view.ts';
import { LANGUAGES } from '../settings/languages.ts';
import type { SettingsTarget } from '../settings/SettingsDialog.tsx';
import { WindowStrip } from '../WindowStrip.tsx';
import { PastCall } from './PastCall.tsx';
import { Sentence } from './Sentence.tsx';
import { type Found, Sidebar } from './Sidebar.tsx';
import { SoundTest } from './SoundTest.tsx';
import { useSummaries } from './Summary.tsx';

type OnSettings = (target: SettingsTarget) => void;

const Ready = ({ children }: { children: ReactNode }) => (
    <p className="flex items-center gap-2.5">
        <Check aria-hidden className="size-4.5 shrink-0 text-ok" />
        {children}
    </p>
);

const Warning = ({ children }: { children: ReactNode }) => (
    <div className="flex items-center gap-2.5">
        <CircleAlert aria-hidden className="size-4.5 shrink-0 text-warn" />
        {children}
    </div>
);

const LinkButton = ({ label, onClick }: { label: ReactNode; onClick: () => void }) => (
    <Button variant="link" className="h-auto shrink p-0 text-left text-base whitespace-normal underline" onClick={onClick}>
        {label}
    </Button>
);

const Missing = (props: { label: ReactNode; onClick: () => void }) => (
    <Warning>
        <LinkButton {...props} />
    </Warning>
);

const LOW_PERCENT = 10;

/** That the default model can answer, and how much of its usage is left. */
function SignedIn({ provider, settings, onSettings }: { provider: ProviderInfo; settings: Settings; onSettings: OnSettings }) {
    const { isConnected, providers, usage } = useStore();
    const { defaultModel, fallbackModel } = settings;
    // Again after a lost connection, which ends a reading.
    useEffect(() => (isConnected ? loadUsage(defaultModel) : undefined), [isConnected, defaultModel.provider, defaultModel.model]);

    const left = usage?.provider === defaultModel.provider && usage.model === defaultModel.model ? usage.left : null;
    if (!left) return <Ready>{provider.name} is signed in</Ready>;
    const text = describeUsage(left, Date.now());
    if (left.percentLeft > LOW_PERCENT)
        return (
            <Ready>
                {provider.name} is signed in, {text}
            </Ready>
        );
    // Another model of the same provider is mostly used up too.
    const fallback = fallbackModel?.provider === defaultModel.provider ? undefined : providers.find(({ id }) => id === fallbackModel?.provider);
    const takesOver = left.percentLeft === 0 && (fallback?.state === 'ready' || fallback?.state === 'checking');
    return (
        <>
            <Warning>
                {provider.name} has {text}
                {takesOver && `. Your fallback model answers${left.resetsAt === null ? '' : ' until then'}.`}
            </Warning>
            {!fallbackModel && <Missing label="Set a fallback model" onClick={() => onSettings({ page: 'general' })} />}
        </>
    );
}

/** That speech can be turned into text, or what that needs. */
function CanListen({ settings, hasProblem, onSettings }: { settings: Settings; hasProblem: boolean; onSettings: OnSettings }) {
    const { speechModel } = useStore();
    const { transcriptionProvider: service, language, hasKey } = settings;
    const show = () => onSettings({ page: 'listening' });
    if (service !== 'local') {
        if (!hasKey[service]) return <Missing label={`Add ${SERVICES[service].key}`} onClick={show} />;
        // What was ready can be the reason of the problem.
        return !hasProblem && <Ready>{SERVICES[service].name} key saved for listening</Ready>;
    }
    return (
        <>
            {speechModel?.status === 'missing' && <Missing label="Download the speech model" onClick={show} />}
            {speechModel?.status === 'loading' && (
                <p className="pl-7">Downloading the speech model, {Math.floor((speechModel.megabytes / SPEECH_MODEL_MB) * 100)}%</p>
            )}
            {!hasProblem && speechModel?.status === 'ready' && <Ready>Speech model ready on this computer</Ready>}
            {!worksOnComputer(language) && (
                <Missing label={`Choose another service for ${(LANGUAGES.get(language) ?? language).replace(/ \(.*/, '')}`} onClick={show} />
            )}
        </>
    );
}

/** What a start needs, or what went wrong. */
function Readiness({ settings, onSettings }: { settings: Settings; onSettings: OnSettings }) {
    const { isConnected, providers, session, error, takenKeys } = useStore();
    const provider = providers.find(({ id }) => id === settings.defaultModel.provider);
    const taken = Object.values(settings.keybinds).filter(keybind => takenKeys.includes(keybind));
    const kind = PROFILES[settings.profile].toLowerCase();
    const problem = error || (session.isError ? session.message : '');

    return (
        <div className="mt-7 flex flex-col items-start gap-1.5 wrap-anywhere text-soft">
            {problem && (
                <p role="alert" className="text-destructive">
                    {problem}
                </p>
            )}
            {!isConnected && <p role="status">Connecting...</p>}
            {provider?.state === 'checking' && <p role="status">Checking {provider.name}...</p>}
            {/* What was ready can be the reason of the problem. */}
            {!problem && provider?.state === 'ready' && <SignedIn provider={provider} settings={settings} onSettings={onSettings} />}
            {provider && provider.state !== 'ready' && provider.state !== 'checking' && (
                <>
                    {/* The message of the other states says what is wrong. */}
                    {provider.state !== 'signedOut' && <p role="status">{provider.message}</p>}
                    <Missing
                        label={`${provider.state === 'signedOut' ? 'Sign in to' : 'Set up'} ${provider.name}`}
                        onClick={() => onSettings({ page: 'providers', provider: provider.id })}
                    />
                </>
            )}
            <CanListen settings={settings} hasProblem={problem !== ''} onSettings={onSettings} />
            {taken.length > 0 && (
                <Missing
                    label={
                        taken.length === 1 ? (
                            <span>
                                <Keys keybind={taken[0]!} /> is taken by another program
                            </span>
                        ) : (
                            `${taken.length} shortcuts are taken by other programs`
                        )
                    }
                    onClick={() => onSettings({ page: 'shortcuts' })}
                />
            )}
            {!problem &&
                (settings.notes[settings.profile].trim() ? (
                    <Ready>
                        Answers use {settings.customPrompt.trim() && 'About you and '}your {kind} notes
                    </Ready>
                ) : (
                    <div className="flex items-center gap-2.5">
                        <Plus aria-hidden className="size-4.5 shrink-0" />
                        <LinkButton label={`Add notes for ${articleOf(kind)} ${kind}`} onClick={() => onSettings({ page: 'context' })} />
                    </div>
                ))}
            {settings.fullText && (
                <div className="flex items-center gap-2.5">
                    <FileText aria-hidden className="size-4.5 shrink-0" />
                    <LinkButton label="The full text of the call will be saved" onClick={() => onSettings({ page: 'data' })} />
                </div>
            )}
        </div>
    );
}

/** Whether others can come across the app while the user shares the whole screen. */
const HideFromTaskbar = ({ isOn }: { isOn: boolean }) => (
    <div className="mt-4 border-t pt-4 text-soft">
        <label className="flex items-center gap-3 font-medium text-foreground">
            <Switch checked={isOn} onCheckedChange={hideFromTaskbar => updateSettings({ hideFromTaskbar })} />
            Hide from Alt+Tab and the taskbar
        </label>
        <div role="status" className="mt-2 empty:hidden">
            {!isOn && <Warning>If you share your whole screen, others can see Earshot’s name and icon.</Warning>}
        </div>
    </div>
);

const NOTHING: Found = { query: '', hits: new Map(), error: '' };

/** Asks when no key was pressed for a moment, and again after a lost connection. */
function useSearch(query: string) {
    const { isConnected } = useStore();
    const [found, setFound] = useState(NOTHING);
    useEffect(() => {
        if (!query) return setFound(NOTHING);
        if (!isConnected) return;
        let isNewest = true;
        const timer = setTimeout(async () => {
            const { hits, error } = await searchCalls(query);
            if (isNewest) setFound({ query, hits: new Map(hits.map(hit => [hit.id, hit])), error });
        }, 150);
        return () => {
            isNewest = false;
            clearTimeout(timer);
        };
    }, [query, isConnected]);
    return found;
}

export function Home({
    settings,
    pastCall,
    onPastCall,
    canStart,
    onStart,
    onSettings,
}: {
    settings: Settings;
    /** Shown in place of the sentence. */
    pastCall: SessionRecord | null;
    onPastCall: Dispatch<SetStateAction<SessionRecord | null>>;
    canStart: boolean;
    onStart: () => void;
    onSettings: OnSettings;
}) {
    const { isConnected, speechModel } = useStore();
    /** One at a time, also after a look at another call. */
    const [isDeleting, setDeleting] = useState(false);
    const [isTesting, setTesting] = useState(false);
    const lastClick = useRef(0);
    const [query, setQuery] = useState('');
    const found = useSearch(query.trim());
    const { writings, write } = useSummaries((id, summary) => onPastCall(current => (current?.sessionId === id ? { ...current, summary } : current)));
    /** Which click opened the call, and where it begins when a search has found it. */
    const [opened, setOpened] = useState<{ readonly click: number; readonly place?: SearchHit | undefined }>({ click: 0 });

    // A call that is found only when a session runs must not be there after it.
    useEffect(() => () => void lastClick.current++, []);

    // The focus was in a call that is gone, or in the bar of a session.
    useEffect(() => {
        if (!pastCall && document.activeElement === document.body) document.querySelector('main')!.focus();
    }, [pastCall]);

    function showNew() {
        lastClick.current++;
        onPastCall(null);
        setState({ error: '' });
    }
    async function open(id: string) {
        const click = ++lastClick.current;
        const place = found.hits.get(id);
        const call = await getSession(id);
        if (click !== lastClick.current) return;
        setOpened({ click, place });
        onPastCall(call ?? null);
    }
    async function remove(id: string) {
        setDeleting(true);
        if (await deleteSession(id)) {
            writings[id]?.stop?.();
            // Another one can be open by now.
            onPastCall(current => (current?.sessionId === id ? null : current));
        }
        setDeleting(false);
    }

    return (
        <div className="flex h-full text-[15px]">
            <Sidebar
                query={query}
                onQuery={setQuery}
                found={found}
                openId={pastCall?.sessionId}
                onNew={showNew}
                onOpen={open}
                onSettings={() => onSettings({ page: 'general' })}
            />
            <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
                <WindowStrip />
                {pastCall ? (
                    <PastCall
                        // Each click begins at its place again, also in the same call.
                        key={opened.click}
                        call={pastCall}
                        place={opened.place}
                        query={query}
                        settings={settings}
                        writing={writings[pastCall.sessionId]}
                        onSummarize={() => write(pastCall.sessionId)}
                        isDeleting={isDeleting}
                        onDelete={() => remove(pastCall.sessionId)}
                    />
                ) : (
                    <div className="pt-17.5 pr-13.5 pb-6 pl-14.5 max-md:px-6 max-md:pt-6">
                        <Sentence settings={settings} onSettings={onSettings} />
                        <div className="mt-8 flex flex-wrap gap-2.5">
                            <Button
                                className="h-auto gap-3.5 rounded-[14px] px-5.5 py-3.5 text-lg font-semibold"
                                aria-label="Start session"
                                disabled={!canStart}
                                onClick={onStart}
                            >
                                Start session
                                <Keys keybind={settings.keybinds.nextStep} />
                            </Button>
                            <Button
                                variant="secondary"
                                className="h-auto gap-2.5 rounded-[14px] px-5.5 py-3.5 text-lg font-semibold has-[>svg]:px-5"
                                disabled={!isConnected || !canListen(settings, speechModel)}
                                onClick={() => setTesting(true)}
                            >
                                <AudioLines className="size-4.5" />
                                Test the sound
                            </Button>
                        </div>
                        <Readiness settings={settings} onSettings={onSettings} />
                        {window.desktop?.isWindows && <HideFromTaskbar isOn={settings.hideFromTaskbar} />}
                        {isTesting && (
                            <SoundTest
                                onClose={() => setTesting(false)}
                                onSettings={() => {
                                    setTesting(false);
                                    onSettings({ page: 'listening' });
                                }}
                            />
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
