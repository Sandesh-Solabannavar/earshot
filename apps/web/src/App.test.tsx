// @vitest-environment happy-dom
import type { Answer, HotkeyAction, SessionRecord, SessionState } from '@earshot/contracts';
import { DEFAULT_KEYBINDS } from '@earshot/contracts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from './App.tsx';
import { closeCallSound } from './capture/callSound.ts';
import { startScreenCapture } from './capture/screen.ts';
import { closeMicrophone } from './capture/microphone.ts';
import { stopSharing } from './capture/screenshot.ts';
import { answerNow, askScreenshot, getSession, loadHistory, sendCallAudio, sendMicAudio, startSession, testSound, updateSettings } from './client.ts';
import { getState, setState } from './store.ts';
import { idle, provider, settings, summary } from '../test/state.ts';

vi.mock('./client.ts');
vi.mock('./capture/screen.ts');

const live: SessionState = { ...idle, status: 'listening', message: 'Listening...', startedAt: 1, provider: 'claude', model: 'm', sound: false };
const answer = (id: string, change: Partial<Answer> = {}): Answer => ({
    id,
    kind: 'question',
    question: `Q${id}`,
    text: `A${id}`,
    done: true,
    ...change,
});

const jpeg = new Uint8Array([1, 2, 3]);
const hotkeys = new Set<(action: HotkeyAction) => void>();
const clickThroughs = new Set<(isOn: boolean) => void>();
const setKeybinds = vi.fn();

/** One shared screen. `end` is the user stopping it outside the app. */
function share() {
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    const capture = { jpeg: vi.fn(async (..._: unknown[]) => jpeg), stop: vi.fn(), ended };
    return { capture, end };
}
let shared: ReturnType<typeof share>;

const saved = summary('7', '2026-03-09T10:05', { profile: 'sales', messageCount: 1 });
const savedCall: SessionRecord = {
    sessionId: saved.id,
    createdAt: saved.createdAt,
    lastUpdated: saved.lastUpdated,
    profile: saved.profile,
    customPrompt: null,
    conversationHistory: [{ timestamp: saved.createdAt, transcription: 'How much?', ai_response: 'Ten.' }],
    screenAnalysisHistory: [],
};

/** The parts of Chromium that bring the microphone to the page. `hear` is a message from the audio thread. */
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<{ getTracks(): EventTarget[] }>>();
const makeTrack = () => Object.assign(new EventTarget(), { stop: vi.fn() });
let track: ReturnType<typeof makeTrack>;
const addModule = vi.fn(async (_url: string) => {});
/** Of the real event loop, which the fake timers do not have. */
const { setImmediate } = globalThis;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const openContext = vi.fn();
const closeContext = vi.fn(async () => {});
let hear: (data: ArrayBuffer) => void;
/** What Electron gives the page on Windows: the sound of the computer, together with a picture. */
const getDisplayMedia = vi.fn<(options: DisplayMediaStreamOptions) => Promise<unknown>>();
let speakers = 'Loudspeakers';
const enumerateDevices = async () => [
    { kind: 'audiooutput', deviceId: 'x', label: 'Other' },
    { kind: 'audiooutput', deviceId: 'default', label: speakers },
];
const giveCallSound = () => {
    const sound = Object.assign(makeTrack(), { readyState: 'live' });
    const picture = makeTrack();
    const stream = { getTracks: () => [picture, sound], getVideoTracks: () => [picture], getAudioTracks: () => [sound] };
    getDisplayMedia.mockResolvedValueOnce(stream);
    return { sound, picture };
};
const withMicrophone = { settings: { ...settings, audioMode: 'both' as const } };

const change = (state: Parameters<typeof setState>[0]) => act(async () => setState(state));
const listenTo =
    <T,>(listeners: Set<T>) =>
    (listener: T) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
    };
const press = (action: HotkeyAction) => act(async () => hotkeys.forEach(listener => listener(action)));
const click = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
/** What the server does after a successful start. */
const startWith = async (use: () => Promise<unknown>) => {
    await use();
    await change({ session: { ...idle, status: 'starting' } });
    await change({ session: live });
};

