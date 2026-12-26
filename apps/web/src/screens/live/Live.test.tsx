// @vitest-environment happy-dom
import type { Answer, HotkeyAction, SessionState } from '@earshot/contracts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import { answerNow, ask, recap, shorten, stopAnswer, typeInEditor } from '../../client.ts';
import { NOT_SHARED, setState } from '../../store.ts';
import { idle, provider, settings } from '../../../test/state.ts';

vi.mock('../../client.ts');
vi.mock('../../capture/screen.ts');

const live: SessionState = { ...idle, status: 'listening', message: 'Listening...', startedAt: 1, provider: 'claude', model: 'm', sound: false };
const answer = (id: string, change: Partial<Answer> = {}): Answer => ({
    id,
    kind: 'question',
    question: `Q${id}`,
    text: `A${id}`,
    done: true,
    ...change,
});
const running = (...answers: Answer[]): SessionState => ({ ...live, status: 'answering', message: 'Answering...', answers });

const hotkeys = new Set<(action: HotkeyAction) => void>();
let clickThrough: (isOn: boolean) => void;
const setLive = vi.fn<(isLive: boolean) => void>();
const setLiveHeight = vi.fn<(height: number) => void>();
const hide = vi.fn();
const height = () => setLiveHeight.mock.lastCall?.[0];

const change = (state: Parameters<typeof setState>[0]) => act(async () => setState(state));
const press = (action: HotkeyAction) => act(async () => hotkeys.forEach(listener => listener(action)));
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string) => act(async () => void fireEvent.click(button(name)));
const region = () => screen.queryByRole('region', { name: 'Answer' });
const box = () => screen.queryByRole<HTMLInputElement>('textbox', { name: 'Question' });
const type = (value: string) => act(async () => void fireEvent.change(box()!, { target: { value } }));

