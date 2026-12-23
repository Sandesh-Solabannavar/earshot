// @vitest-environment happy-dom
import type { ProviderInfo } from '@earshot/contracts';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, choose, click, field, open, setUp, tearDown, type } from '../../../test/settings.tsx';
import { provider, settings } from '../../../test/state.ts';
import { cancelSignIn, refreshProviders, signIn, updateSettings } from '../../client.ts';
import { getState, setState } from '../../store.ts';

vi.mock('../../client.ts');

const COMMAND = 'CODEX_HOME="/home/me/x" codex login';
const claude: ProviderInfo = { ...provider, message: 'Ready', models: [{ id: 'm', label: 'Model M' }] };
const codex: ProviderInfo = {
    ...provider,
    id: 'codex',
    name: 'Codex',
    state: 'signedOut',
    message: 'Codex is not signed in for this app.',
    signInCommand: COMMAND,
    selectedModel: 'gpt',
};
const antigravity: ProviderInfo = { ...claude, id: 'antigravity', name: 'Antigravity' };
/** Shows the page with this Codex on it. */
const openCodex = async (change: Partial<ProviderInfo> = {}) => {
    setState({ providers: [claude, { ...codex, ...change }, antigravity] });
    await open('Providers');
    await click(/^Codex/);
};
const radios = () => screen.queryAllByRole('radio').map(radio => [radio.closest('label')!.textContent, radio.getAttribute('aria-checked')]);
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
    setUp();
    setState({ providers: [claude, codex, antigravity] });
    writeText.mockResolvedValue();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(() => {
    vi.useRealTimers();
    tearDown();
});

it('looking at a provider does not choose it', async () => {
    await open('Providers');
    expect(button('Claude In use').getAttribute('aria-pressed')).toBe('true');
    await click('Codex Not signed in');
    expect(button('Codex Not signed in').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Use Codex for answers')).toBeTruthy();
    expect(updateSettings).not.toHaveBeenCalled();

    await click('Use');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ provider: 'codex' }]]);
    // The keyboard goes on where it was.
    expect(document.activeElement).toBe(button('In use'));
    await click('In use');
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(button('Claude Ready')).toBeTruthy();
});

it.each<[ProviderInfo['state'], string]>([
    ['checking', 'Checking'],
    ['ready', 'Ready'],
    ['notInstalled', 'Not installed'],
    ['signedOut', 'Not signed in'],
    ['noSandbox', 'No sandbox'],
    ['failed', 'Not ready'],
])('says the state "%s" in words, also of the one in use when it cannot be used', async (state, word) => {
    setState({ settings: { ...settings, provider: 'codex' } });
    await openCodex({ state });
    expect(button(`Codex ${state === 'ready' ? 'In use' : word}`)).toBeTruthy();
    expect(button('Claude Ready')).toBeTruthy();
});

it('shows what the server says about a problem as text, and checks again only when no check runs', async () => {
    await openCodex({ message: 'No <b>luck</b>.' });
    expect(screen.getByText(/No <b>luck<\/b>\./)).toBeTruthy();
    await click('Check again');
    expect(refreshProviders).toHaveBeenCalledOnce();
    await act(async () => setState({ providers: [{ ...claude, state: 'checking' }, codex, antigravity] }));
    await click('Check again');
    expect(refreshProviders).toHaveBeenCalledOnce();
});

it.each([
    ['signedOut', 'Not signed in'],
    ['failed', 'Not ready'],
] as const)('leaves out a message that only repeats the command below it: %s', async (state, word) => {
    await openCodex({ state, message: `Something. Run ${COMMAND} in a terminal.` });
    expect(screen.getAllByText(COMMAND, { exact: false })).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe(word);
    expect(screen.getByText(/Run this in a terminal, then check again\./)).toBeTruthy();
});

it.each([
    ['Codex', codex],
    ['Antigravity', antigravity],
])('without a command signs in to %s with a button, which cancels while it waits', async (name, info) => {
    setState({ providers: [claude, { ...info, state: 'signedOut', message: 'Not signed in here.', signInCommand: null }] });
    await open('Providers');
    await click(new RegExp(`^${name} `));
    expect(screen.getByText(`This app keeps its own ${name} sign-in. Your browser opens for it.`)).toBeTruthy();
    expect(screen.queryByText(/Not signed in here/)).toBe(null);
    expect(screen.queryByRole('button', { name: 'Copy' })).toBe(null);
    await click('Sign in');
    expect(vi.mocked(signIn).mock.calls).toEqual([[info.id]]);

    await act(async () => setState({ signingIn: info.id }));
    expect(screen.getByText(/Waiting for you/)).toBeTruthy();
    // The keyboard stays where it was.
    expect(document.activeElement).toBe(button('Cancel'));
    await click('Cancel');
    expect(cancelSignIn).toHaveBeenCalledOnce();
    expect(signIn).toHaveBeenCalledOnce();
    // Another provider does not wait.
    await act(async () => setState({ signingIn: 'claude' }));
    expect(button('Sign in')).toBeTruthy();
    await act(async () => setState({ signingIn: null }));
});