beforeEach(() => {
    vi.useFakeTimers();
    speakers = 'Loudspeakers';
    vi.stubGlobal('desktop', {
        setLive: vi.fn(),
        setListed: vi.fn(),
        setLiveHeight: vi.fn(),
        hide: vi.fn(),
        setKeybinds,
        onHotkey: listenTo(hotkeys),
        onClickThrough: listenTo(clickThroughs),
        onUpdate: () => () => {},
        onTaken: () => () => {},
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, getDisplayMedia, enumerateDevices } });
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                openContext();
            }
            audioWorklet = { addModule };
            createMediaStreamSource = () => ({ connect: vi.fn() });
            // Not the promise of the mock, whose rejection never counts as unhandled.
            close = async () => closeContext();
        }
    );
    vi.stubGlobal(
        'AudioWorkletNode',
        class {
            port = { onmessage: (_event: { data: ArrayBuffer }) => {} };
            constructor() {
                hear = data => this.port.onmessage({ data });
            }
        }
    );
    track = makeTrack();
    getUserMedia.mockImplementation(async () => ({ getTracks: () => [track] }));
    shared = share();
    vi.mocked(startScreenCapture).mockImplementation(async () => shared.capture);
    vi.mocked(startSession).mockResolvedValue(true);
    vi.mocked(askScreenshot).mockResolvedValue(true);
    vi.mocked(getSession).mockResolvedValue(savedCall);
    setState({ isConnected: true, settings, providers: [provider], session: idle, history: [saved], error: '' });
});
afterEach(() => {
    cleanup();
    stopSharing();
    closeMicrophone();
    closeCallSound();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it('nextStep starts on Home and takes a screenshot on Live', async () => {
    render(<App />);
    await startWith(() => press('nextStep'));
    expect(startSession).toHaveBeenCalledOnce();
    expect(startScreenCapture).toHaveBeenCalledOnce();
    expect(askScreenshot).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    expect(startSession).toHaveBeenCalledOnce();
    expect(shared.capture.jpeg.mock.calls).toEqual([['low', undefined]]);
    expect(vi.mocked(askScreenshot).mock.calls).toEqual([[jpeg]]);
});

it.each([
    ['the provider is signed out', { providers: [{ ...provider, state: 'signedOut' as const }] }],
    ['there is no connection', { isConnected: false }],
    ['the transcription service has no key', { settings: { ...settings, transcriptionProvider: 'groq' as const } }],
])('neither nextStep nor the button starts when %s', async (_, state) => {
    render(<App />);
    await change(state);
    await press('nextStep');
    await click('Start session');
    expect(startSession).not.toHaveBeenCalled();
    expect(startScreenCapture).not.toHaveBeenCalled();
});

it('Home says why the provider cannot be used', async () => {
    render(<App />);
    await change({ providers: [{ ...provider, state: 'signedOut', message: 'Claude is signed out.' }] });
    expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeTruthy();
    await change({ providers: [{ ...provider, state: 'noSandbox', message: 'The sandbox is missing.' }] });
    expect(screen.getByText('The sandbox is missing.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Set up Claude' })).toBeTruthy();
    await change({ providers: [{ ...provider, message: 'Ready' }] });
    expect(screen.queryByText('Ready')).toBe(null);
    expect(screen.getByText('Claude is signed in')).toBeTruthy();
});

it('shows the bar while the session starts, and nextStep waits until it runs', async () => {
    render(<App />);
    await change({ session: { ...idle, status: 'starting' } });
    expect(screen.queryByRole('button', { name: 'Start session' })).toBe(null);
    expect(screen.getByRole('button', { name: 'End' })).toBeTruthy();
    await press('nextStep');
    expect(startSession).not.toHaveBeenCalled();
    expect(startScreenCapture).not.toHaveBeenCalled();

    await change({ session: { ...idle, message: 'Claude is not signed in.', isError: true } });
    expect(screen.getByRole('alert').textContent).toBe('Claude is not signed in.');
    expect(screen.getByRole('button', { name: 'Start session' })).toBeTruthy();
});

it('holding nextStep sends one screenshot at a time', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    const made = Promise.withResolvers<typeof jpeg>();
    shared.capture.jpeg.mockReturnValueOnce(made.promise);

    const hold = async (ms: number) => {
        await press('nextStep');
        await vi.advanceTimersByTimeAsync(660);
        for (let passed = 660; passed < ms; passed += 30) {
            await press('nextStep');
            await vi.advanceTimersByTimeAsync(30);
        }
    };
    await hold(3000);
    // Pressed again while the first picture is still being made.
    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    await click('Taking a screenshot...');
    expect(shared.capture.jpeg).toHaveBeenCalledOnce();
    expect(askScreenshot).not.toHaveBeenCalled();

    // The key is still held when the picture is sent and answered.
    await act(async () => made.resolve(jpeg));
    await hold(3000);
    expect(askScreenshot).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    expect(askScreenshot).toHaveBeenCalledTimes(2);
});