// The parts of the layout that the DOM here does not have: 50 px for the bar, 60 for the rest of the card, 1 for each letter of the answer.
const BAR = 50;
const CARD = 60;
/** What the window leaves for the answer. */
let room = Infinity;
/** At a scaled display the answer part can be a fraction higher than what is in it. */
let fraction = 0;
const letters = (element: Element) => element.textContent!.length;
function layout(this: Element) {
    const answerPart = region();
    const shown = answerPart ? Math.min(letters(answerPart), room) + fraction : 0;
    const isInside = answerPart !== null && answerPart !== this && answerPart.contains(this);
    return { height: isInside ? letters(answerPart) : this === answerPart ? shown : BAR + (box() ? CARD : 0) + shown } as DOMRect;
}
const observers = new Set<() => void>();
class FakeResizeObserver {
    #callback: () => void;
    constructor(callback: () => void) {
        this.#callback = callback;
    }
    observe() {
        if (!observers.has(this.#callback)) queueMicrotask(() => observers.has(this.#callback) && this.#callback());
        observers.add(this.#callback);
    }
    disconnect() {
        observers.delete(this.#callback);
    }
}

beforeEach(() => {
    vi.stubGlobal('desktop', {
        setLive,
        setListed: vi.fn(),
        setLiveHeight,
        hide,
        setKeybinds: vi.fn(),
        onHotkey: (listener: (action: HotkeyAction) => void) => {
            hotkeys.add(listener);
            return () => void hotkeys.delete(listener);
        },
        onClickThrough: (listener: typeof clickThrough) => {
            clickThrough = listener;
            return () => {};
        },
        onUpdate: () => () => {},
        onTaken: () => () => {},
    });
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(1000);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(layout);
    room = Infinity;
    fraction = 0;
    setState({
        isConnected: true,
        settings,
        providers: [provider],
        session: live,
        error: '',
        screen: { status: 'on', message: '' },
        microphone: '',
        callSound: '',
        part: null,
        still: null,
    });
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    setState({ screen: NOT_SHARED });
});

it('only the bar is there until something happens', async () => {
    render(<App />);
    await change({});
    expect(screen.getByText('Listening')).toBeTruthy();
    expect(region()).toBe(null);
    expect(box()).toBe(null);
    expect(screen.getAllByRole('button').map(element => element.getAttribute('aria-label'))).toEqual([
        'Type a question',
        'Screenshot',
        'Choose a part of the screen',
        'Hide',
        'End',
    ]);
    expect(height()).toBe(BAR);
    expect(screen.getByRole('main').className).not.toContain('bg-');
});

it('the first height comes after the window has become a bar, also when a session follows another one', async () => {
    render(<App />);
    const isHeightLast = () => setLiveHeight.mock.invocationCallOrder.at(-1)! > setLive.mock.invocationCallOrder.at(-1)!;
    await change({});
    expect(setLive).toHaveBeenLastCalledWith(true);
    expect(isHeightLast()).toBe(true);
    await change({ session: idle });
    expect(setLive).toHaveBeenLastCalledWith(false);
    await change({ session: { ...idle, status: 'starting', message: 'Starting Claude...' } });
    expect(setLive).toHaveBeenLastCalledWith(true);
    expect(isHeightLast()).toBe(true);
    expect(height()).toBe(BAR);
});

it('an answer opens the card and reports a larger height', async () => {
    render(<App />);
    await change({ session: running(answer('1', { done: false })) });
    expect(region()!.textContent).toBe('Q1A1');
    expect(screen.getByText('1 of 1')).toBeTruthy();
    expect(height()).toBe(BAR + CARD + 4);

    await click('Close the answer');
    expect(region()).toBe(null);
    expect(height()).toBe(BAR);
    // A longer text is no new answer.
    await change({ session: running(answer('1', { text: 'A1 and more', done: false })) });
    expect(region()).toBe(null);
});

it('the height is that of the whole answer, also while the window is too small, up to 80 % of the screen', async () => {
    render(<App />);
    room = 10;
    await change({ session: running(answer('1', { text: 'x'.repeat(300), done: false })) });
    expect(height()).toBe(BAR + CARD + 302);
    await change({ session: running(answer('1', { text: 'x'.repeat(3000), done: false })) });
    expect(height()).toBe(800);
});

it('an older answer stays while a new one arrives, and the count changes', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1'), answer('2')] } });
    await click('Previous answer');
    expect(region()!.textContent).toBe('Q1A1');
    await change({ session: running(answer('1'), answer('2'), answer('3', { done: false })) });
    expect(region()!.textContent).toBe('Q1A1');
    expect(screen.getByText('1 of 3')).toBeTruthy();
});

it('the shortcuts stop at both ends, like the arrows', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1'), answer('2')] } });
    await press('nextResponse');
    expect(region()!.textContent).toBe('Q2A2');
    expect(button('Next answer').disabled).toBe(true);
    await press('previousResponse');
    await press('previousResponse');
    expect(region()!.textContent).toBe('Q1A1');
    expect(button('Previous answer').disabled).toBe(true);
});

it('previous brings a closed card back, and next does not', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1'), answer('2')] } });
    await click('Close the answer');
    await press('scrollDown');
    await press('nextResponse');
    expect(region()).toBe(null);
    await press('previousResponse');
    expect(region()!.textContent).toBe('Q2A2');
});

it('typed text survives closing the card', async () => {
    render(<App />);
    await click('Type a question');
    expect(document.activeElement).toBe(box());
    // No answer yet, so nothing to go through.
    expect(region()).toBe(null);
    expect(screen.queryByText(/ of /)).toBe(null);
    await type('half a question');
    await click('Close the answer');
    expect(box()).toBe(null);
    await click('Type a question');
    expect(box()!.value).toBe('half a question');
});

it('Escape in the text box closes the card', async () => {
    render(<App />);
    await click('Type a question');
    await act(async () => void fireEvent.keyDown(box()!, { key: 'Escape' }));
    expect(box()).toBe(null);
    // Otherwise the keyboard would begin at the top of the page again.
    expect(document.activeElement).toBe(button('Type a question'));
});

it('an arriving answer never moves the focus', async () => {
    render(<App />);
    button('Hide').focus();
    await change({ session: { ...live, answers: [answer('1')] } });
    expect(document.activeElement).toBe(button('Hide'));
});

it('sends the typed question, and keeps it when it was refused', async () => {
    render(<App />);
    await click('Type a question');
    await type(' Why? ');
    vi.mocked(ask).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await change({ session: { ...live, answers: [answer('1')] } });
    // Enter would press the first button that can send the form.
    expect([...box()!.form!.elements].filter(element => (element as HTMLButtonElement).type === 'submit')).toEqual([]);
    const send = () => act(async () => void fireEvent.submit(box()!.form!));
    await send();
    expect(ask).toHaveBeenLastCalledWith('Why?');
    expect(box()!.value).toBe(' Why? ');
    await send();
    expect(box()!.value).toBe('');
});

it('a problem opens the card and leaves the answer readable', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1')] } });
    await click('Close the answer');
    const message = 'Claude did not answer.';
    await change({ session: { ...live, answers: [answer('1')], message, isError: true } });
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(region()!.textContent).toBe('Q1A1');
    expect(screen.getByText('Problem')).toBeTruthy();

    // The same for what the page itself has to say.
    await click('Close the answer');
    await change({ error: 'There is no connection to the server. Try again.' });
    expect(screen.getByRole('alert').textContent).toBe('There is no connection to the server. Try again.');
});

