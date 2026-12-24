// @vitest-environment happy-dom
import { DEFAULT_MODELS, type HotkeyAction, type ProviderInfo, type Settings } from '@earshot/contracts';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, click, field, minimize, select, setUp, tearDown, type } from '../../test/settings.tsx';
import { idle, provider, settings } from '../../test/state.ts';
import { App } from '../App.tsx';
import { downloadSpeechModel, removeSpeechModel, setKey, startSession, updateSettings } from '../client.ts';
import { getState, setState } from '../store.ts';

vi.mock('../client.ts');

const TITLE = 'Set up once, then just start.';
const codex: ProviderInfo = { ...provider, id: 'codex', name: 'Codex', state: 'signedOut', signInCommand: 'codex login' };
const antigravity: ProviderInfo = { ...provider, id: 'antigravity', name: 'Antigravity', signInCommand: 'agy' };
const fresh: Settings = { ...settings, onboarded: false, hasKey: { openai: false, groq: false } };

const isShown = () => screen.queryByRole('heading', { name: TITLE }) !== null;
const change = (state: Parameters<typeof setState>[0]) => act(async () => setState(state));
const answerWith = () => screen.queryByRole<HTMLSelectElement>('combobox', { name: 'Answer with' });
const options = () => [...answerWith()!.options].map(({ textContent }) => textContent);
/** The sentence below a heading. */
const said = (heading: string) => screen.getByRole('heading', { name: heading }).parentElement!.querySelector('[role=status]')!.textContent;
/** The words for the sign beside a heading. */
const sign = (heading: string) => screen.getByRole('heading', { name: heading }).closest('section')!.querySelector('.sr-only')!.textContent;
const done = (heading: string) => sign(heading) === 'Done';

beforeEach(() => {
    setUp();
    setState({ settings: fresh, providers: [provider, codex, antigravity] });
});
afterEach(tearDown);

it('is shown only until onboarded', async () => {
    const hotkeys: ((action: HotkeyAction) => void)[] = [];
    window.desktop!.onHotkey = listener => (hotkeys.push(listener), () => {});
    setState({ settings: { ...fresh, hasKey: settings.hasKey } });
    render(<App />);
    expect(isShown()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull();
    button('Minimise').click();
    expect(minimize).toHaveBeenCalledTimes(1);

    await act(async () => hotkeys.forEach(press => press('nextStep')));
    expect(startSession).not.toHaveBeenCalled();

    // A running session wins.
    await change({ session: { ...idle, status: 'listening', startedAt: 1 } });
    expect(isShown()).toBe(false);
    await change({ session: idle });
    expect(isShown()).toBe(true);

    await change({ settings });
    expect(isShown()).toBe(false);
    expect(button('Start session')).toBeTruthy();
});

it('says when the server is gone', async () => {
    render(<App />);
    expect(screen.queryByText('Connecting...')).toBeNull();
    await change({ isConnected: false });
    expect(screen.getByText('Connecting...')).toBeTruthy();
});

it('needs nothing to go on', async () => {
    setState({ providers: [{ ...provider, state: 'signedOut' }, codex, { ...antigravity, state: 'notInstalled' }] });
    render(<App />);
    expect(said('Answers')).toBe('No provider is ready on this computer yet. Antigravity: not installed.');
    expect(answerWith()).toBeNull();
    expect(done('Answers')).toBe(false);
    expect(done('Listening')).toBe(false);

    await click('Go to Home');

    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ onboarded: true, customPrompt: '' });
    expect(isShown()).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('main'));
});

it('saves About you and onboarded together', async () => {
    setState({ settings: { ...fresh, customPrompt: 'Old notes' } });
    render(<App />);
    expect(field('About you').value).toBe('Old notes');
    type('About you', 'New notes');

    // One text, also when the settings open over it.
    await click('Set up Codex');
    await click(/^Context/);
    const inSettings = within(screen.getByRole('dialog')).getByLabelText<HTMLTextAreaElement>('About you');
    expect(inSettings.value).toBe('New notes');
    fireEvent.change(inSettings, { target: { value: 'Newer notes' } });
    type('Only for a job interview', 'The job post');
    await click('Close');
    await aMoment();
    expect(field('About you').value).toBe('Newer notes');

    await click('Go to Home');

    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ onboarded: true, customPrompt: 'Newer notes' });
    await click('Settings');
    // This page does not show the notes, so it does not save or drop them either.
    await click('Context (not saved)');
    expect(field('About you').value).toBe('Newer notes');
    expect(field('Only for a job interview').value).toBe('The job post');
});