it('answerNow asks once for each press, and only during a session', async () => {
    render(<App />);
    await press('answerNow');
    expect(answerNow).not.toHaveBeenCalled();
    await change({ session: live });
    await vi.advanceTimersByTimeAsync(1000);
    await press('answerNow');
    await vi.advanceTimersByTimeAsync(660);
    // Still held.
    await press('answerNow');
    expect(answerNow).toHaveBeenCalledOnce();
    expect(askScreenshot).not.toHaveBeenCalled();
    // Other keys are another press.
    await press('nextStep');
    expect(startScreenCapture).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await press('answerNow');
    expect(answerNow).toHaveBeenCalledTimes(2);
});

it('holding nextStep on Home does not go on to take a screenshot', async () => {
    render(<App />);
    await startWith(() => press('nextStep'));
    for (let i = 0; i < 50; i++) {
        await press('nextStep');
        await vi.advanceTimersByTimeAsync(30);
    }
    expect(startSession).toHaveBeenCalledOnce();
    expect(askScreenshot).not.toHaveBeenCalled();
});

it('without a chosen screen the session runs, says why screenshots are off, and the button asks again', async () => {
    vi.mocked(startScreenCapture).mockRejectedValueOnce(new DOMException('', 'AbortError'));
    render(<App />);
    await startWith(() => click('Start session'));
    expect(screen.getByText('No screen was chosen, so screenshots are off.')).toBeTruthy();

    await click('Share screen');
    expect(startScreenCapture).toHaveBeenCalledTimes(2);
    // Sharing alone sends nothing.
    expect(askScreenshot).not.toHaveBeenCalled();
    await click('Screenshot');
    expect(askScreenshot).toHaveBeenCalledOnce();
    expect(screen.queryByText(/screenshots are off/)).toBe(null);
});

it('when sharing stops during the session, it says so and the hotkey asks again', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    await act(async () => shared.end());
    shared = share();
    expect(screen.getByText('Screen sharing stopped, so screenshots are off.')).toBeTruthy();
    await press('nextStep');
    expect(startScreenCapture).toHaveBeenCalledTimes(2);
    expect(askScreenshot).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Screenshot' })).toBeTruthy();
});

it('after a reload during a session the button asks for the screen', async () => {
    setState({ session: live });
    render(<App />);
    expect(screen.getByText('The screen is not shared, so screenshots are off.')).toBeTruthy();
    await click('Share screen');
    expect(startScreenCapture).toHaveBeenCalledOnce();
});

it('a screen that gives no picture is given up, so that another one can be chosen', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    shared.capture.jpeg.mockRejectedValueOnce(new Error());
    await click('Screenshot');
    expect(screen.getByText('The shared screen gave no picture, so screenshots are off.')).toBeTruthy();
    expect(shared.capture.stop).toHaveBeenCalledOnce();
    expect(askScreenshot).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Share screen' })).toBeTruthy();
});

const CHOOSE = 'Choose a part of the screen';
const CHANGE = 'Change the part of the screen';
const frame = () => screen.queryByRole('application', { name: /^Part for screenshots/ });

it('takes only the chosen part, until the whole screen is chosen again', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    await click(CHOOSE);
    // The still picture shows everything and is not sent.
    expect(shared.capture.jpeg.mock.lastCall).toEqual(['high']);
    expect(askScreenshot).not.toHaveBeenCalled();
    await click('Use this part');
    expect(frame()).toBe(null);

    const part = { x: 0.25, y: 0.1, width: 0.5, height: 0.8 };
    await click('Screenshot');
    expect(shared.capture.jpeg.mock.lastCall).toEqual([settings.imageQuality, part]);
    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    expect(shared.capture.jpeg.mock.lastCall).toEqual([settings.imageQuality, part]);
    expect(askScreenshot).toHaveBeenCalledTimes(2);

    await click(CHANGE);
    await click('Whole screen');
    await click('Screenshot');
    expect(shared.capture.jpeg.mock.lastCall).toEqual([settings.imageQuality, undefined]);
});