it('says in words what is going on', async () => {
    render(<App />);
    await change({ session: { ...idle, status: 'starting', message: 'Starting Claude...' } });
    expect(screen.getByText('Starting')).toBeTruthy();
    expect(screen.queryByText('Starting Claude...')).toBe(null);
    expect(button('Screenshot').disabled).toBe(true);
    await change({ session: running(answer('1', { kind: 'screen', text: '', done: false })) });
    expect(screen.getByText('Reading')).toBeTruthy();
    await change({ session: running(answer('1', { kind: 'screen', done: false })) });
    expect(screen.getByText('Answering')).toBeTruthy();
    // No problem, but more than one of the words.
    await change({ session: { ...running(), message: 'Claude stopped. Starting it again...' } });
    expect(screen.getByText('Claude stopped. Starting it again...')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBe(null);
    await change({ isConnected: false });
    expect(screen.getByText('Connecting...')).toBeTruthy();
});

it('shows the question while its answer is on the way, and leaves the last answer alone', async () => {
    render(<App />);
    const asked = { kind: 'question', question: 'And when?' } as const;
    // The card stays closed until there is an answer.
    await change({ session: { ...running(), asked } });
    expect(screen.getByText('And when?')).toBeTruthy();
    expect(region()).toBe(null);
    await change({ session: { ...running(answer('1')), asked } });
    expect(screen.getByText('And when?')).toBeTruthy();
    expect(region()!.textContent).toBe('Q1A1');
    await change({ session: running(answer('1'), answer('2', { question: 'And when?', done: false })) });
    // Only the one above the answer.
    expect(screen.getAllByText('And when?')).toHaveLength(1);
    expect(region()!.textContent).toBe('And when?A2');

    await change({ session: { ...running(), asked: { kind: 'screen', question: 'Solve this' } } });
    expect(screen.getByText('Reading')).toBeTruthy();
    expect(screen.queryByText('Solve this')).toBe(null);
});

it('the sound sign moves only while something is heard', async () => {
    const { container } = render(<App />);
    const isMoving = () => container.querySelector('.sound')!.getAttribute('data-on') === 'true';
    await change({ session: { ...live, sound: null } });
    expect(screen.getByText('No sound yet')).toBeTruthy();
    expect(isMoving()).toBe(false);
    await change({ session: { ...live, sound: true } });
    expect(screen.getByText('Listening')).toBeTruthy();
    expect(isMoving()).toBe(true);
    await change({ session: live });
    expect(screen.getByText('Listening')).toBeTruthy();
    expect(isMoving()).toBe(false);
    // They can go on talking.
    await change({ session: { ...running(), sound: true } });
    expect(isMoving()).toBe(true);
    // Nobody knows what is heard now.
    await change({ isConnected: false });
    expect(isMoving()).toBe(false);
});

it('the bar shows the changed key combination', async () => {
    render(<App />);
    expect(button('Screenshot').textContent).toBe('Ctrl + ↵');
    expect(button('Hide').textContent).toBe('Ctrl + \\');
    const keybinds = { ...settings.keybinds, nextStep: 'Ctrl+J', toggleVisibility: 'Alt+Shift+Up', toggleClickThrough: 'F9' };
    await change({ settings: { ...settings, keybinds } });
    expect(button('Screenshot').textContent).toBe('Ctrl + J');
    expect(button('Hide').textContent).toBe('Alt + Shift + ↑');
    await act(async () => clickThrough(true));
    expect(screen.getByText(/^Clicks pass through/).textContent).toBe('Clicks pass through. F9 turns that off.');
});

it('the bar has a button for an answer only when something can wait for it', async () => {
    render(<App />);
    expect(screen.queryByRole('button', { name: 'Answer now' })).toBe(null);
    await change({ settings: { ...settings, answerTo: 'questions' } });
    button('Answer now');
    await change({ settings: { ...settings, answerTo: 'asked' } });
    expect(button('Answer now').title).toBe('Answer now (Ctrl + Shift + ↵)');
    // There is no room for the keys of all three.
    expect(['Answer now', 'Screenshot', 'Hide'].map(name => button(name).textContent)).toEqual(['Ctrl + Shift + ↵', '', '']);
    expect(button('Hide').title).toBe('Hide (Ctrl + \\)');
    await click('Answer now');
    expect(answerNow).toHaveBeenCalledOnce();
    await change({ session: { ...idle, status: 'starting' } });
    expect(button('Answer now').disabled).toBe(true);
});

it('every button of the call says what it does under the mouse, with its keys', async () => {
    render(<App />);
    await change({ session: running(answer('1', { text: '```\ncode\n```', done: false })), screen: NOT_SHARED });
    expect(screen.getAllByRole('button').map(({ title }) => title)).toEqual([
        'Stop the answer',
        'Type a question',
        'Share screen (Ctrl + ↵)',
        'Choose a part of the screen',
        'Hide (Ctrl + \\)',
        'End the session',
        'Close the message',
        'Copy the code',
        'Make the answer shorter (Ctrl + Shift + ,)',
        'Recap of the call so far (Ctrl + Shift + .)',
        'Copy the answer',
        'Previous answer',
        'Next answer',
        'Close the answer',
    ]);
    // Without the mouse there is no tooltip.
    expect(button('Next answer').disabled).toBe(true);
    expect(button('Next answer').className).not.toContain('disabled:pointer-events-none');
});

it('choosing a part takes the place of the answer, which is there again afterwards', async () => {
    render(<App />);
    await change({ session: running(answer('1', { text: 'x'.repeat(300), done: false })) });
    const before = height()!;
    await change({ still: new Uint8Array([1]) });
    expect(region()).toBe(null);
    expect(height()).toBeLessThan(before);
    // An answer that comes in the meantime does not take the picture away.
    await change({ session: { ...live, answers: [answer('1'), answer('2')] } });
    expect(region()).toBe(null);
    await click('Use this part');
    expect(region()!.textContent).toContain('A2');

    await change({ still: new Uint8Array([1]) });
    await click('Type a question');
    expect(document.activeElement).toBe(box());
    expect(screen.queryByRole('button', { name: 'Use this part' })).toBe(null);
});

it('a closed message comes back only when it is another one', async () => {
    render(<App />);
    const microphone = 'The microphone stopped, so what you say is not heard any more.';
    const callSound = 'The call cannot be heard right now. Trying again...';
    await change({ screen: NOT_SHARED, microphone, callSound });
    expect(screen.getByText(callSound)).toBeTruthy();
    expect(button('Share screen')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getAllByRole('button', { name: 'Close the message' })[0]!));
    expect(screen.queryByText(NOT_SHARED.message)).toBe(null);
    expect(screen.getByText(microphone)).toBeTruthy();
    await change({ session: running() });
    await change({ screen: { ...NOT_SHARED } });
    expect(screen.queryByText(NOT_SHARED.message)).toBe(null);
    await change({ screen: { status: 'off', message: 'Screen sharing stopped, so screenshots are off.' } });
    expect(screen.getByText('Screen sharing stopped, so screenshots are off.')).toBeTruthy();
});

