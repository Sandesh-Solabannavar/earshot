import type { Profile, Settings } from '@earshot/contracts';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.tsx';
import { updateSettings } from '../../client.ts';
import { useStore } from '../../store.ts';
import { AUDIO_MODES, choiceName, PROFILES } from '../../view.ts';
import { ModelPicker } from '../ModelPicker.tsx';
import type { SettingsTarget } from '../settings/SettingsDialog.tsx';

/** What stands before the choice, and the choice. */
const LISTENING: Record<Settings['audioMode'], readonly [string, string]> = {
    speaker_only: ['listen to', 'the call'],
    mic_only: ['listen', 'only to me'],
    both: ['listen to', 'the call and me'],
};

const PICK =
    'max-w-full rounded-sm text-left leading-[1.4] wrap-anywhere text-pick underline decoration-mark decoration-3 underline-offset-8 [text-decoration-skip-ink:none]';

/** A part of the sentence that can be changed. */
function Pick({ text, children }: { text: string; children: ReactNode }) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger className={PICK}>{text}</DropdownMenuTrigger>
            <DropdownMenuContent
                align="start"
                sideOffset={10}
                collisionPadding={8}
                className="w-72.5 max-w-(--radix-dropdown-menu-content-available-width) rounded-[14px] p-1.5 font-normal tracking-normal"
            >
                {children}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

function Choice({ isChosen, onChoose, children }: { isChosen: boolean; onChoose: () => void; children: ReactNode }) {
    return (
        <DropdownMenuItem role="menuitemradio" aria-checked={isChosen} className="rounded-[9px] px-2.5 py-2 text-[15px]" onSelect={onChoose}>
            <span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
            {isChosen && <Check />}
        </DropdownMenuItem>
    );
}

export function Sentence({ settings, onSettings }: { settings: Settings; onSettings: (target: SettingsTarget) => void }) {
    const { providers } = useStore();
    const { profile, defaultModel, audioMode } = settings;
    const kind = PROFILES[profile].toLowerCase();
    const [verb, heard] = LISTENING[audioMode];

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
            <ModelPicker
                choice={defaultModel}
                onChoose={defaultModel => updateSettings({ defaultModel })}
                onSetUp={provider => onSettings({ page: 'providers', provider })}
            >
                <button type="button" className={PICK}>
                    {choiceName(providers, defaultModel)}
                </button>
            </ModelPicker>{' '}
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