it('takes no screenshot while the part is being chosen, and changes nothing when that is closed', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    await click(CHOOSE);
    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    expect(askScreenshot).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Screenshot' }).disabled).toBe(true);
    await click(CHOOSE);
    expect(frame()).toBe(null);
    await click(CHOOSE);
    await act(async () => void fireEvent.keyDown(frame()!, { key: 'Escape' }));
    expect(frame()).toBe(null);
    expect(screen.getByRole('button', { name: CHOOSE })).toBe(document.activeElement);
});

it('takes no screenshot between the press of the button and the still picture', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    const made = Promise.withResolvers<typeof jpeg>();
    shared.capture.jpeg.mockReturnValueOnce(made.promise);
    await click(CHOOSE);
    await click(CHOOSE);
    await click('Screenshot');
    expect(shared.capture.jpeg).toHaveBeenCalledOnce();
    await act(async () => made.resolve(jpeg));
    expect(frame()).toBeTruthy();
    await click('Whole screen');
    await click('Screenshot');
    expect(askScreenshot).toHaveBeenCalledOnce();
});

it('forgets the part with the screen it is on, and says so', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    await click(CHOOSE);
    await click('Use this part');
    await click(CHANGE);
    await act(async () => shared.end());
    expect(frame()).toBe(null);
    expect(screen.getByText('Screen sharing stopped, so screenshots are off. The part you chose is forgotten.')).toBeTruthy();

    shared = share();
    // Asks for the screen first, like the button for a screenshot.
    await click(CHOOSE);
    expect(startScreenCapture).toHaveBeenCalledTimes(2);
    expect(frame()).toBe(null);
    await click(CHOOSE);
    await click('Use this part');
    await change({ session: idle });
    shared = share();
    await startWith(() => click('Start session'));
    expect(screen.getByRole('button', { name: CHOOSE })).toBeTruthy();
});

it('shows no still picture that is ready only after the session has ended', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    const made = Promise.withResolvers<typeof jpeg>();
    shared.capture.jpeg.mockReturnValueOnce(made.promise);
    await click(CHOOSE);
    await change({ session: idle });
    shared = share();
    await startWith(() => click('Start session'));
    await act(async () => made.resolve(jpeg));
    expect(frame()).toBe(null);
});

it('a screen that gives no still picture is given up', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    shared.capture.jpeg.mockRejectedValueOnce(new Error());
    await click(CHOOSE);
    expect(screen.getByText('The shared screen gave no picture, so screenshots are off.')).toBeTruthy();
});

it('stops sharing when the session ends', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    expect(shared.capture.stop).not.toHaveBeenCalled();
    await change({ session: { ...idle, message: 'Claude stopped again. Start a new session.', isError: true } });
    expect(shared.capture.stop).toHaveBeenCalledOnce();
});

it('drops a picture that is finished only after the session has ended', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    const made = Promise.withResolvers<typeof jpeg>();
    shared.capture.jpeg.mockReturnValueOnce(made.promise);
    await click('Screenshot');
    await change({ session: idle });
    shared = share();
    await startWith(() => click('Start session'));
    await act(async () => made.resolve(jpeg));
    expect(askScreenshot).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Screenshot' })).toBeTruthy();
});

it('sends no picture that is ready in the moment the session ends, so that the reason stays', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    const message = 'Claude stopped again. Start a new session.';
    shared.capture.jpeg.mockImplementationOnce(async () => {
        // The page has not drawn this yet when the picture arrives.
        setState({ session: { ...idle, message, isError: true } });
        return jpeg;
    });
    await click('Screenshot');
    expect(askScreenshot).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(shared.capture.stop).toHaveBeenCalledOnce();
});

it('stops sharing when the start fails, also when the picker is still open then', async () => {
    vi.mocked(startSession).mockResolvedValue(false);
    render(<App />);
    await click('Start session');
    expect(shared.capture.stop).toHaveBeenCalledOnce();

    const picked = Promise.withResolvers<typeof shared.capture>();
    vi.mocked(startScreenCapture).mockReturnValueOnce(picked.promise);
    await click('Start session');
    await act(async () => picked.resolve(shared.capture));
    expect(shared.capture.stop).toHaveBeenCalledTimes(2);
});

