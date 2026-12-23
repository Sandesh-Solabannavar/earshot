import type { Settings } from '@earshot/contracts';
import type { UpdateState } from '@earshot/desktop';
import { useEffect, useId } from 'react';
import { Switch } from '@/components/ui/switch.tsx';
import { updateSettings } from '../../client.ts';
import { useStore } from '../../store.ts';
import { THEMES, themeOf } from '../../view.ts';
import { UpdateButton } from '../UpdateButton.tsx';
import { Page, Row, save, Section, SelectRow } from './rows.tsx';

/** Below this nobody could find the slider again. */
export const MIN_OPACITY = 0.1;

const IMAGE_QUALITIES: Record<Settings['imageQuality'], string> = { high: 'High', medium: 'Medium', low: 'Low' };

/** What the sliders show until it is saved, apart from the stored settings. */
export type Dragged = { readonly [name in 'opacity' | 'fontSize']?: number };
export type OnDrag = (change: (dragged: Dragged) => Dragged) => void;

/** The change is seen at once, and saved when the slider is let go. */
function SliderRow({
    label,
    hint,
    name,
    settings,
    dragged,
    onDrag,
    min,
    max,
    step,
    format,
}: {
    label: string;
    hint: string;
    name: keyof Dragged;
    settings: Settings;
    dragged: Dragged;
    onDrag: OnDrag;
    min: number;
    max: number;
    step: number;
    format: (value: number) => string;
}) {
    const id = useId();
    const value = Math.min(max, Math.max(min, dragged[name] ?? settings[name]));

    async function saveValue(value: number) {
        await updateSettings({ [name]: value });
        // From here on the stored value counts, also when this one was refused. Not while the slider is somewhere else already.
        onDrag(current => (current[name] === value ? { ...current, [name]: undefined } : current));
    }

    return (
        <Row label={label} hint={hint} controlId={id}>
            <input
                id={id}
                type="range"
                className="w-38 accent-primary"
                aria-valuetext={format(value)}
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={({ target }) => onDrag(current => ({ ...current, [name]: Number(target.value) }))}
                // The browser's own `change`. React's onChange is its `input`.
                ref={input => {
                    const onChange = () => void saveValue(Number(input!.value));
                    input!.addEventListener('change', onChange);
                    return () => input!.removeEventListener('change', onChange);
                }}
            />
            <span aria-hidden className="w-11 text-right text-soft tabular-nums">
                {format(value)}
            </span>
        </Row>
    );
}

const UPDATE_HINTS: Record<UpdateState['status'], string> = {
    off: 'This copy of the app cannot update itself',
    idle: 'Looks for a new version every hour',
    checking: 'Looking for a new version...',
    newest: 'This is the newest version',
    available: 'A new version is available',
    downloading: 'You can go on working',
    downloaded: 'The new version is ready',
    installing: 'The app starts again in a moment',
};

function UpdateRow({ update }: { update: UpdateState }) {
    const hint = update.error ? (
        <span role="alert" className="text-destructive">
            {update.error}
        </span>
    ) : (
        UPDATE_HINTS[update.status]
    );
    return (
        <Row label={`Earshot ${update.current}`} hint={hint}>
            {update.status !== 'off' && <UpdateButton update={update} />}
        </Row>
    );
}

export function General({ settings, dragged, onDrag }: { settings: Settings; dragged: Dragged; onDrag: OnDrag }) {
    const markerId = useId();
    const { update } = useStore();
    const slider = { settings, dragged, onDrag };

    // A slider that was never let go was never saved.
    useEffect(() => () => onDrag(() => ({})), [onDrag]);

    return (
        <Page title="General">
            <Section title="Answers">
                <Row
                    label="Mark the words to say"
                    hint={
                        <span className={settings.marker ? 'marked' : undefined}>
                            <strong className="font-semibold text-foreground">Yellow marker</strong> on the most important words of each answer
                        </span>
                    }
                    controlId={markerId}
                >
                    <Switch id={markerId} checked={settings.marker} onCheckedChange={marker => save({ marker })} />
                </Row>
                <SliderRow
                    {...slider}
                    label="Text size"
                    hint="Only the answers during a call"
                    name="fontSize"
                    min={12}
                    max={32}
                    step={1}
                    format={value => `${value} px`}
                />
                <SelectRow
                    label="Screenshot quality"
                    hint="Lower is faster, higher reads small text better"
                    value={settings.imageQuality}
                    options={Object.entries(IMAGE_QUALITIES)}
                    onChange={value => save({ imageQuality: value as Settings['imageQuality'] })}
                />
            </Section>
            <Section title="Window">
                <SelectRow
                    label="Theme"
                    hint="Colors of the whole app"
                    value={themeOf(settings.theme)}
                    options={Object.entries(THEMES)}
                    onChange={theme => save({ theme })}
                />
                <SliderRow
                    {...slider}
                    label="Opacity"
                    hint="Lower lets the call show through"
                    name="opacity"
                    min={MIN_OPACITY}
                    max={1}
                    step={0.01}
                    format={value => `${Math.round(value * 100)}%`}
                />
            </Section>
            {update && (
                <Section title="Version">
                    <UpdateRow update={update} />
                </Section>
            )}
        </Page>
    );
}
