// @vitest-environment happy-dom
import { DEFAULT_MODELS, type ProviderInfo } from '@earshot/contracts';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { provider, settings } from '../../../test/state.ts';
import { aMoment, button, choose, click, field, open, select, setUp, tearDown } from '../../../test/settings.tsx';
import { updateSettings } from '../../client.ts';
import { getState, setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

/** As the browser does it: `input` while the slider moves, `change` when it is let go. */
const moveSlider = (slider: HTMLInputElement, value: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, value);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
const letGo = (slider: HTMLInputElement) => act(async () => void slider.dispatchEvent(new Event('change', { bubbles: true })));

const codex: ProviderInfo = {
    ...provider,
    id: 'codex',
    name: 'Codex',
    models: [{ id: 'luna', label: 'GPT-6 Luna', efforts: ['low', 'high'], defaultEffort: 'low' }],
};

it('saves a fallback model with its effort, and takes it away again', async () => {
    setState({ providers: [provider, codex] });
    await open('General');
    expect(screen.queryByRole('button', { name: 'Reset fallback model' })).toBe(null);
    await click('Fallback model: None');
    await click('Codex');
    await choose('GPT-6 Luna');
    await choose('High');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([
        [{ fallbackModel: { provider: 'codex', model: 'luna', effort: 'low' } }],
        [{ fallbackModel: { provider: 'codex', model: 'luna', effort: 'high' } }],
    ]);
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await aMoment();
    // Only the list of models is closed.
    expect(button('Fallback model: Codex GPT-6 Luna (High)')).toBeTruthy();
    await click('Reset fallback model');
    expect(updateSettings).toHaveBeenLastCalledWith({ fallbackModel: null });
    expect(document.activeElement).toBe(button('Fallback model: None'));
});

it('the model for new sessions goes back to the first one', async () => {
    await open('General');
    expect(button('Model: Claude m')).toBeTruthy();
    await click('Reset model');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ defaultModel: DEFAULT_MODELS.claude }]]);
    expect(screen.queryByRole('button', { name: 'Reset model' })).toBe(null);
});

it('says when the provider of a model cannot be used, and leads to its page', async () => {
    setState({
        settings: { ...settings, fallbackModel: DEFAULT_MODELS.codex },
        providers: [provider, { ...codex, state: 'signedOut', models: [] }],
    });
    await open('General');
    expect(screen.getByText('. Codex: not signed in')).toBeTruthy();
    await click('Fallback model: Codex gpt-6-luna (Low)');
    await click('Set up Codex');
    await aMoment();
    expect(screen.getByRole('heading', { level: 4, name: 'Codex' })).toBeTruthy();
    expect(document.activeElement).toBe(button('Providers'));
});

it('shows the opacity while the slider moves and saves it when it is let go', async () => {
    setState({ settings: { ...settings, opacity: 0 } });
    await open('General');
    const slider = field('Opacity');
    expect([slider.min, slider.max, slider.value]).toEqual(['0.1', '1', '0.1']);
    expect(screen.getByText('10%')).toBeTruthy();
    for (const value of ['0.5', '0.6']) {
        await moveSlider(slider, value);
        expect(screen.getByRole('main').style.opacity).toBe(value);
        expect(screen.getByText(`${Number(value) * 100}%`)).toBeTruthy();
    }
    // Nothing else may take it for a saved one.
    expect(getState().settings?.opacity).toBe(0);
    expect(updateSettings).not.toHaveBeenCalled();
    await letGo(slider);
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ opacity: 0.6 }]]);
    expect(screen.getByRole('main').style.opacity).toBe('0.6');
});

it('shows its end for a stored value beyond it', async () => {
    setState({ settings: { ...settings, fontSize: 99 } });
    await open('General');
    expect(field('Text size').value).toBe('32');
    expect(screen.getByText('32 px')).toBeTruthy();
});

it('the opacity counts for the dialog too', async () => {
    await open('General');
    expect(screen.getByRole('main').contains(screen.getByRole('dialog'))).toBe(true);
});

it('shows the stored value again when the new one could not be saved', async () => {
    vi.mocked(updateSettings).mockResolvedValue(false);
    await open('General');
    for (const [name, value, stored] of [
        ['Opacity', '0.5', '1'],
        ['Text size', '30', '16'],
    ] as const) {
        await moveSlider(field(name), value);
        await letGo(field(name));
        expect(field(name).value).toBe(stored);
    }
    expect(screen.getByRole('main').style.opacity).toBe('1');
});

it('a late answer to the first save does not move the slider that is dragged again', async () => {
    const saved = Promise.withResolvers<boolean>();
    vi.mocked(updateSettings).mockReturnValueOnce(saved.promise);
    await open('General');
    const slider = field('Opacity');
    await moveSlider(slider, '0.5');
    await letGo(slider);
    await moveSlider(slider, '0.7');
    await act(async () => {
        setState({ settings: { ...settings, opacity: 0.5 } });
        saved.resolve(true);
    });
    expect(slider.value).toBe('0.7');
    expect(screen.getByRole('main').style.opacity).toBe('0.7');
    await letGo(slider);
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ opacity: 0.5 }], [{ opacity: 0.7 }]]);
});

it.each(['Close', 'Providers'])('forgets a slider that was never let go after "%s"', async name => {
    await open('General');
    await moveSlider(field('Opacity'), '0.5');
    expect(screen.getByRole('main').style.opacity).toBe('0.5');
    await click(name);
    expect(screen.getByRole('main').style.opacity).toBe('1');
    expect(updateSettings).not.toHaveBeenCalled();
});

it('the text size goes from 12 to 32 px', async () => {
    await open('General');
    const { min, max, value } = field('Text size');
    expect([min, max, value]).toEqual(['12', '32', '16']);
    expect(screen.getByText('16 px')).toBeTruthy();
});

it('the marker switch saves, and its example shows the marker only while it is on', async () => {
    await open('General');
    const marker = () => screen.getByRole('switch', { name: 'Mark the words to say' });
    const isMarked = () => screen.getByText('Yellow marker').closest('.marked') !== null;
    expect([marker().getAttribute('aria-checked'), isMarked()]).toEqual(['true', true]);
    await act(async () => void fireEvent.click(marker()));
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ marker: false }]]);
    expect([marker().getAttribute('aria-checked'), isMarked()]).toEqual(['false', false]);
});

it('offers the nine themes and saves the chosen one', async () => {
    await open('General');
    expect(field('Theme').querySelectorAll('option')).toHaveLength(9);
    await select('Theme', 'sepia');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ theme: 'sepia' }]]);
    expect(document.documentElement.dataset.theme).toBe('sepia');
});

it('an unknown theme is shown as Dark and not saved', async () => {
    setState({ settings: { ...settings, theme: 'nonsense' } });
    await open('General');
    expect(field('Theme').value).toBe('dark');
    expect(updateSettings).not.toHaveBeenCalled();
});

it('saves the screenshot quality', async () => {
    await open('General');
    expect(field('Screenshot quality').value).toBe('low');
    await select('Screenshot quality', 'high');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ imageQuality: 'high' }]]);
});