it.each([
    ['the button', () => click('Start session')],
    ['the hotkey', async () => (await vi.advanceTimersByTimeAsync(1000), await press('nextStep'))],
])('a second start with %s while one is under way does nothing', async (_, startAgain) => {
    const started = Promise.withResolvers<boolean>();
    // As the server does it: the second one is refused before the page hears of the first one's session.
    vi.mocked(startSession).mockReturnValueOnce(started.promise).mockResolvedValue(false);
    render(<App />);
    await click('Start session');
    await startAgain();
    expect(startSession).toHaveBeenCalledOnce();
    await change({ session: live });
    await act(async () => started.resolve(true));
    expect(shared.capture.stop).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Screenshot' })).toBeTruthy();

    // The next session can start again.
    await change({ session: idle });
    await startAgain();
    expect(startSession).toHaveBeenCalledTimes(2);
});

it('a second start leaves the open session its screen, and an open picker is not opened twice', async () => {
    const picked = Promise.withResolvers<typeof shared.capture>();
    vi.mocked(startScreenCapture).mockReturnValueOnce(picked.promise);
    render(<App />);
    await startWith(() => click('Start session'));
    await change({ session: idle });
    // The picker of the ended session is still open.
    await startWith(() => click('Start session'));
    expect(screen.getByText('Choose a screen to share.')).toBeTruthy();
    await act(async () => picked.resolve(shared.capture));
    expect(startScreenCapture).toHaveBeenCalledOnce();
    expect(shared.capture.stop).not.toHaveBeenCalled();

    // The server refuses it with "A session is already running", and the page learns of that session only now.
    await change({ session: idle });
    shared = share();
    vi.mocked(startSession).mockImplementationOnce(async () => (setState({ session: live }), false));
    await click('Start session');
    expect(shared.capture.stop).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Screenshot' })).toBeTruthy();
});

it('shows "Screenshot" in place of its long prompt', async () => {
    setState({ session: { ...live, answers: [answer('1', { kind: 'screen', question: 'Look at the picture and...' })] } });
    render(<App />);
    expect(screen.queryByText(/Look at the picture/)).toBe(null);
    expect(screen.getByRole('region', { name: 'Answer' }).textContent).toBe('ScreenshotA1');
});

it('hotkeys go through the answers and scroll by 30 % of the height', async () => {
    setState({ session: { ...live, answers: [answer('1'), answer('2')] } });
    render(<App />);
    const region = screen.getByRole('region', { name: 'Answer' });
    Object.defineProperty(region, 'clientHeight', { value: 500 });
    await press('scrollDown');
    await press('scrollDown');
    await press('scrollUp');
    expect(region.scrollTop).toBe(150);

    // It stays there while the answer grows.
    await change({ session: { ...live, status: 'answering', answers: [answer('1'), answer('2', { text: 'A2 and more', done: false })] } });
    expect(region.textContent).toBe('Q2A2 and more');
    expect(region.scrollTop).toBe(150);

    // Another answer begins at its top.
    await press('previousResponse');
    expect(region.textContent).toBe('Q1A1');
    expect(region.scrollTop).toBe(0);
    await press('nextResponse');
    expect(region.textContent).toBe('Q2A2 and more');
});

it('sends the keybinds when the settings are loaded and when they change', async () => {
    setState({ settings: null });
    render(<App />);
    expect(setKeybinds).not.toHaveBeenCalled();
    await change({ settings });
    const keybinds = { ...DEFAULT_KEYBINDS, nextStep: 'Ctrl+J' };
    await change({ settings: { ...settings, keybinds } });
    expect(setKeybinds.mock.calls).toEqual([[DEFAULT_KEYBINDS], [keybinds]]);
});

it.each<[string, (string | RegExp)[], string[]]>([
    ['a past call', [/^Sales call/], ['New session']],
    ['Settings', ['Settings'], ['Close']],
    ['Settings over a past call', [/^Sales call/, 'Settings'], ['Close', 'New session']],
])('the hotkey does nothing over %s', async (_, there, back) => {
    render(<App />);
    for (const name of there) await click(name);
    for (const name of back) {
        await vi.advanceTimersByTimeAsync(1000);
        await press('nextStep');
        expect(startSession).not.toHaveBeenCalled();
        expect(startScreenCapture).not.toHaveBeenCalled();
        await click(name);
    }
    await vi.advanceTimersByTimeAsync(1000);
    await press('nextStep');
    expect(startSession).toHaveBeenCalledOnce();
});

