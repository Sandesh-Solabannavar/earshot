import type { ProviderId, Settings } from '@earshot/contracts';
import { AudioLines, Code, Keyboard, Lock, MessageSquare, SlidersHorizontal, User, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog.tsx';
import { eraseAll } from '../../client.ts';
import { useStore } from '../../store.ts';
import { Context, type Draft, isUnsaved, type OnDraft } from './Context.tsx';
import { Editors } from './Editors.tsx';
import { type Dragged, General, type OnDrag } from './General.tsx';
import { Listening } from './Listening.tsx';
import { Providers } from './Providers.tsx';
import { Shortcuts } from './Shortcuts.tsx';
import { YourData } from './YourData.tsx';

type SettingsPage = 'general' | 'providers' | 'listening' | 'context' | 'shortcuts' | 'editors' | 'data';
export interface SettingsTarget {
    readonly page: SettingsPage;
    /** Which one the Providers page shows. */
    readonly provider?: ProviderId;
}

const PAGES = [
    { id: 'general', name: 'General', Icon: SlidersHorizontal },
    { id: 'providers', name: 'Providers', Icon: MessageSquare },
    { id: 'listening', name: 'Listening', Icon: AudioLines },
    { id: 'context', name: 'Context', Icon: User },
    { id: 'shortcuts', name: 'Shortcuts', Icon: Keyboard },
    { id: 'editors', name: 'VS Code', Icon: Code },
    { id: 'data', name: 'Your data', Icon: Lock },
] as const satisfies ReadonlyArray<{ id: SettingsPage; name: string; Icon: unknown }>;

export function SettingsDialog({
    settings,
    target,
    onNavigate,
    onClose,
    dragged,
    onDrag,
    draft,
    onDraft,
}: {
    settings: Settings;
    target: SettingsTarget;
    onNavigate: (target: SettingsTarget) => void;
    onClose: () => void;
    dragged: Dragged;
    onDrag: OnDrag;
    draft: Draft;
    onDraft: OnDraft;
}) {
    const { isConnected, error } = useStore();
    /** Also afterwards: a change would write files again. */
    const [isErasing, setErasing] = useState(false);
    const [opener] = useState(() => document.activeElement);
    const nav = useRef<HTMLElement>(null);
    const { page } = target;
    const focusPage = () => nav.current?.querySelector<HTMLElement>('[aria-current]')?.focus();
    // A button that leads to another page goes away with its own.
    useEffect(() => {
        if (document.activeElement === document.body) focusPage();
    }, [page]);

    async function erase() {
        setErasing(true);
        const isErased = await eraseAll();
        if (isErased) {
            onDraft(() => ({}));
            window.desktop?.quit();
        } else setErasing(false);
        return isErased;
    }

    return (
        <Dialog open onOpenChange={() => !isErasing && onClose()}>
            <DialogContent
                showCloseButton={false}
                aria-describedby={undefined}
                // Home below it drags the window.
                className="inset-0 m-auto flex h-[calc(100%-4.25rem)] max-h-190 w-[calc(100%-5rem)] max-w-230 translate-0 gap-0 overflow-hidden rounded-2xl p-0 text-[15px] [-webkit-app-region:no-drag] sm:max-w-230"
                onEscapeKeyDown={event => {
                    // It ends only the recording of a key combination, also when it is held.
                    const isRecording = event.target instanceof Element && event.target.matches('[data-recording]');
                    if (event.repeat || isRecording) event.preventDefault();
                }}
                onOpenAutoFocus={event => {
                    event.preventDefault();
                    focusPage();
                }}
                onCloseAutoFocus={event => {
                    event.preventDefault();
                    const isThere = opener instanceof HTMLElement && opener.isConnected;
                    (isThere ? opener : document.querySelector('main'))?.focus();
                }}
            >
                <DialogTitle className="sr-only">Settings</DialogTitle>
                <div className="flex w-49 shrink-0 flex-col bg-side pt-3.5">
                    <DialogClose asChild>
                        <Button variant="ghost" size="icon-sm" className="mb-1 ml-3.5 shrink-0" aria-label="Close" disabled={isErasing}>
                            <X />
                        </Button>
                    </DialogClose>
                    <nav ref={nav} aria-label="Pages" className="flex min-h-0 flex-col gap-0.5 overflow-y-auto px-2.5 py-1.5">
                        {PAGES.map(({ id, name, Icon }) => (
                            <Button
                                key={id}
                                variant="ghost"
                                className="justify-start gap-3 px-2.5 text-[15px] text-soft aria-[current=page]:bg-secondary aria-[current=page]:font-semibold aria-[current=page]:text-secondary-foreground"
                                aria-current={id === page ? 'page' : undefined}
                                onClick={() => onNavigate({ page: id })}
                            >
                                <Icon />
                                <span>
                                    {name}
                                    {id === 'context' && isUnsaved(draft, settings) && <span className="text-[13px] font-normal"> (not saved)</span>}
                                </span>
                            </Button>
                        ))}
                    </nav>
                </div>
                <div className="flex min-w-0 flex-1 flex-col">
                    {/* A new one for each page, so that each begins at its top. */}
                    <div key={page} className="min-h-0 flex-1 overflow-y-auto px-7.5 py-6">
                        <fieldset disabled={isErasing} className="min-w-0">
                            {page === 'general' && <General settings={settings} dragged={dragged} onDrag={onDrag} onNavigate={onNavigate} />}
                            {page === 'providers' && (
                                <Providers
                                    settings={settings}
                                    shown={target.provider ?? settings.defaultModel.provider}
                                    onShow={provider => onNavigate({ page, provider })}
                                />
                            )}
                            {page === 'listening' && <Listening settings={settings} />}
                            {page === 'context' && <Context settings={settings} draft={draft} onDraft={onDraft} />}
                            {page === 'shortcuts' && <Shortcuts keybinds={settings.keybinds} />}
                            {page === 'editors' && <Editors settings={settings} />}
                            {page === 'data' && <YourData settings={settings} onRestored={() => onDraft(() => ({}))} onErase={erase} />}
                        </fieldset>
                    </div>
                    {!isConnected && (
                        <p role="status" className="border-t px-7.5 py-3 text-soft">
                            Connecting...
                        </p>
                    )}
                    {error && (
                        <p role="alert" className="border-t px-7.5 py-3 wrap-anywhere text-destructive">
                            {error}
                        </p>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
