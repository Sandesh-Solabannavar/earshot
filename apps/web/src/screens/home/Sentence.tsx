import type { Profile, Settings } from '@earshot/contracts';
import { Check, SlidersHorizontal } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.tsx';
import { updateSettings } from '../../client.ts';
import { useStore } from '../../store.ts';
import { answererName, AUDIO_MODES, PROFILES, PROVIDER_STATES } from '../../view.ts';
import type { SettingsTarget } from '../settings/SettingsDialog.tsx';

/** What stands before the choice, and the choice. */
const LISTENING: Record<Settings['audioMode'], readonly [string, string]> = {
    speaker_only: ['listen to', 'the call'],
    mic_only: ['listen', 'only to me'],
    both: ['listen to', 'the call and me'],
};

const ITEM = 'rounded-[9px] px-2.5 py-2 text-[15px]';

/** A part of the sentence that can be changed. */
function Pick({ text, onClosed, children }: { text: string; onClosed?: () => void; children: ReactNode }) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger className="max-w-full rounded-sm text-left leading-[1.4] wrap-anywhere text-pick underline decoration-mark decoration-3 underline-offset-8 [text-decoration-skip-ink:none]">
                {text}
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="start"
                sideOffset={10}
                collisionPadding={8}
                className="w-72.5 max-w-(--radix-dropdown-menu-content-available-width) rounded-[14px] p-1.5 font-normal tracking-normal"
                onCloseAutoFocus={onClosed}
            >
                {children}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function Choice({ isChosen, onChoose, children }: { isChosen: boolean; onChoose: () => void; children: ReactNode }) {
    return (
        <DropdownMenuItem role="menuitemradio" aria-checked={isChosen} className={ITEM} onSelect={onChoose}>
            <span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
            {isChosen && <Check />}
        </DropdownMenuItem>
    );
}

export function Sentence({ settings, onSettings }: { settings: Settings; onSettings: (target: SettingsTarget) => void }) {
    const { providers } = useStore();
    const { profile, provider: used, models, audioMode } = settings;
    const kind = PROFILES[profile].toLowerCase();
    const [verb, heard] = LISTENING[audioMode];
    const target = useRef<SettingsTarget>(null);

    function nameOf(id: Settings['provider']) {
        // The saved choice is known before the server has sent its new list of providers.
        const model = models[id].trim() || providers.find(provider => provider.id === id)?.selectedModel;
        return answererName(providers, id, model ?? '');
    }
    /** Only when the menu is gone and its button has the focus, which comes back there after the settings. */
    function openSettings() {
        if (target.current) onSettings(target.current);
        target.current = null;
    }

    return (
        <div className="text-[33px] leading-[1.52] font-semibold tracking-[-0.015em] text-soft in-data-[theme=light]:text-foreground max-md:text-[26px]">
            Help me in {/^[aeiou]/.test(kind) ? 'an' : 'a'}{' '}
            <Pick text={kind}>
                {Object.entries(PROFILES).map(([id, name]) => (
                    <Choice key={id} isChosen={id === profile} onChoose={() => updateSettings({ profile: id as Profile })}>
                        {name}
                    </Choice>
                ))}
            </Pick>
            , answer with{' '}
            <Pick text={nameOf(used)} onClosed={openSettings}>
                {providers.map(({ id, name, state }) =>
                    state === 'ready' ? (
                        <Choice key={id} isChosen={id === used} onChoose={() => updateSettings({ provider: id })}>
                            {nameOf(id)}
                        </Choice>
                    ) : (
                        <DropdownMenuItem key={id} className={ITEM} onSelect={() => (target.current = { page: 'providers', provider: id })}>
                            <span className="flex-1">{name}</span>
                            <span className="text-sm text-soft">{PROVIDER_STATES[state]}</span>
                        </DropdownMenuItem>
                    )
                )}
                <DropdownMenuSeparator className="mx-1.5" />
                <DropdownMenuItem className={ITEM} onSelect={() => (target.current = { page: 'providers', provider: used })}>
                    <span className="flex-1">Models and sign-in</span>
                    <SlidersHorizontal />
                </DropdownMenuItem>
            </Pick>{' '}
            and {verb}{' '}
            <Pick text={heard}>
                {Object.entries(AUDIO_MODES).map(([id, name]) => (
                    <Choice key={id} isChosen={id === audioMode} onChoose={() => updateSettings({ audioMode: id as Settings['audioMode'] })}>
                        {name}
                    </Choice>
                ))}
            </Pick>
            .
        </div>
    );
}