it('a call that is found only when a session runs is not there afterwards', async () => {
    const found = Promise.withResolvers<SessionRecord>();
    vi.mocked(getSession).mockReturnValueOnce(found.promise);
    render(<App />);
    await click(/^Sales call/);
    await startWith(() => press('nextStep'));
    await act(async () => found.resolve(savedCall));
    await change({ session: idle });
    expect(screen.queryByText('How much?')).toBe(null);
    expect(screen.getByRole('button', { name: 'Start session' })).toBeTruthy();
});

it('a call that was deleted does not come back when the list cannot be read later', async () => {
    render(<App />);
    await click(/^Sales call/);
    expect(screen.getByText('How much?')).toBeTruthy();
    await change({ history: [] });
    expect(screen.queryByText('How much?')).toBe(null);
    await change({ history: null });
    expect(screen.queryByText('How much?')).toBe(null);
    await press('nextStep');
    expect(startSession).toHaveBeenCalledOnce();
});

it('the list is loaded with the connection, and again after a session or a lost connection', async () => {
    setState({ isConnected: false, history: undefined });
    render(<App />);
    expect(loadHistory).not.toHaveBeenCalled();
    await change({ isConnected: true });
    expect(loadHistory).toHaveBeenCalledOnce();

    await startWith(() => click('Start session'));
    await change({ session: { ...live, answers: [answer('1')] } });
    expect(loadHistory).toHaveBeenCalledOnce();
    await change({ session: idle });
    expect(loadHistory).toHaveBeenCalledTimes(2);

    await change({ isConnected: false });
    await change({ isConnected: true });
    expect(loadHistory).toHaveBeenCalledTimes(3);
});

