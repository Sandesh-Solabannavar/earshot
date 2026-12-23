import type { Model, ModelChoice, ProviderId, ProviderInfo } from '@earshot/contracts';
import { type ReactNode, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.tsx';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group.tsx';
import { useStore } from '../store.ts';
import { effortName, PROVIDER_STATES } from '../view.ts';

type Listed = Model & { readonly provider: ProviderInfo };

const isUsable = ({ state }: ProviderInfo) => state === 'ready' || state === 'checking';

/** A chosen model that the provider does not list is shown too. */
function modelsOf(provider: ProviderInfo, choice: ModelChoice | null): ReadonlyArray<Listed> {
    const models: ReadonlyArray<Model> = provider.models;
    const isMissing = choice?.provider === provider.id && !models.some(({ id }) => id === choice.model);
    const missing = isMissing ? [{ id: choice.model, label: choice.model, efforts: [], defaultEffort: null }] : [];
    return [...models, ...missing].map(model => ({ ...model, provider }));
}

const Choice = ({ value, children }: { value: string; children: ReactNode }) => (
    <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 wrap-anywhere hover:bg-accent has-data-[state=checked]:font-semibold">
        <RadioGroupItem value={value} />
        {children}
    </label>
);

function Choices({
    choice,
    onChoose,
    onSetUp,
}: {
    choice: ModelChoice | null;
    onChoose: (choice: ModelChoice) => void;
    onSetUp: (id: ProviderId) => void;
}) {
    const { providers } = useStore();
    const [shownId, setShownId] = useState(choice?.provider ?? (providers.find(isUsable) ?? providers[0])?.id);
    const [query, setQuery] = useState('');
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const isSearching = words.length > 0;
    const shown = providers.find(({ id }) => id === shownId);

    const all = providers.filter(isUsable).flatMap(provider => modelsOf(provider, choice));
    const listed = isSearching
        ? all.filter(({ id, label, provider }) => words.every(word => `${provider.name} ${label} ${id}`.toLowerCase().includes(word)))
        : all.filter(({ provider }) => provider.id === shownId);
    const chosen = all.find(({ id, provider }) => id === choice?.model && provider.id === choice.provider);
    const keyOf = ({ id, provider }: Listed) => `${provider.id} ${id}`;

    function choose(model: Listed | undefined) {
        // The chosen one keeps its effort.
        if (model && model !== chosen) onChoose({ provider: model.provider.id, model: model.id, effort: model.defaultEffort });
    }

    return (
        <>
            <div role="group" aria-label="Provider" className="flex w-31 shrink-0 flex-col gap-0.5 overflow-y-auto border-r bg-side p-1.5">
                {providers.map(provider => (
                    <button
                        key={provider.id}
                        type="button"
                        aria-pressed={!isSearching && provider.id === shownId}
                        className="rounded-md px-2 py-1.5 text-left leading-snug font-semibold hover:bg-accent aria-pressed:bg-secondary"
                        onClick={() => {
                            setQuery('');
                            setShownId(provider.id);
                        }}
                    >
                        {provider.name}
                        {provider.state !== 'ready' && (
                            <span className="block text-xs font-normal text-soft"> {PROVIDER_STATES[provider.state]}</span>
                        )}
                    </button>
                ))}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
                <div className="border-b p-1.5">
                    <Input
                        type="search"
                        aria-label="Search models"
                        placeholder="Search models"
                        className="h-8"
                        value={query}
                        onChange={({ target }) => setQuery(target.value)}
                        onKeyDown={event => event.key === 'Enter' && isSearching && choose(listed[0])}
                    />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                    <RadioGroup
                        aria-label="Model"
                        className="gap-0"
                        value={chosen ? keyOf(chosen) : ''}
                        onValueChange={key => choose(listed.find(model => keyOf(model) === key))}
                    >
                        {listed.map(model => (
                            <Choice key={keyOf(model)} value={keyOf(model)}>
                                <span className="min-w-0 flex-1">{model.label}</span>
                                {isSearching && <span className="text-xs font-normal text-soft">{model.provider.name}</span>}
                            </Choice>
                        ))}
                    </RadioGroup>
                    {isSearching && listed.length === 0 && <p className="px-2 py-1.5 text-soft">No model has this name.</p>}
                    {!isSearching && shown && !isUsable(shown) && (
                        <div className="px-2 py-1.5 text-soft">
                            <p>The models appear when {shown.name} is ready.</p>
                            <Button variant="secondary" size="sm" className="mt-2" onClick={() => onSetUp(shown.id)}>
                                Set up {shown.name}
                            </Button>
                        </div>
                    )}
                    {!isSearching && shown?.state === 'checking' && listed.length === 0 && (
                        <p className="px-2 py-1.5 text-soft">Checking {shown.name}...</p>
                    )}
                </div>
            </div>
            {choice && chosen && chosen.efforts.length > 0 && (
                <div className="w-39 shrink-0 overflow-y-auto border-l p-1.5">
                    <p className="px-2 pt-1 pb-1.5 text-xs text-soft">Effort of {chosen.label}</p>
                    <RadioGroup
                        aria-label="Effort"
                        className="gap-0"
                        value={choice.effort ?? ''}
                        onValueChange={effort => onChoose({ ...choice, effort })}
                    >
                        {chosen.efforts.map(effort => (
                            <Choice key={effort} value={effort}>
                                <span className="flex-1">{effortName(effort)}</span>
                                {effort === chosen.defaultEffort && <span className="text-xs font-normal text-soft">Default</span>}
                            </Choice>
                        ))}
                    </RadioGroup>
                </div>
            )}
        </>
    );
}

/** A button that opens all models of all providers, with the effort of the chosen one. It stays open, so that both can be chosen. */
export function ModelPicker({
    choice,
    onChoose,
    onSetUp,
    children,
}: {
    choice: ModelChoice | null;
    onChoose: (choice: ModelChoice) => void;
    /** Shows the settings of a provider that is not ready. */
    onSetUp: (id: ProviderId) => void;
    /** The button. */
    children: ReactNode;
}) {
    const [isOpen, setOpen] = useState(false);
    const toSetUp = useRef<ProviderId>(null);
    const content = useRef<HTMLDivElement>(null);

    return (
        <Popover modal open={isOpen} onOpenChange={setOpen}>
            <PopoverTrigger asChild>{children}</PopoverTrigger>
            <PopoverContent
                ref={content}
                aria-label="Models"
                align="start"
                sideOffset={8}
                collisionPadding={8}
                className="flex h-86 max-h-(--radix-popover-content-available-height) w-130 max-w-(--radix-popover-content-available-width) overflow-hidden rounded-[14px] p-0 text-sm font-normal tracking-normal"
                onOpenAutoFocus={event => {
                    event.preventDefault();
                    content.current!.querySelector('input')!.focus();
                }}
                // Only now the button has the focus, which comes back there after the settings.
                onCloseAutoFocus={() => {
                    if (toSetUp.current) onSetUp(toSetUp.current);
                    toSetUp.current = null;
                }}
            >
                <Choices
                    choice={choice}
                    onChoose={onChoose}
                    onSetUp={id => {
                        toSetUp.current = id;
                        setOpen(false);
                    }}
                />
            </PopoverContent>
        </Popover>
    );
}
