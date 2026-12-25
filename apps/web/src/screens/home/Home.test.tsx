// @vitest-environment happy-dom
import { DEFAULT_KEYBINDS, DEFAULT_MODELS, NO_NOTES, type ProviderInfo, type Settings } from '@earshot/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, field, minimize, quit, setListed, setUp, tearDown } from '../../../test/settings.tsx';
import { idle, provider, settings } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { loadUsage, updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

const change = (state: Parameters<typeof setState>[0]) => act(async () => setState(state));
const page = () => screen.getByRole('heading', { level: 3 }).textContent;

it('says what is ready', () => {
    render(<App />);
    expect(screen.getByText('Claude is signed in')).toBeTruthy();
    expect(screen.getByText('OpenAI key saved for listening')).toBeTruthy();
    expect(button('Start session').disabled).toBe(false);
});

it('what is missing links to its page', async () => {
    const codex: ProviderInfo = { ...provider, id: 'codex', name: 'Codex', state: 'signedOut', message: 'Run "codex login".' };
    setState({ providers: [provider, codex], settings: { ...settings, defaultModel: DEFAULT_MODELS.codex, transcriptionProvider: 'groq' } });
    render(<App />);
    expect(button('Start session').disabled).toBe(true);
    await click('Add a Groq key');
    expect(page()).toBe('Listening');
    await click('Close');
    await click('Sign in to Codex');
    expect(page()).toBe('Providers');
    expect(button(/^Codex/).getAttribute('aria-pressed')).toBe('true');
});

it('says how far the speech model on this computer is, and starts only when it is ready and knows the language', async () => {
    const local: Settings = { ...settings, transcriptionProvider: 'local', hasKey: { openai: false, groq: false } };
    const model = (status: 'missing' | 'loading' | 'ready', megabytes = 0) =>
        act(async () => setState({ speechModel: { status, megabytes, error: '' } }));
    const canStart = () => [button('Start session').disabled, button('Test the sound').disabled].every(isOff => !isOff);
    setState({ settings: local });
    render(<App />);
    expect(canStart()).toBe(false);
    await click('Download the speech model');
    expect(screen.getByRole('heading', { name: 'Listening' })).toBeTruthy();
    await click('Close');

    await model('loading', 141);
    expect(screen.getByText('Downloading the speech model, 42%')).toBeTruthy();
    expect(canStart()).toBe(false);
    await model('ready', 335);
    expect(screen.getByText('Speech model ready on this computer')).toBeTruthy();
    expect(canStart()).toBe(true);

    await act(async () => setState({ settings: { ...local, language: 'hi-IN' } }));
    expect(button('Choose another service for Hindi')).toBeTruthy();
    expect(canStart()).toBe(false);
});

it('says which notes the answers use, and leads to those that are missing', async () => {
    const notes = { ...NO_NOTES, interview: 'The job post', exam: ' \n' };
    setState({ settings: { ...settings, notes } });
    render(<App />);
    expect(screen.getByText('Answers use your job interview notes')).toBeTruthy();
    await change({ settings: { ...settings, notes, customPrompt: 'Me' } });
    expect(screen.getByText('Answers use About you and your job interview notes')).toBeTruthy();
    await change({ settings: { ...settings, notes, profile: 'exam' } });
    expect(screen.queryByText(/Answers use/)).toBe(null);
    await click('Add notes for an exam');
    expect(page()).toBe('Context');
    expect(field('Only for an exam')).toBeTruthy();
});

it('says that the full text will be saved only while that is on, and leads to the setting', async () => {
    render(<App />);
    expect(screen.queryByRole('button', { name: /full text/ })).toBe(null);
    await change({ settings: { ...settings, fullText: true }, error: 'Something else.' });
    await click('The full text of the call will be saved');
    expect(page()).toBe('Your data');
});

it('on Windows a switch takes the app off the taskbar at once, in a call or not, and Home warns while it is off', async () => {
    const { rerender } = render(<App />);
    expect(screen.queryByRole('switch')).toBe(null);
    vi.stubGlobal('desktop', { ...window.desktop, isWindows: true });
    rerender(<App />);
    const hide = () => screen.getByRole('switch', { name: 'Hide from Alt+Tab and the taskbar' });
    const flip = () => act(async () => void fireEvent.click(hide()));
    const warning = () => screen.queryByText('If you share your whole screen, others can see Earshot’s name and icon.');
    expect(hide().getAttribute('aria-checked')).toBe('true');
    expect(warning()).toBe(null);
    expect(setListed).toHaveBeenLastCalledWith(false);

    await flip();
    expect(updateSettings).toHaveBeenLastCalledWith({ hideFromTaskbar: false });
    expect(warning()).toBeTruthy();
    expect(setListed).toHaveBeenLastCalledWith(true);
    setListed.mockClear();
    await change({ session: { ...idle, status: 'starting' } });
    await change({ session: idle });
    expect(setListed).not.toHaveBeenCalledWith(false);

    await flip();
    expect(warning()).toBe(null);
    expect(setListed).toHaveBeenLastCalledWith(false);
});

it('a provider that is still checked can start already', async () => {
    setState({ providers: [{ ...provider, state: 'checking', message: 'Checking...' }] });
    render(<App />);
    expect(screen.getByText('Checking Claude...')).toBeTruthy();
    expect(screen.queryByText('Claude is signed in')).toBe(null);
    expect(button('Start session').disabled).toBe(false);
});

it('says so while there is no connection', async () => {
    render(<App />);
    await change({ isConnected: false });
    expect(screen.getByText('Connecting...')).toBeTruthy();
    expect(button('Start session').disabled).toBe(true);
    await change({ settings: null });
    expect(screen.getByText('Connecting...')).toBeTruthy();
});

it('an error stands in place of what is ready, and what is missing stays', async () => {
    render(<App />);
    await change({ session: { ...idle, message: 'Claude is signed out.', isError: true } });
    expect(screen.getByRole('alert').textContent).toBe('Claude is signed out.');
    expect(screen.queryByText('Claude is signed in')).toBe(null);
    await change({ settings: { ...settings, hasKey: { openai: false, groq: false } }, error: 'Could not save.' });
    expect(screen.getByRole('alert').textContent).toBe('Could not save.');
    expect(button('Add an OpenAI key')).toBeTruthy();
});

it('Start shows the current key combination', async () => {
    render(<App />);
    expect(button('Start session').textContent).toBe('Start sessionCtrl + ↵');
    await change({ settings: { ...settings, keybinds: { ...DEFAULT_KEYBINDS, nextStep: 'Alt+S' } } });
    expect(button('Start session').textContent).toBe('Start sessionAlt + S');
});

it('has buttons for the window, but not in a browser', async () => {
    const { unmount } = render(<App />);
    await click('Minimise');
    expect(minimize).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    await click('Close');
    expect(quit).toHaveBeenCalledOnce();
    unmount();

    vi.stubGlobal('desktop', undefined);
    render(<App />);
    expect(screen.queryByRole('button', { name: 'Minimise' })).toBe(null);
    expect(screen.queryByRole('button', { name: 'Close' })).toBe(null);
});

it('says when another program uses keys of the shortcuts, and leads to them', async () => {
    let tell = (_keybinds: string[]) => {};
    window.desktop!.onTaken = listener => ((tell = listener), () => {});
    render(<App />);
    expect(screen.queryByText(/taken/)).toBe(null);
    await act(async () => tell(['Ctrl+M', 'Ctrl+\\']));
    expect(button('2 shortcuts are taken by other programs')).toBeTruthy();
    // Ctrl+J is from an earlier set of shortcuts.
    await act(async () => tell(['Ctrl+Enter', 'Ctrl+J']));
    await click('Ctrl + ↵ is taken by another program');
    expect(page()).toBe('Shortcuts');
});

const usage = (percentLeft: number, resetsAt: number | null = new Date().setHours(23, 59, 0, 0)) => ({
    usage: { provider: 'claude', model: 'm', askedAt: 0, left: { percentLeft, resetsAt } } as const,
});
const codex: ProviderInfo = { ...provider, id: 'codex', name: 'Codex' };
const withFallback = { ...settings, fallbackModel: DEFAULT_MODELS.codex };

it('asks for the usage of the default model, also after it was changed, and shows what is left', async () => {
    render(<App />);
    expect(loadUsage).toHaveBeenLastCalledWith(settings.defaultModel);
    await change(usage(62));
    expect(screen.getByText('Claude is signed in, 62% of usage left, renews at 23:59')).toBeTruthy();
    expect(screen.queryByText('Set a fallback model')).toBe(null);
    const count = vi.mocked(loadUsage).mock.calls.length;
    await change({ settings: { ...settings, defaultModel: { ...settings.defaultModel, effort: 'high' } } });
    expect(loadUsage).toHaveBeenCalledTimes(count);
    await change({ settings: { ...settings, defaultModel: { ...settings.defaultModel, model: 'other' } } });
    expect(loadUsage).toHaveBeenLastCalledWith({ ...settings.defaultModel, model: 'other' });
    // What is known is of the model before.
    expect(screen.getByText('Claude is signed in')).toBeTruthy();
    await change({ settings });
    expect(screen.getByText(/62%/)).toBeTruthy();
    // Nobody knows it.
    await change({ usage: { ...usage(0).usage, left: null } });
    expect(screen.getByText('Claude is signed in')).toBeTruthy();
});

it('asks for the usage again after a lost connection', async () => {
    render(<App />);
    await change({ isConnected: false });
    const count = vi.mocked(loadUsage).mock.calls.length;
    await change({ isConnected: true });
    expect(loadUsage).toHaveBeenCalledTimes(count + 1);
});

it('does not ask before the provider is ready', () => {
    vi.mocked(loadUsage).mockClear();
    setState({ providers: [{ ...provider, state: 'checking' }] });
    render(<App />);
    expect(loadUsage).not.toHaveBeenCalled();
});

it('warns when little usage is left, and leads to the fallback model when there is none', async () => {
    render(<App />);
    await change(usage(11));
    expect(screen.getByText(/^Claude is signed in, 11%/)).toBeTruthy();
    await change(usage(10));
    expect(screen.getByText('Claude has 10% of usage left, renews at 23:59')).toBeTruthy();
    await change({ settings: withFallback, providers: [provider, codex] });
    expect(screen.queryByText('Set a fallback model')).toBe(null);
    await change({ settings, ...usage(0) });
    expect(screen.getByText('Claude has no usage left, renews at 23:59')).toBeTruthy();
    await click('Set a fallback model');
    expect(page()).toBe('General');
});

it('says that the fallback model answers only when it can', async () => {
    setState({ settings: withFallback, providers: [provider, codex], ...usage(0) });
    render(<App />);
    expect(screen.getByText('Claude has no usage left, renews at 23:59. Your fallback model answers until then.')).toBeTruthy();
    await change(usage(0, null));
    expect(screen.getByText('Claude has no usage left. Your fallback model answers.')).toBeTruthy();
    await change({ providers: [provider, { ...codex, state: 'signedOut' }] });
    expect(screen.getByText('Claude has no usage left')).toBeTruthy();
    // The same subscription.
    await change({ settings: { ...settings, fallbackModel: { ...settings.defaultModel, model: 'other' } } });
    expect(screen.getByText('Claude has no usage left')).toBeTruthy();
});
