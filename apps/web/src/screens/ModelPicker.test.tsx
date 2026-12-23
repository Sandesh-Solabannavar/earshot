// @vitest-environment happy-dom
import type { Model, ModelChoice, ProviderInfo } from '@earshot/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, choose, click, field, setUp, tearDown, type } from '../../test/settings.tsx';
import { provider } from '../../test/state.ts';
import { setState } from '../store.ts';
import { ModelPicker } from './ModelPicker.tsx';

vi.mock('../client.ts');

const model = (id: string, label: string, efforts: string[] = [], defaultEffort: string | null = null): Model => ({
    id,
    label,
    efforts,
    defaultEffort,
});
const claude: ProviderInfo = {
    ...provider,
    models: [model('sonnet', 'Sonnet 5.6', ['low', 'medium', 'xhigh'], 'medium'), model('haiku', 'Haiku 4.5')],
};
const codex: ProviderInfo = {
    ...provider,
    id: 'codex',
    name: 'Codex',
    models: [model('luna', 'GPT-6 Luna', ['low', 'new-level'], 'low')],
};
const antigravity: ProviderInfo = { ...provider, id: 'antigravity', name: 'Antigravity', state: 'signedOut' };
const sonnet: ModelChoice = { provider: 'claude', model: 'sonnet', effort: 'medium' };

const onChoose = vi.fn<(choice: ModelChoice) => void>();
const onSetUp = vi.fn<(id: string) => void>();
const picker = (choice: ModelChoice | null) => (
    <main>
        <ModelPicker choice={choice} onChoose={onChoose} onSetUp={onSetUp}>
            <button type="button">Choose</button>
        </ModelPicker>
    </main>
);
const show = async (choice: ModelChoice | null) => {
    const { rerender } = render(picker(choice));
    await click('Choose');
    return (next: ModelChoice) => rerender(picker(next));
};
/** What a list shows, and which of it is chosen. */
const listed = (name: string) =>
    [...(screen.queryByRole('radiogroup', { name })?.querySelectorAll('[role=radio]') ?? [])].map(radio => [
        radio.closest('label')!.textContent,
        radio.getAttribute('aria-checked') === 'true',
    ]);

beforeEach(() => {
    setUp();
    setState({ providers: [claude, codex, antigravity] });
});
afterEach(tearDown);

it('shows the models of the chosen provider with the efforts of the chosen model', async () => {
    await show(sonnet);
    expect(button('Claude').getAttribute('aria-pressed')).toBe('true');
    expect(listed('Model')).toEqual([
        ['Sonnet 5.6', true],
        ['Haiku 4.5', false],
    ]);
    expect(listed('Effort')).toEqual([
        ['Low', false],
        ['MediumDefault', true],
        ['Extra High', false],
    ]);
    expect(document.activeElement).toBe(field('Search models'));
    expect(screen.getByRole('dialog').closest('main')).toBeTruthy();
});

it('stays open for the effort after a model was chosen', async () => {
    const update = await show(sonnet);
    await click('Codex');
    expect(onChoose).not.toHaveBeenCalled();
    await choose('GPT-6 Luna');
    const luna = { provider: 'codex', model: 'luna', effort: 'low' } as const;
    expect(onChoose).toHaveBeenLastCalledWith(luna);
    update(luna);
    // A level that this app does not know yet keeps its own name.
    await choose('new-level');
    expect(onChoose).toHaveBeenLastCalledWith({ ...luna, effort: 'new-level' });
    await click('Claude');
    await choose('Haiku 4.5');
    const haiku = { provider: 'claude', model: 'haiku', effort: null } as const;
    expect(onChoose).toHaveBeenLastCalledWith(haiku);
    update(haiku);
    expect(listed('Effort')).toEqual([]);
});

it('searches the models of all providers, and Enter takes the first', async () => {
    await show({ ...sonnet, effort: 'xhigh' });
    type('Search models', 'codex LUNA');
    expect(listed('Model')).toEqual([['GPT-6 LunaCodex', false]]);
    const enter = () => act(async () => void fireEvent.keyDown(field('Search models'), { key: 'Enter' }));
    await enter();
    expect(onChoose.mock.calls).toEqual([[{ provider: 'codex', model: 'luna', effort: 'low' }]]);
    // The chosen model keeps its effort.
    type('Search models', 'sonnet');
    await enter();
    expect(onChoose).toHaveBeenCalledOnce();
    type('Search models', 'nothing');
    expect(screen.getByText('No model has this name.')).toBeTruthy();
    await enter();
    expect(onChoose).toHaveBeenCalledOnce();
});

it('shows a chosen model that is not in the list', async () => {
    await show({ provider: 'claude', model: 'my-own', effort: 'medium' });
    expect(listed('Model').at(-1)).toEqual(['my-own', true]);
    expect(listed('Effort')).toEqual([]);
});

it('begins with the first provider that is ready when nothing is chosen', async () => {
    setState({ providers: [{ ...claude, state: 'notInstalled' }, codex] });
    await show(null);
    expect(button('Codex').getAttribute('aria-pressed')).toBe('true');
    expect(listed('Model')).toEqual([['GPT-6 Luna', false]]);
});

it('explains itself when no provider is ready', async () => {
    setState({ providers: [antigravity] });
    await show(null);
    expect(button('Set up Antigravity')).toBeTruthy();
});

it('leads to the settings of a provider that is not ready, once it is closed', async () => {
    await show(sonnet);
    await click('Antigravity Not signed in');
    expect(listed('Model')).toEqual([]);
    await click('Set up Antigravity');
    await aMoment();
    expect(screen.queryByRole('dialog')).toBe(null);
    expect(onSetUp.mock.calls).toEqual([['antigravity']]);
});
