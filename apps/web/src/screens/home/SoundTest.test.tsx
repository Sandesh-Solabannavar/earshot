// @vitest-environment happy-dom
import type { SoundTest, TestedSource } from '@earshot/contracts';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, click, setUp, tearDown } from '../../../test/settings.tsx';
import { idle, settings } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { closeSound, openSound } from '../../capture/heard.ts';
import { testSound } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');
vi.mock('../../capture/heard.ts');

const source = (change: Partial<TestedSource> = {}): TestedSource => ({ loudness: 0, hasSound: false, text: '', error: '', ...change });
const both = (call: Partial<TestedSource> = {}, me: Partial<TestedSource> = {}, secondsLeft = 0): SoundTest => ({
    secondsLeft,
    call: source(call),
    me: source(me),
});
const HEARD = { hasSound: true, loudness: 0.1 };

const stop = vi.fn();
let show: (test: SoundTest) => Promise<void>;
let end: (error?: string) => Promise<void>;
beforeEach(() => {
    setUp();
    setState({ microphone: '', callSound: '' });
    vi.mocked(testSound).mockImplementation(onChange => {
        const { promise: ended, resolve } = Promise.withResolvers<string>();
        show = test => act(async () => onChange(test));
        end = (error = '') => act(async () => resolve(error));
        return { ended, stop };
    });
});
afterEach(tearDown);

const begin = async () => {
    render(<App />);
    // The page closes what an earlier session left open.
    vi.mocked(closeSound).mockClear();
    await click('Test the sound');
};
const dialog = () => screen.getByRole('dialog');
const title = () => screen.getByRole('heading', { level: 2 }).textContent;
const text = () => dialog().textContent;

it('shows what arrives while it listens, and closes the sound when it is over', async () => {
    await begin();
    expect(openSound).toHaveBeenCalledOnce();
    await show(both({ ...HEARD }, {}, 8));
    expect(title()).toBe('Testing the sound');
    expect(text()).toContain('Play a video or join your call, and say a few words.');
    expect(text()).toContain('The callSound arrives. Waiting for words...');
    expect(text()).toContain('YouNothing heard yet');
    expect(text()).toContain('8 seconds left');
    await show(both({ ...HEARD }, {}, 1));
    expect(text()).toContain('1 second left');
    await show(both({ ...HEARD }, {}));
    expect(text()).toContain('Turning it into text...');

    await show(both({ ...HEARD, text: 'Tell me more.' }, { ...HEARD, text: 'One two.' }));
    await end();
    expect(closeSound).toHaveBeenCalledOnce();
    expect(title()).toBe('The sound works');
    expect(text()).toContain('Earshot understood both sides.');
    expect(text()).toContain('“Tell me more.”');
    expect(text()).toContain('“One two.”');
    // The button under the focus is another one now, and keeps it.
    expect(document.activeElement).toBe(button('Done'));

    await click('Test again');
    expect(testSound).toHaveBeenCalledTimes(2);
    expect(openSound).toHaveBeenCalledTimes(2);
    expect(title()).toBe('Testing the sound');
    expect(text()).not.toContain('Tell me more.');
    expect(document.activeElement).toBe(button('Stop'));

    await click('Stop');
    expect(screen.queryByRole('dialog')).toBe(null);
    expect(stop).toHaveBeenCalled();
    expect(closeSound).toHaveBeenCalledTimes(2);
    await aMoment();
    expect(document.activeElement).toBe(button('Test the sound'));
});

it('records for 10 seconds at most from when the server listens, also when the server says nothing any more', async () => {
    vi.useFakeTimers();
    try {
        await begin();
        // The server still loads the speech model.
        await act(() => vi.advanceTimersByTimeAsync(11_000));
        expect(closeSound).not.toHaveBeenCalled();
        await show(both({ ...HEARD }, {}, 10));
        await act(() => vi.advanceTimersByTimeAsync(9999));
        expect(closeSound).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(closeSound).toHaveBeenCalledOnce();
        await show(both({ ...HEARD, text: 'Hello.' }, { error: '' }));
        await end();

        // The timer of a test that is over does not close the sound of the next one.
        await click('Test again');
        await show(both({}, {}, 10));
        await act(() => vi.advanceTimersByTimeAsync(5000));
        await end();
        await click('Test again');
        await show(both({}, {}, 10));
        await act(() => vi.advanceTimersByTimeAsync(9999));
        expect(closeSound).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(closeSound).toHaveBeenCalledTimes(3);
        await end();

        // The server says nothing at all.
        await click('Test again');
        await act(() => vi.advanceTimersByTimeAsync(69_999));
        expect(closeSound).toHaveBeenCalledTimes(3);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(closeSound).toHaveBeenCalledTimes(4);
    } finally {
        vi.useRealTimers();
    }
});