it('the height does not shrink while an answer runs', async () => {
    render(<App />);
    const long = answer('1', { text: 'x'.repeat(100), done: false });
    const short = answer('1', { text: 'x'.repeat(40), done: false });
    const tall = BAR + CARD + 102;
    await change({ session: running(long) });
    await change({ session: running(short) });
    expect(height()).toBe(tall);
    await change({ session: { ...live, answers: [{ ...short, done: true }] } });
    expect(height()).toBe(tall - 60);

    // Another answer begins again.
    await change({ session: running(answer('2', { done: false })) });
    expect(height()).toBe(BAR + CARD + 4);
    // So does the card after it was closed.
    await change({ session: running(answer('2', { text: 'x'.repeat(90), done: false })) });
    await click('Close the answer');
    expect(height()).toBe(BAR);
    await change({ session: running(answer('2', { done: false })) });
    await press('previousResponse');
    expect(height()).toBe(BAR + CARD + 4);
});

it('a longer answer that runs does not hold the window open for an older one', async () => {
    render(<App />);
    await change({ session: running(answer('1'), answer('2', { text: 'x'.repeat(100), done: false })) });
    expect(height()).toBe(BAR + CARD + 102);
    await press('previousResponse');
    expect(height()).toBe(BAR + CARD + 4);
    await press('nextResponse');
    expect(height()).toBe(BAR + CARD + 102);
});