it('an open session always shows Live without the navigation, and afterwards Home', async () => {
    render(<App />);
    await click(/^Sales call/);
    await click('Settings');
    await change({ session: live });
    expect(screen.getByRole('button', { name: 'End' })).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBe(null);
    await change({ session: idle });
    expect(screen.getByRole('button', { name: 'Start session' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New session' }).getAttribute('aria-current')).toBe('page');
});

it('the opacity counts for the whole window on every screen, and never makes it disappear', async () => {
    render(<App />);
    const opacity = () => screen.getByRole('main').style.opacity;
    await change({ settings: { ...settings, opacity: 0.5 } });
    expect(opacity()).toBe('0.5');
    await change({ session: live });
    expect(opacity()).toBe('0.5');
    await change({ settings: { ...settings, opacity: 0 } });
    expect(opacity()).toBe('0.1');
});

it('the font size counts for the answer, also when it changes during the session', async () => {
    setState({ session: { ...live, answers: [answer('1')] } });
    render(<App />);
    const region = screen.getByRole('region', { name: 'Answer' });
    expect(region.style.fontSize).toBe('16px');
    await change({ settings: { ...settings, fontSize: 32 } });
    expect(region.style.fontSize).toBe('32px');
});

it('shows on Live whether clicks go through the window, also when that was turned on before', async () => {
    render(<App />);
    await act(async () => clickThroughs.forEach(listener => listener(true)));
    await change({ session: live });
    expect(screen.getByText(/Clicks pass through/)).toBeTruthy();
    await act(async () => clickThroughs.forEach(listener => listener(false)));
    expect(screen.queryByText(/Clicks pass through/)).toBe(null);
});

it.each(['both', 'mic_only'] as const)('sends the microphone in "%s" until the session ends', async audioMode => {
    setState({ settings: { ...settings, audioMode } });
    render(<App />);
    await startWith(() => click('Start session'));
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia.mock.calls[0]![0].audio).toMatchObject({ echoCancellation: true });
    expect(addModule.mock.calls).toEqual([['/microphone-worklet.js']]);
    hear(new Uint8Array([1, 2]).buffer);
    expect(vi.mocked(sendMicAudio).mock.calls).toEqual([[new Uint8Array([1, 2])]]);
    expect(track.stop).not.toHaveBeenCalled();
    await change({ session: idle });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(closeContext).toHaveBeenCalledOnce();
});

it('a session that starts during a sound test hears the microphone', async () => {
    setState(withMicrophone);
    const [tested, used] = [makeTrack(), makeTrack()];
    for (const track of [tested, used]) getUserMedia.mockResolvedValueOnce({ getTracks: () => [track] });
    const stop = vi.fn();
    vi.mocked(testSound).mockReturnValue({ ended: new Promise(() => {}), stop });
    render(<App />);
    await click('Test the sound');
    await act(nextTurn);
    await startWith(() => press('nextStep'));
    await act(nextTurn);
    expect(stop).toHaveBeenCalledOnce();
    expect(tested.stop).toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(used.stop).not.toHaveBeenCalled();
});

it('does not ask for the microphone when only the call is heard', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    expect(getUserMedia).not.toHaveBeenCalled();
});

it('without the microphone the session goes on and says so, and the next one asks again', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    setState(withMicrophone);
    render(<App />);
    await startWith(() => click('Start session'));
    expect(screen.getByText('The microphone cannot be used, so what you say is not heard.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'End' })).toBeTruthy();
    expect(getUserMedia).toHaveBeenCalledOnce();

    await change({ session: idle });
    addModule.mockRejectedValueOnce(new DOMException('', 'AbortError'));
    await startWith(() => click('Start session'));
    expect(screen.getByText(/The microphone cannot be used/)).toBeTruthy();
    expect(track.stop).toHaveBeenCalledOnce();

    await change({ session: idle });
    await startWith(() => click('Start session'));
    expect(screen.queryByText(/The microphone/)).toBe(null);
});

it('says so when the microphone is unplugged', async () => {
    setState(withMicrophone);
    render(<App />);
    await startWith(() => click('Start session'));
    await act(async () => void track.dispatchEvent(new Event('ended')));
    expect(screen.getByText('The microphone stopped, so what you say is not heard any more.')).toBeTruthy();
    // It is not kept until the session ends.
    expect(closeContext).toHaveBeenCalledOnce();
    await change({ session: idle });
    expect(closeContext).toHaveBeenCalledOnce();
});

it('after a reload during a session the microphone works again', async () => {
    setState({ ...withMicrophone, isConnected: false, settings: null });
    render(<App />);
    await change({ ...withMicrophone, isConnected: true, session: live });
    expect(getUserMedia).toHaveBeenCalledOnce();
    await change({ session: { ...live, status: 'answering' } });
    expect(getUserMedia).toHaveBeenCalledOnce();
});

it('stops a microphone that is allowed only after the session has ended, also when the next one has begun', async () => {
    setState(withMicrophone);
    render(<App />);
    const allowed = Promise.withResolvers<{ getTracks(): EventTarget[] }>();
    getUserMedia.mockReturnValueOnce(allowed.promise);
    await startWith(() => click('Start session'));
    await change({ session: idle });
    const old = track;
    track = makeTrack();
    await startWith(() => click('Start session'));
    await act(async () => allowed.resolve({ getTracks: () => [old] }));
    expect(old.stop).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
});

it('stops the microphone when the start fails', async () => {
    vi.mocked(startSession).mockResolvedValue(false);
    setState(withMicrophone);
    render(<App />);
    await click('Start session');
    expect(track.stop).toHaveBeenCalledOnce();
});

it('stops the microphone when the page cannot process sound', async () => {
    openContext.mockImplementationOnce(() => {
        throw new DOMException('', 'NotSupportedError');
    });
    setState(withMicrophone);
    render(<App />);
    await startWith(() => click('Start session'));
    expect(track.stop).toHaveBeenCalledOnce();
    expect(screen.getByText('The microphone cannot be used, so what you say is not heard.')).toBeTruthy();
});

it('on Windows sends the sound of the call until the session ends', async () => {
    Object.assign(window.desktop!, { isWindows: true });
    const { sound, picture } = giveCallSound();
    render(<App />);
    await startWith(() => click('Start session'));
    expect(getDisplayMedia).toHaveBeenCalledOnce();
    expect(getDisplayMedia.mock.calls[0]![0].audio).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    expect(picture.stop).toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    hear(new Uint8Array([1, 2]).buffer);
    expect(vi.mocked(sendCallAudio).mock.calls).toEqual([[new Uint8Array([1, 2])]]);
    expect(sound.stop).not.toHaveBeenCalled();
    await change({ session: idle });
    expect(sound.stop).toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(getDisplayMedia).toHaveBeenCalledOnce();
});

it('records the call only on Windows, and not when only the microphone is heard', async () => {
    render(<App />);
    await startWith(() => click('Start session'));
    await change({ session: idle });
    Object.assign(window.desktop!, { isWindows: true });
    await change({ settings: { ...settings, audioMode: 'mic_only' } });
    await startWith(() => click('Start session'));
    expect(getDisplayMedia).not.toHaveBeenCalled();
});

it.each([
    ['ends', 1000, (sound: ReturnType<typeof giveCallSound>['sound']) => void (sound.readyState = 'ended')],
    ['gives nothing any more', 4000, () => {}],
    ['belongs to a device that is not used any more', 1000, () => void (speakers = 'Headphones')],
])('starts the sound of the call again when it %s', async (_, ms, breakIt) => {
    Object.assign(window.desktop!, { isWindows: true });
    const { sound } = giveCallSound();
    // After a reload, which has to begin without a click.
    setState({ session: live });
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(900));
    hear(new Uint8Array(2).buffer);
    breakIt(sound);
    getDisplayMedia.mockRejectedValueOnce(new DOMException('', 'NotReadableError'));
    await act(() => vi.advanceTimersByTimeAsync(ms));
    expect(sound.stop).toHaveBeenCalled();
    expect(screen.getByText('The call cannot be heard right now. Trying again...')).toBeTruthy();

    giveCallSound();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(getDisplayMedia).toHaveBeenCalledTimes(3);
    // Only sound shows that it works again.
    expect(screen.getByText(/The call cannot be heard/)).toBeTruthy();
    await act(async () => hear(new Uint8Array(2).buffer));
    expect(screen.queryByText(/The call cannot be heard/)).toBe(null);
});

it('says nothing about the sound of the call when the session ends during a check', async () => {
    Object.assign(window.desktop!, { isWindows: true });
    giveCallSound();
    render(<App />);
    await startWith(() => click('Start session'));
    await act(() => vi.advanceTimersByTimeAsync(900));
    hear(new Uint8Array(2).buffer);
    speakers = 'Headphones';
    const devices = Promise.withResolvers<Awaited<ReturnType<typeof enumerateDevices>>>();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, getDisplayMedia, enumerateDevices: () => devices.promise } });
    await act(() => vi.advanceTimersByTimeAsync(100));
    await change({ session: idle });
    await act(async () => devices.resolve(await enumerateDevices()));
    expect(getState().callSound).toBe('');
});

