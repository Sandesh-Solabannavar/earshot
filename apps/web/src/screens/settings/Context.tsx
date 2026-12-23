import type { Profile, Settings } from '@earshot/contracts';
import { type FormEvent, useId } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { updateSettings } from '../../client.ts';
import { PROFILES } from '../../view.ts';
import { Page, save } from './rows.tsx';

export type OnDraft = (change: (draft: string | null) => string | null) => void;

export function Context({
    settings,
    draft,
    onDraft,
}: {
    settings: Settings;
    /** The text that is not saved yet, or null. */
    draft: string | null;
    onDraft: OnDraft;
}) {
    const id = useId();

    async function submit(event: FormEvent) {
        event.preventDefault();
        // The text stays when it was refused, or when more was typed in the meantime.
        if (draft !== null && (await updateSettings({ customPrompt: draft }))) onDraft(current => (current === draft ? null : current));
    }

    return (
        <Page title="Context" intro="What kind of call it is, and what the answers should know about you.">
            <RadioGroup
                aria-label="Kind of call"
                className="mt-3 mb-4.5 flex flex-wrap gap-2"
                value={settings.profile}
                onValueChange={value => save({ profile: value as Profile })}
            >
                {Object.entries(PROFILES).map(([id, name]) => (
                    <label
                        key={id}
                        className="relative rounded-lg bg-well px-3.5 py-2 font-semibold text-soft outline-offset-2 outline-ring has-focus-visible:outline-2 has-data-[state=checked]:bg-primary has-data-[state=checked]:text-primary-foreground"
                    >
                        <RadioGroupItem value={id} className="sr-only" />
                        {name}
                    </label>
                ))}
            </RadioGroup>
            <form onSubmit={submit}>
                <label htmlFor={id} className="font-semibold">
                    About you
                </label>
                <Textarea
                    id={id}
                    className="mt-2 field-sizing-fixed h-43 resize-none text-[15px] md:text-[15px]"
                    placeholder="Paste your CV, the job post or your notes"
                    value={draft ?? settings.customPrompt}
                    onChange={({ target }) => onDraft(() => (target.value === settings.customPrompt ? null : target.value))}
                />
                <div className="mt-2 flex items-center justify-between gap-4">
                    <p className="text-sm text-muted-foreground">Used from the next session on. Keep it short.</p>
                    <Button type="submit" variant="secondary" size="sm" disabled={draft === null}>
                        Save
                    </Button>
                </div>
            </form>
        </Page>
    );
}