it('a longer older answer does not hold the window open for one that has just begun', async () => {
    render(<App />);
    const old = [answer('1', { text: 'x'.repeat(100) }), answer('2')];
    await change({ session: { ...live, answers: old } });
    await press('previousResponse');
    await change({ session: running(...old, answer('3', { done: false })) });
    expect(height()).toBe(BAR + CARD + 102);
    await press('nextResponse');
    await press('nextResponse');
    expect(region()!.textContent).toBe('Q3A3');
    expect(height()).toBe(BAR + CARD + 4);
});

it('a fraction of a pixel never takes away from the height', async () => {
    render(<App />);
    fraction = 0.4;
    await change({ session: { ...live, answers: [answer('1')] } });
    expect(height()).toBe(BAR + CARD + 4.4);
});

it('two presses at once are two steps', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1'), answer('2'), answer('3')] } });
    const pressTwice = (action: HotkeyAction) => act(async () => [1, 2].forEach(() => hotkeys.forEach(listener => listener(action))));
    await pressTwice('previousResponse');
    expect(region()!.textContent).toBe('Q1A1');
    await pressTwice('nextResponse');
    expect(region()!.textContent).toBe('Q3A3');
});

it('a question typed while the session starts is not sent and stays', async () => {
    render(<App />);
    await change({ session: { ...idle, status: 'starting', message: 'Starting Claude...' } });
    await click('Type a question');
    await type('Why?');
    await act(async () => void fireEvent.submit(box()!.form!));
    expect(ask).not.toHaveBeenCalled();
    expect(box()!.value).toBe('Why?');
});

it('strong text is marked, and not with the setting off', async () => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1', { text: 'Say **this**.' })] } });
    const isMarked = () => screen.getByText('this').closest('.marked') !== null;
    expect(isMarked()).toBe(true);
    await change({ settings: { ...settings, marker: false } });
    expect(isMarked()).toBe(false);
});

it('copies the answer that is shown, and not before it has text', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<App />);
    await change({ session: running(answer('1', { text: '**First** answer.' }), answer('2', { text: '', done: false })) });
    expect(button('Copy the answer').disabled).toBe(true);
    await click('Previous answer');
    await click('Copy the answer');
    expect(writeText.mock.calls).toEqual([['First answer.']]);
    expect(button('Copied')).toBeTruthy();
    // It is about the other answer.
    await click('Next answer');
    expect(button('Copy the answer')).toBeTruthy();
});

it('an answer can be stopped from its question to its end', async () => {
    render(<App />);
    const stop = () => screen.queryByRole('button', { name: 'Stop the answer' });
    expect(stop()).toBe(null);
    await change({ session: { ...running(), asked: { kind: 'question', question: 'Why?' } } });
    expect(stop()).toBeTruthy();
    await change({ session: running(answer('1', { done: false })) });
    await click('Stop the answer');
    expect(stopAnswer).toHaveBeenCalledOnce();
    stop()!.focus();
    await change({ session: { ...live, answers: [answer('1')] } });
    expect(stop()).toBe(null);
    // The focus is not lost with the button.
    expect(document.activeElement).toBe(button('Type a question'));
});

