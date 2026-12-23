// @vitest-environment happy-dom
import type { ProviderInfo, Settings } from '@earshot/contracts';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, menuItems, openMenu, pick, setUp, tearDown } from '../../../test/settings.tsx';
import { provider, settings } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');

const claude: ProviderInfo = { ...provider, models: [{ id: 'm', label: 'Sonnet 5.6' }] };
const codex: ProviderInfo = {
    ...provider,
    id: 'codex',
    name: 'Codex',
    state: 'signedOut',
    message: 'Codex is not signed in.',
    selectedModel: 'luna',
};
const antigravity: ProviderInfo = { ...provider, id: 'antigravity', name: 'Antigravity', state: 'checking', message: 'Checking...' };

const sentence = () => screen.getByText(/^Help me in/).textContent;
const show = (change: Partial<Settings> = {}) => {
    setState({ providers: [claude, codex, antigravity], settings: { ...settings, ...change } });
    render(<App />);
};

beforeEach(setUp);
afterEach(tearDown);

it.each<[Settings['profile'], string]>([
    ['interview', 'a job interview'],
    ['sales', 'a sales call'],
    ['meeting', 'a business meeting'],
    ['presentation', 'a presentation'],
    ['negotiation', 'a negotiation'],
    ['exam', 'an exam'],
])('says what kind of call it is: %s', (profile, words) => {
    show({ profile });
    expect(sentence()).toBe(`Help me in ${words}, answer with Claude Sonnet 5.6 and listen to the call.`);
});

it.each<[Settings['audioMode'], string]>([
    ['speaker_only', 'listen to the call'],
    ['mic_only', 'listen only to me'],
    ['both', 'listen to the call and me'],
])('says what is listened to: %s', (audioMode, words) => {
    show({ audioMode });
    expect(sentence()).toBe(`Help me in a job interview, answer with Claude Sonnet 5.6 and ${words}.`);
});

it('names the chosen model, by its id when the list does not have it', async () => {
    show({ models: { ...settings.models, claude: 'my-own-model' } });
    expect(sentence()).toContain('answer with Claude my-own-model and');
    await act(async () => setState({ settings, providers: [{ ...claude, models: [] }] }));
    expect(sentence()).toContain('answer with Claude m and');
});

it.each<[string, string, string[], string, Partial<Settings>]>([
    [
        'the kind of call',
        'job interview',
        ['Job interview', 'Sales call', 'Business meeting', 'Presentation', 'Negotiation', 'Exam'],
        'Exam',
        { profile: 'exam' },
    ],
    ['what is listened to', 'the call', ['The call', 'Only me', 'The call and me'], 'Only me', { audioMode: 'mic_only' }],
])('a choice in the sentence saves at once: %s', async (_, name, choices, choice, patch) => {
    show();
    await openMenu(name);
    expect(menuItems().map(({ textContent }) => textContent)).toEqual(choices);
    expect(menuItems().filter(item => item.getAttribute('aria-checked') === 'true')).toEqual([menuItems()[0]]);
    await pick(choice);
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[patch]]);
    await aMoment();
    expect(menuItems()).toEqual([]);
});

it('another provider that is ready is used at once', async () => {
    show();
    await act(async () => setState({ providers: [claude, { ...codex, state: 'ready', models: [{ id: 'luna', label: 'GPT-6 Luna' }] }] }));
    await openMenu('Claude Sonnet 5.6');
    await pick('Codex GPT-6 Luna');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ provider: 'codex' }]]);
    expect(sentence()).toContain('answer with Codex GPT-6 Luna and');
    expect(screen.queryByRole('dialog')).toBe(null);
});

it('a provider that is not signed in opens its page', async () => {
    show();
    await openMenu('Claude Sonnet 5.6');
    expect(menuItems().map(({ textContent }) => textContent)).toEqual([
        'Claude Sonnet 5.6',
        'CodexNot signed in',
        'AntigravityChecking',
        'Models and sign-in',
    ]);
    await pick('CodexNot signed in');
    await aMoment();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 4, name: 'Codex' })).toBeTruthy();
});

it('"Models and sign-in" opens the page of the provider in use', async () => {
    show({ provider: 'codex' });
    await openMenu('Codex luna');
    await pick('Models and sign-in');
    await aMoment();
    expect(button('Codex Not signed in').getAttribute('aria-pressed')).toBe('true');
});

it('the opacity of the window counts for an open menu too', async () => {
    show();
    await openMenu('the call');
    expect(screen.getByRole('menu').closest('main')).toBeTruthy();
});