it('ends the session quietly when the sound cannot be closed', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    closeContext.mockRejectedValueOnce(new DOMException('', 'InvalidStateError'));
    setState(withMicrophone);
    render(<App />);
    await startWith(() => click('Start session'));
    await change({ session: idle });
    expect(track.stop).toHaveBeenCalledOnce();
    await nextTurn();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
});

it('puts the theme of the settings on the page, and shows an unknown one as dark without saving that', async () => {
    render(<App />);
    const theme = () => document.documentElement.dataset.theme;
    await change({ settings: { ...settings, theme: 'sepia' } });
    expect(theme()).toBe('sepia');
    await change({ settings: { ...settings, theme: 'nonsense' } });
    expect(theme()).toBe('dark');
    expect(updateSettings).not.toHaveBeenCalled();
});

it.each([
    ['on Home', idle],
    ['in a session', live],
])('%s one press of the erase hotkey asks for another one for 5 seconds', async (_, session) => {
    setState({ session });
    render(<App />);
    expect(screen.queryByRole('alert')).toBe(null);
    await press('emergencyErase');
    expect(screen.getByRole('alert').textContent).toBe('Press Ctrl + Shift + E again to erase everything and quit.');
    await act(() => vi.advanceTimersByTimeAsync(4000));
    // This one counts as a first press again.
    await press('emergencyErase');
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(screen.getByRole('alert')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByRole('alert')).toBe(null);
});

it('the erase message is not hidden by the settings', async () => {
    render(<App />);
    await click('Settings');
    await press('emergencyErase');
    // Finds only what a screen reader can reach.
    expect(screen.getByRole('alert').textContent).toContain('Ctrl + Shift + E');
});