it('makes the answer that is shown shorter, and goes to the new one', async () => {
    render(<App />);
    const answers = [answer('1'), answer('2')];
    await change({ session: { ...live, answers } });
    expect(button('Make the answer shorter').textContent).toBe('ShorterCtrl + Shift + ,');
    await click('Previous answer');
    button('Make the answer shorter').focus();
    await click('Make the answer shorter');
    expect(vi.mocked(shorten).mock.calls).toEqual([['1']]);
    await change({ session: { ...running(...answers), asked: { kind: 'aside', question: 'Shorter: Q1' } } });
    expect(screen.getByText('Shorter: Q1')).toBeTruthy();
    // The old one stays until then, and the focus stays on the button.
    expect(region()!.textContent).toBe('Q1A1');
    expect(document.activeElement).toBe(button('Make the answer shorter'));
    const shorter = answer('3', { kind: 'aside', question: 'Shorter: Q1' });
    await change({ session: running(...answers, { ...shorter, done: false }) });
    expect(region()!.textContent).toBe('Shorter: Q1A3');
    // Only that one.
    await change({ session: { ...live, answers: [...answers, shorter] } });
    await click('Previous answer');
    await change({ session: running(...answers, shorter, answer('4', { done: false })) });
    expect(region()!.textContent).toBe('Q2A2');
});

it('a held shortcut asks once, also when the answer is there before the key is released', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    render(<App />);
    await change({ session: { ...live, answers: [answer('1')] } });
    await press('shorter');
    now.mockReturnValue(5900);
    await press('shorter');
    now.mockReturnValue(6800);
    await press('shorter');
    expect(shorten).toHaveBeenCalledOnce();
    // Released in the meantime.
    now.mockReturnValue(7800);
    await press('shorter');
    expect(shorten).toHaveBeenCalledTimes(2);
});

it('both work by shortcut with the card closed, but not while an answer is written or before the first one', async () => {
    // Each press is a new one.
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
    render(<App />);
    await press('shorter');
    expect(shorten).not.toHaveBeenCalled();
    await click('Type a question');
    // There is nothing to make shorter yet.
    expect(screen.queryByRole('button', { name: 'Make the answer shorter' })).toBe(null);
    expect(button('Recap of the call so far')).toBeTruthy();
    await press('recap');
    expect(recap).toHaveBeenCalledOnce();

    await change({ session: running(answer('1'), answer('2', { done: false })) });
    await press('shorter');
    await press('recap');
    for (const name of ['Make the answer shorter', 'Recap of the call so far']) {
        expect(button(name).getAttribute('aria-disabled')).toBe('true');
        await click(name);
    }
    expect(shorten).not.toHaveBeenCalled();
    expect(recap).toHaveBeenCalledOnce();

    await change({ session: { ...live, answers: [answer('1'), answer('2')] } });
    await click('Close the answer');
    await press('shorter');
    expect(vi.mocked(shorten).mock.calls).toEqual([['2']]);
});

it('types the code of the answer that is shown, and only on the press of its keys', async () => {
    // Each press is a new one.
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
    const problem = () => screen.getByRole('alert').textContent;
    const withCode = answer('1', { text: 'Install it:\n```sh\nnpm i\n```\nThen:\n```ts\nif (a) {\n    b(1);\n}\n```\nDone.' });
    render(<App />);
    await press('typeCode');
    expect(problem()).toContain('Open the answer');

    await change({ session: running({ ...withCode, done: false }), error: '' });
    await press('typeCode');
    expect(problem()).toContain('not finished');
    await change({ session: { ...live, answers: [withCode] }, error: '' });
    expect(typeInEditor).not.toHaveBeenCalled();
    await press('typeCode');
    // The longest one, as it is in the answer.
    expect(vi.mocked(typeInEditor).mock.calls).toEqual([['if (a) {\n    b(1);\n}']]);

    // The one that is shown counts, not the newest one.
    await change({ session: { ...live, answers: [withCode, answer('2')] } });
    await press('typeCode');
    expect(problem()).toContain('no code');
    await change({ error: '' });
    await press('previousResponse');
    await press('typeCode');
    expect(typeInEditor).toHaveBeenCalledTimes(2);
    await click('Close the answer');
    await press('typeCode');
    expect(problem()).toContain('Open the answer');
    expect(typeInEditor).toHaveBeenCalledTimes(2);
});