it('stays when the save was refused', async () => {
    let answer!: () => void;
    vi.mocked(updateSettings).mockImplementation(
        () => new Promise(resolve => (answer = () => (setState({ error: 'Could not save. Check the disk.' }), resolve(false))))
    );
    render(<App />);
    type('About you', 'My notes');

    await click('Go to Home');
    await click('Go to Home');
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(button('Go to Home').getAttribute('aria-disabled')).toBe('true');

    await act(async () => answer());
    expect(screen.getByRole('alert').textContent).toBe('Could not save. Check the disk.');
    expect(isShown()).toBe(true);
    expect(field('About you').value).toBe('My notes');
    expect(button('Go to Home').getAttribute('aria-disabled')).toBe('false');
});

it('shows what is ready while the check is still running', async () => {
    setState({ providers: [provider, { ...codex, state: 'checking' }, { ...antigravity, state: 'checking' }] });
    render(<App />);
    expect(said('Answers')).toBe('Claude is signed in on this computer. Checking Codex and Antigravity...');
    expect(options()).toEqual(['Answer with Claude']);
    expect(done('Answers')).toBe(true);
    expect(screen.queryByRole('button', { name: /^Set up/ })).toBeNull();

    await change({ providers: [provider, codex, antigravity] });
    expect(said('Answers')).toBe('Claude and Antigravity are signed in on this computer. Codex is not.');
    expect(options()).toEqual(['Answer with Claude', 'Answer with Antigravity']);
    expect(button('Set up Codex')).toBeTruthy();
});

it('names who is signed out while others are still checked', async () => {
    setState({ providers: [{ ...provider, state: 'signedOut' }, codex, { ...antigravity, state: 'checking' }] });
    render(<App />);
    expect(said('Answers')).toBe('Claude and Codex are not signed in on this computer. Checking Antigravity...');
});

it('About you is optional, and never says that it is done or missing', async () => {
    render(<App />);
    expect(sign('About you (optional)')).toBe('Optional');
    type('About you', 'My notes');
    expect(sign('About you (optional)')).toBe('Filled in');
});

it('a key that is saved late does not take the focus from another field', async () => {
    let answer!: () => void;
    vi.mocked(setKey).mockImplementation(() => new Promise(resolve => (answer = () => resolve(true))));
    render(<App />);
    type('OpenAI key', 'sk-secret');
    await click('Save key');
    field('About you').focus();
    await act(async () => answer());
    expect(field('OpenAI key').value).toBe('');
    expect(document.activeElement).toBe(field('About you'));
});

it('saves a ready provider at once, and checks Answers only for the chosen one', async () => {
    setState({ providers: [{ ...provider, state: 'signedOut' }, codex, antigravity] });
    render(<App />);
    expect(done('Answers')).toBe(false);
    expect(answerWith()!.value).toBe('');

    await select('Answer with', 'antigravity');

    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ defaultModel: DEFAULT_MODELS.antigravity });
    expect(done('Answers')).toBe(true);
    expect(options()).toEqual(['Answer with Antigravity']);
});

it('checks Listening once a key of the chosen service is saved', async () => {
    render(<App />);
    type('OpenAI key', 'sk-secret');
    await click('Save key');

    expect(setKey).toHaveBeenCalledExactlyOnceWith('openai', 'sk-secret');
    expect(done('Listening')).toBe(true);
    expect(said('Listening')).toBe('The OpenAI key is saved on this computer.');
    expect(field('OpenAI key').value).toBe('');
    expect(document.activeElement).toBe(field('OpenAI key'));

    await select('Service', 'groq');
    expect(getState().settings!.transcriptionProvider).toBe('groq');
    expect(done('Listening')).toBe(false);
    expect(field('Groq key').value).toBe('');
});

it('Listening can download the speech model for this computer, and is checked once it is there', async () => {
    const model = (change: object) => act(async () => setState({ speechModel: { status: 'missing', megabytes: 0, error: '', ...change } }));
    setState({ settings: { ...fresh, transcriptionProvider: 'local' } });
    render(<App />);
    expect(said('Listening')).toBe('Turns the sound of the call into text on this computer, for free. It needs a download of 335 MB, once.');
    expect(screen.queryByLabelText('OpenAI key')).toBeNull();
    await click('Download');
    expect(downloadSpeechModel).toHaveBeenCalledTimes(1);
    await model({ status: 'loading', megabytes: 100 });
    expect(screen.getByText('Downloading, 100 of 335 MB. You can go on in the meantime.')).toBeTruthy();
    await click('Cancel');
    expect(removeSpeechModel).toHaveBeenCalledTimes(1);
    await model({ error: 'The download stopped.' });
    expect(screen.getByRole('alert').textContent).toBe('The download stopped.');
    expect(button('Try again')).toBeTruthy();
    expect(done('Listening')).toBe(false);
    await model({ status: 'ready', megabytes: 335 });
    expect(done('Listening')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    // The button that had the focus is gone.
    expect(document.activeElement).toBe(field('Service'));
});

it('Set up opens the page of that provider', async () => {
    render(<App />);
    await click('Set up Codex');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(button('Codex Not signed in').getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await aMoment();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(isShown()).toBe(true);
});