const WORKS = { ...HEARD, text: 'Hello.' };
const NOTHING = 'Play a video or join your call, and say a few words. Then test again.';
const BROKEN = 'Earshot cannot answer speech until this is fixed.';
it.each([
    ['The call was not heard', 'Only your own voice works right now.', both({}, WORKS), 'Earshot hears the default sound output of this computer'],
    ['You were not heard', 'Only the call works right now.', both(WORKS, {}), 'Earshot hears the default microphone'],
    ['Nothing was heard', NOTHING, both(), 'No sound came.'],
    ['Nothing was heard', BROKEN, both({ error: 'Install parec' }), 'The callInstall parec.'],
    ['The sound was not understood', 'Only the call works right now.', both(WORKS, HEARD), 'Sound arrives, but no words were understood.'],
    [
        'The sound was not understood',
        BROKEN,
        both({ ...HEARD, error: 'OpenAI rejected the API key' }, { ...HEARD, error: 'OpenAI rejected the API key' }),
        'Sound arrives, but OpenAI rejected the API key.',
    ],
    ['The sound works', 'Earshot understood the call.', { ...both(WORKS), me: null }, '“Hello.”'],
    ['The sound works', 'Earshot understood you.', { ...both({}, WORKS), call: null }, '“Hello.”'],
])('"%s", %s', async (expected, intro, test, row) => {
    await begin();
    await show(test);
    await end();
    expect(title()).toBe(expected);
    expect(text()).toContain(intro);
    expect(text()).toContain(row);
});

it('says at once that the microphone cannot be used, and still when the sound is closed', async () => {
    await begin();
    await show(both(WORKS, {}, 5));
    const message = 'The microphone cannot be used, so what you say is not heard.';
    await act(async () => setState({ microphone: message }));
    expect(text()).toContain(`You${message}`);
    vi.mocked(closeSound).mockImplementation(() => setState({ microphone: '' }));
    await end();
    expect(title()).toBe('You were not heard');
    expect(text()).toContain(`You${message}`);
});

it('says that the call cannot be recorded on Windows, until it can, and still when the sound is closed', async () => {
    await begin();
    await show(both({}, WORKS, 5));
    const broken = { callSound: 'The call cannot be heard right now. Trying again...' };
    await act(async () => setState(broken));
    expect(text()).toContain('The callThe call cannot be heard right now.');
    await act(async () => setState({ callSound: '' }));
    expect(text()).toContain('The callNothing heard yet');
    await act(async () => setState(broken));
    vi.mocked(closeSound).mockImplementation(() => setState({ callSound: '' }));
    await show(both({}, WORKS));
    await end();
    expect(title()).toBe('The call was not heard');
    expect(text()).toContain('The callThe call cannot be heard right now.');
    // Nothing is tried any more.
    expect(text()).not.toContain('Trying again');
});

it('leads from what was not understood to the settings', async () => {
    await begin();
    await show(both({ ...HEARD, error: 'OpenAI rejected the API key' }, WORKS));
    await end();
    await click('Check the service and key');
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Listening');
    expect(screen.queryByText('The sound was not understood')).toBe(null);
    // Not behind the settings.
    await aMoment();
    expect(dialog().contains(document.activeElement)).toBe(true);
});

it('says why the test itself failed', async () => {
    await begin();
    await end('There is no connection to the server. Try again.');
    expect(title()).toBe('The test stopped');
    expect(screen.getByRole('alert').textContent).toBe('There is no connection to the server. Try again.');
});

it('needs a key and a connection, and goes away when a session starts', async () => {
    render(<App />);
    await act(async () => setState({ settings: { ...settings, hasKey: { openai: false, groq: true } } }));
    expect(button('Test the sound').disabled).toBe(true);
    await act(async () => setState({ settings, isConnected: false }));
    expect(button('Test the sound').disabled).toBe(true);
    await act(async () => setState({ isConnected: true }));
    await click('Test the sound');
    await act(async () => setState({ session: { ...idle, status: 'starting' } }));
    expect(screen.queryByRole('dialog')).toBe(null);
    expect(stop).toHaveBeenCalledOnce();
    expect(closeSound).toHaveBeenCalled();
});