it('changes the open file when the answer has a new version of it, but never without knowing which one the AI has read', async () => {
    // Each press is a new one.
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
    const text = 'Run it:\n```sh\nnode demo.ts --with a very long command\n```\nThe new one:\n```ts new-version\nb();\n```';
    render(<App />);
    await change({ session: { ...live, answers: [answer('1', { text, fileVersion: 'v1' })] } });
    expect(document.body.textContent).not.toContain('new-version');
    await press('typeCode');
    expect(vi.mocked(typeInEditor).mock.calls).toEqual([['b();', 'v1']]);

    await change({ session: { ...live, answers: [answer('2', { text })] } });
    await press('typeCode');
    expect(screen.getByRole('alert').textContent).toContain('cannot change the open file');
    expect(typeInEditor).toHaveBeenCalledOnce();
});

it.each([
    ['without a language', '```new-version\nall:\n\tmake\n```'],
    ['without a language, after a space', 'Changed.\n``` new-version\nall:\n\tmake\n```\nDone.'],
    ['with four backticks', '````md new-version\nall:\n\tmake\n````'],
    ['with the same last line behind it', '```md new-version\nall:\n\tmake\n```\n\nmake'],
    ['in a list', '1. New:\n    ```ts new-version\n    all:\n    \tmake\n    ```\n2. Done.'],
])('knows a new version of the file %s', async (_what, text) => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1', { text, fileVersion: 'v1' })] } });
    await press('typeCode');
    expect(vi.mocked(typeInEditor).mock.calls).toEqual([['all:\n\tmake', 'v1']]);
});

it.each([
    ['cut off', '```ts new-version\na();\nb();'],
    ['cut off in its last line', '```ts new-version\na();\n``'],
    ['cut off after nothing but blanks', 'New:\n```ts new-version\n    \n'],
    ['cut off after a line break', '```ts new-version\na();\n\n'],
    ['cut off in a quote', '> ```ts new-version\n> a();\n>     b();'],
    ['cut off in a quote after a line break', '> ```ts new-version\n> a();\n> '],
    ['cut off by the text behind a list', '- ```ts new-version\n  a();\n\nDone.'],
    ['ended by code in the file', '```md new-version\n# Use\n```sh\nmake\n```\nThe end.\n```'],
    ['cut off in a list', '1. New:\n    ```ts new-version\n    a();\n    b();\n'],
])('never makes a file of a new version that is %s', async (_what, text) => {
    render(<App />);
    await change({ session: { ...live, answers: [answer('1', { text, fileVersion: 'v1' })] } });
    await press('typeCode');
    expect(screen.getByRole('alert').textContent).toContain('cannot change the open file');
    expect(typeInEditor).not.toHaveBeenCalled();
});

it('a held key types the code only once', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(5000);
    render(<App />);
    await change({ session: { ...live, answers: [answer('1', { text: '```\na\n```' })] } });
    await press('typeCode');
    await press('typeCode');
    expect(typeInEditor).toHaveBeenCalledOnce();
});

it('code gets its colours when the answer is finished, also one that was cut off', async () => {
    render(<App />);
    const text = '```js\nconst a = 1;';
    await change({ session: running(answer('1', { text, done: false })) });
    expect(region()!.querySelector('pre')?.textContent).toBe('const a = 1;\n');
    expect(region()!.querySelector('.hljs-keyword')).toBe(null);
    await change({ session: running(answer('1', { text })) });
    expect(region()!.querySelector('.hljs-keyword')?.textContent).toBe('const');
});

it('does not send the same height again while a capped answer grows or the user types', async () => {
    render(<App />);
    room = 10;
    await change({ session: running(answer('1', { text: 'x'.repeat(1000), done: false })) });
    expect(height()).toBe(800);
    setLiveHeight.mockClear();

    for (let length = 1100; length <= 1500; length += 100) {
        await change({ session: running(answer('1', { text: 'x'.repeat(length), done: false })) });
    }
    fireEvent.change(box()!, { target: { value: 'Follow-up question' } });
    expect(setLiveHeight).not.toHaveBeenCalled();

    await click('Close the answer');
    expect(setLiveHeight).toHaveBeenCalledTimes(1);
    expect(height()).toBe(BAR);
});