it('on Windows names PowerShell for a command', async () => {
    Object.assign(window.desktop!, { isWindows: true });
    await open('Providers');
    expect(screen.getByText('Only needed when the status says so. Run this in PowerShell.')).toBeTruthy();
});

it('keeps a message with the command when that is not shown below', async () => {
    await openCodex({ state: 'notInstalled', message: `Install it, then run ${COMMAND}.` });
    expect(screen.getByRole('status').textContent).toBe(`Not installed. Install it, then run ${COMMAND}.`);
});

it('the sign-in command is copied, and Copy says so for 2 s', async () => {
    await openCodex();
    vi.useFakeTimers();
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText(COMMAND)).toBeTruthy();
    await click('Copy');
    expect(writeText.mock.calls).toEqual([[COMMAND]]);
    const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
    await pass(1500);
    // Again: from here on it is 2 s once more.
    await click('Copied');
    await pass(1900);
    expect(button('Copied')).toBeTruthy();
    await pass(100);
    expect(button('Copy')).toBeTruthy();
});

it.each([
    ['is refused', () => writeText.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))],
    ['is missing', () => vi.stubGlobal('navigator', {})],
])('Copy says when it did not work because the clipboard %s', async (_, breakIt) => {
    await openCodex();
    breakIt();
    await click('Copy');
    expect(screen.getByRole('alert').textContent).toContain('not copied');
    expect(button('Copy')).toBeTruthy();
});

it.each(['notInstalled', 'noSandbox'] as const)('no sign-in command without an installed program and its sandbox: %s', async state => {
    await openCodex({ state, message: 'The reason.' });
    expect(screen.getByText(/The reason\./)).toBeTruthy();
    expect(screen.queryByText(COMMAND)).toBe(null);
    expect(screen.queryByRole('button', { name: 'Copy' })).toBe(null);
    expect(screen.queryByRole('heading', { name: /Sign in/ })).toBe(null);
});

it('a provider that is ready offers to sign in again', async () => {
    await open('Providers');
    expect(screen.getByRole('heading', { name: 'Sign in again' })).toBeTruthy();
    expect(screen.getByText('claude auth login')).toBeTruthy();
});

it('saves a model of the list at once, and only for that provider', async () => {
    const models = [
        { id: 'gpt', label: 'GPT' },
        { id: 'mini', label: 'GPT mini' },
    ];
    await openCodex({ state: 'ready', models });
    expect(radios()).toEqual([
        ['GPT', 'true'],
        ['GPT mini', 'false'],
    ]);
    await choose('GPT mini');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ models: { ...settings.models, codex: 'mini' } }]]);
    // Before the server has sent its new list of providers.
    expect(radios()[1]).toEqual(['GPT mini', 'true']);
    expect(getState().settings!.provider).toBe('claude');
    expect(screen.queryByLabelText('Another model')).toBe(null);
});

it('without a list it shows the chosen model and says when the others appear', async () => {
    await openCodex();
    expect(radios()).toEqual([['gpt', 'true']]);
    expect(screen.getByText('The models appear after you sign in.')).toBeTruthy();
});

it('saves the name of another model only when it was changed, and an empty one goes back to the default', async () => {
    await open('Providers');
    const submit = () => act(async () => void fireEvent.submit(field('Another model').form!));
    expect(button('Add').disabled).toBe(true);
    // Leaving the field saves nothing: the emergency erase hides the window, and with it the focus goes.
    type('Another model', 'mi');
    await act(async () => void fireEvent.blur(field('Another model')));
    type('Another model', '  ');
    await submit();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(field('Another model').value).toBe('');

    type('Another model', ' mine ');
    await submit();
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ models: { ...settings.models, claude: 'mine' } }]]);
    // It is a choice of its own.
    expect(radios()).toEqual([
        ['Model M', 'false'],
        ['mine', 'true'],
    ]);
    await act(async () => setState({ providers: [{ ...claude, selectedModel: 'mine' }] }));
    expect(field('Another model').value).toBe('mine');
    await submit();
    expect(updateSettings).toHaveBeenCalledOnce();
    type('Another model', '');
    await click('Add');
    expect(updateSettings).toHaveBeenLastCalledWith({ models: { ...settings.models, claude: '' } });
});

it('a refused model name stays in its field, and a late answer leaves what is typed by then', async () => {
    await open('Providers');
    vi.mocked(updateSettings).mockImplementationOnce(async () => (setState({ error: 'Could not write.' }), false));
    type('Another model', 'mine');
    await click('Add');
    expect(field('Another model').value).toBe('mine');
    expect(screen.getByRole('alert').textContent).toBe('Could not write.');

    const saved = Promise.withResolvers<boolean>();
    vi.mocked(updateSettings).mockReturnValueOnce(saved.promise);
    await click('Add');
    type('Another model', 'mine too');
    await act(async () => saved.resolve(true));
    expect(field('Another model').value).toBe('mine too');
});
