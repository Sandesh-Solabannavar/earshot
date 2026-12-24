import type { Profile, Settings } from '@earshot/contracts';
import { FilePlus } from 'lucide-react';
import { type DragEvent, type FormEvent, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { updateSettings } from '../../client.ts';
import { NOTES_FILES, readNotesFile } from '../../notesFile.ts';
import { getState } from '../../store.ts';
import { articleOf, PROFILES } from '../../view.ts';
import { Page, save } from './rows.tsx';

type Texts = Record<'customPrompt' | 'screenshotPrompt' | Profile, string>;
/** What was typed on this page. It can be as it was saved: a save that still runs may change that. */
export type Draft = Partial<Texts>;
export type OnDraft = (change: (draft: Draft) => Draft) => void;

const textsOf = ({ customPrompt, screenshotPrompt, notes }: Settings): Texts => ({ customPrompt, screenshotPrompt, ...notes });

export const isUnsaved = (draft: Draft, settings: Settings) =>
    Object.entries(draft).some(([key, text]) => text !== textsOf(settings)[key as keyof Texts]);

const EXAMPLES: Record<Profile, string> = {
    interview: 'The job post, the company, questions you expect',
    sales: 'Your product, its prices, who you are calling',
    meeting: 'The agenda, who takes part, what you want to reach',
    presentation: 'Your main message, numbers, questions you expect',
    negotiation: 'Your goal, what you can offer, who the others are',
    exam: 'The subject, the topics, how long answers should be',
};

/** How the last file went, below the box it was for. */
interface Note {
    readonly key: keyof Texts;
    readonly text: string;
    readonly isProblem?: boolean;
}

function Text({
    label,
    hint,
    placeholder,
    value,
    onChange,
    onFiles,
    note,
}: {
    label: string;
    hint: string;
    placeholder: string;
    value: string;
    onChange: (text: string) => void;
    /** Without it, there is no way to load a file. */
    onFiles?: (files: ArrayLike<File>) => void;
    note?: Note | undefined;
}) {
    const id = useId();
    const picker = useRef<HTMLInputElement>(null);
    const [isFileOver, setFileOver] = useState(false);
    // A text that is dragged is for the box itself.
    const isFile = (event: DragEvent) => onFiles !== undefined && event.dataTransfer.types.includes('Files');
    return (
        <>
            <div className="mt-4.5 flex items-end justify-between gap-3">
                <div>
                    <label htmlFor={id} className="block font-semibold">
                        {label}
                    </label>
                    <p id={`${id}-hint`} className="text-sm text-muted-foreground">
                        {hint}
                    </p>
                </div>
                {onFiles && (
                    <>
                        <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            aria-label={`Load from file: ${label}`}
                            title="PDF, text or Markdown"
                            onClick={() => picker.current!.click()}
                        >
                            <FilePlus />
                            Load from file
                        </Button>
                        <input
                            ref={picker}
                            type="file"
                            className="hidden"
                            accept={NOTES_FILES}
                            onChange={({ target }) => {
                                onFiles([...target.files!]);
                                // Otherwise the same file could not be chosen again.
                                target.value = '';
                            }}
                        />
                    </>
                )}
            </div>
            <div className="relative mt-2">
                <Textarea
                    id={id}
                    aria-describedby={`${id}-hint`}
                    className="field-sizing-fixed h-28 resize-none text-[15px] md:text-[15px]"
                    placeholder={placeholder}
                    value={value}
                    onChange={({ target }) => onChange(target.value)}
                    onDragOver={event => {
                        if (!isFile(event)) return;
                        event.preventDefault();
                        setFileOver(true);
                    }}
                    onDragLeave={() => setFileOver(false)}
                    onDrop={event => {
                        if (!isFile(event)) return;
                        event.preventDefault();
                        setFileOver(false);
                        onFiles!(event.dataTransfer.files);
                    }}
                />
                {isFileOver && (
                    <p className="pointer-events-none absolute inset-0 grid place-items-center rounded-md bg-background font-semibold outline-2 outline-offset-2 outline-ring outline-dashed">
                        Drop the file to add its text
                    </p>
                )}
            </div>
            {note && (
                <p role="status" className={`mt-1.5 text-sm wrap-anywhere ${note.isProblem ? 'text-warn' : 'text-soft'}`}>
                    {note.text}
                </p>
            )}
        </>
    );
}

export function Context({ settings, draft, onDraft }: { settings: Settings; draft: Draft; onDraft: OnDraft }) {
    const { profile, notes } = settings;
    const kind = PROFILES[profile].toLowerCase();
    const texts = { ...textsOf(settings), ...draft };
    const [note, setNote] = useState<Note>();
    const noteFor = (key: keyof Texts) => (note?.key === key ? note : undefined);
    const change = (key: keyof Texts) => (text: string) => onDraft(draft => ({ ...draft, [key]: text }));

    const load = (key: keyof Texts) => async (files: ArrayLike<File>) => {
        const file = files[0];
        if (!file) return;
        if (files.length > 1) return setNote({ key, text: 'Drop one file at a time.', isProblem: true });
        setNote({ key, text: `Reading ${file.name}...` });
        const notes = await readNotesFile(file);
        if ('problem' in notes) return setNote({ key, text: notes.problem, isProblem: true });
        onDraft(draft => {
            // The settings of this moment: they can have been saved since the file was chosen.
            const before = (draft[key] ?? textsOf(getState().settings!)[key]).trimEnd();
            return { ...draft, [key]: before ? `${before}\n\n${notes.text}` : notes.text };
        });
        setNote({ key, text: `Added the text of ${file.name}. Check it, then save.` });
    };

    async function submit(event: FormEvent) {
        event.preventDefault();
        const { customPrompt, screenshotPrompt, ...notes } = texts;
        if (!(await updateSettings({ customPrompt, screenshotPrompt, notes }))) return;
        setNote(undefined);
        // What was typed in the meantime stays.
        onDraft(current => Object.fromEntries(Object.entries(current).filter(([key, text]) => text !== texts[key as keyof Texts])));
    }

    return (
        <Page title="Context" intro="What the answers should know about you and the call.">
            <form onSubmit={submit}>
                <Text
                    label="About you"
                    hint="Used in every call"
                    placeholder="Paste your CV or a few lines about yourself"
                    value={texts.customPrompt}
                    onChange={change('customPrompt')}
                    onFiles={load('customPrompt')}
                    note={noteFor('customPrompt')}
                />
                <RadioGroup
                    aria-label="Kind of call"
                    className="mt-5 flex flex-wrap gap-2"
                    value={profile}
                    onValueChange={value => save({ profile: value as Profile })}
                >
                    {Object.entries(PROFILES).map(([id, name]) => (
                        <label
                            key={id}
                            className="group relative flex items-center gap-1.75 rounded-lg bg-well px-3.5 py-2 font-semibold text-soft outline-offset-2 outline-ring has-focus-visible:outline-2 has-data-[state=checked]:bg-primary has-data-[state=checked]:text-primary-foreground"
                        >
                            <RadioGroupItem value={id} className="sr-only" />
                            {name}
                            {notes[id as Profile].trim() && (
                                <span className="size-1.5 rounded-full bg-ok group-has-data-[state=checked]:bg-current">
                                    <span className="sr-only">has notes</span>
                                </span>
                            )}
                        </label>
                    ))}
                </RadioGroup>
                <Text
                    // A new one for each kind, so that Undo does not bring back the text of another.
                    key={profile}
                    label={`Only for ${articleOf(kind)} ${kind}`}
                    hint="Never used in another kind of call"
                    placeholder={EXAMPLES[profile]}
                    value={texts[profile]}
                    onChange={change(profile)}
                    onFiles={load(profile)}
                    note={noteFor(profile)}
                />
                <Text
                    label="For screenshots"
                    hint="Used with every screenshot, in every kind of call"
                    placeholder="How to answer, such as: only the code, in Python"
                    value={texts.screenshotPrompt}
                    onChange={change('screenshotPrompt')}
                />
                <div className="mt-2 flex items-center justify-between gap-4">
                    <p className="text-sm text-muted-foreground">Used from the next session on. Keep it short.</p>
                    <Button type="submit" variant="secondary" size="sm" disabled={!isUnsaved(draft, settings)}>
                        Save
                    </Button>
                </div>
            </form>
        </Page>
    );
}
