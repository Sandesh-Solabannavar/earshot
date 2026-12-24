// @vitest-environment happy-dom
import type { SessionRecord } from '@earshot/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, click, field, setUp, tearDown } from '../../../test/settings.tsx';
import { provider, settings, summary } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { deleteHistory, deleteSession, getSession, searchCalls } from '../../client.ts';
import { getState, setState } from '../../store.ts';

vi.mock('../../client.ts');

const minutes = (count: number) => count * 60_000;
const sessions = [
    summary('3', '2026-03-09T10:05', { profile: 'sales', messageCount: 12, screenCount: 1 }),
    summary('2', '2026-01-05T09:00', { profile: 'interview', messageCount: 1, screenCount: 1 }),
    summary('1', '2025-12-24T18:30'),
];
const { createdAt } = sessions[1]!;
/** As versions before 0.0.1 wrote it. */
const record: SessionRecord = {
    sessionId: '2',
    createdAt,
    lastUpdated: createdAt + minutes(24),
    profile: 'interview',
    customPrompt: null,
    conversationHistory: [{ timestamp: createdAt + minutes(1), transcription: 'What is <b>a</b> **mutex**?', ai_response: 'A **lock**.' }],
    screenAnalysisHistory: [{ timestamp: createdAt + minutes(2), prompt: 'The long prompt', response: 'Use `map`.', model: 'm' }],
};

const fullText = [
    { timestamp: createdAt, isOwn: false, text: 'Hello, can you hear me?' },
    { timestamp: createdAt + minutes(1), isOwn: false, text: 'What is a mutex?' },
    { timestamp: createdAt + minutes(2), isOwn: true, text: 'A <b>lock</b>.' },
];

const rows = () => screen.queryAllByRole('listitem').map(({ textContent }) => textContent);
const heading = () => screen.getByRole('heading', { name: 'Job interview' });
/** The line below the heading. */
const line = () => heading().nextElementSibling!.textContent;
const panel = () => screen.getByRole('tabpanel');
const showTab = (name: string) => act(async () => void fireEvent.mouseDown(screen.getByRole('tab', { name })));
const isHome = () => screen.queryByRole('button', { name: 'Start session' }) !== null;
const open = async (change: Partial<SessionRecord> = {}) => {
    vi.mocked(getSession).mockResolvedValue({ ...record, ...change });
    render(<App />);
    await click(/^Job interview/);
};

beforeEach(() => {
    setUp();
    vi.mocked(getSession).mockResolvedValue(record);
    vi.mocked(deleteSession).mockImplementation(async id => {
        setState({ history: getState().history?.filter(session => session.id !== id) });
        return true;
    });
    setState({ history: sessions });
});
afterEach(() => {
    tearDown();
    vi.useRealTimers();
});

it('shows a call from before 0.0.1, with the questions as plain text, the answers as Markdown and no long prompt', async () => {
    await open();
    expect(getSession).toHaveBeenCalledWith('2');
    expect(isHome()).toBe(false);
    expect(button(/^Job interview/).getAttribute('aria-current')).toBe('page');
    expect(button('New session').getAttribute('aria-current')).toBe(null);
    expect(panel().textContent).toContain('What is <b>a</b> **mutex**?');
    expect(panel().textContent).toContain('09:01');
    expect(panel().querySelector('strong')?.textContent).toBe('lock');

    await showTab('Screenshots, 1');
    expect(panel().querySelector('code')?.textContent).toBe('map');
    expect(panel().textContent).not.toContain('The long prompt');
    expect(panel().textContent).not.toContain('mutex');
    await click('New session');
    expect(isHome()).toBe(true);
    expect(rows()).toHaveLength(3);
});

it('a call from before 0.0.1 shows no provider', async () => {
    await open();
    expect(line()).toBe('Jan 5, 2026 at 09:00, 24 minutes');
});

it('names the provider and the model of a newer call, with the label when the list has one', async () => {
    await open({ provider: 'claude', model: 'claude-sonnet-5-6' });
    expect(line()).toBe('Jan 5, 2026 at 09:00, 24 minutes, answered by Claude claude-sonnet-5-6');
    await act(async () =>
        setState({ providers: [{ ...provider, models: [{ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', efforts: [], defaultEffort: null }] }] })
    );
    expect(line()).toBe('Jan 5, 2026 at 09:00, 24 minutes, answered by Claude Sonnet 5.6');
});

it('names the model that took over as well', async () => {
    await open({ provider: 'claude', model: 'opus', fallback: { provider: 'codex', model: 'gpt-x' } });
    expect(line()).toBe('Jan 5, 2026 at 09:00, 24 minutes, answered by Claude opus, then codex gpt-x');
});

it('marks the words to say only while the marker is on', async () => {
    await open();
    expect(panel().querySelector('.marked strong')?.textContent).toBe('lock');
    await act(async () => setState({ settings: { ...settings, marker: false } }));
    expect(panel().querySelector('.marked')).toBe(null);
    expect(panel().querySelector('strong')?.textContent).toBe('lock');
});

it('an answer to a question without words has no empty heading', async () => {
    await open({ conversationHistory: [{ timestamp: createdAt, transcription: ' ', ai_response: 'Only the answer.' }] });
    expect(panel().textContent).toContain('Only the answer.');
    expect(panel().querySelector('h3')).toBe(null);
});

it('an empty tab says that nothing was saved', async () => {
    await open({ screenAnalysisHistory: [] });
    await showTab('Screenshots, 0');
    expect(panel().textContent).toBe('Nothing was saved here.');
});

it('a call that cannot be read shows why, Home stays and the others can be opened', async () => {
    vi.mocked(getSession).mockImplementationOnce(async () => (setState({ error: 'This session could not be found or read.' }), undefined));
    render(<App />);
    await click(/^Sales call/);
    expect(screen.getByRole('alert').textContent).toBe('This session could not be found or read.');
    expect(isHome()).toBe(true);
    expect(rows()).toHaveLength(3);
    await click(/^Job interview/);
    expect(heading()).toBeTruthy();
});

it('deletes a call only after confirming, and then shows Home', async () => {
    await open();
    await click('Delete');
    expect(deleteSession).not.toHaveBeenCalled();
    expect(screen.getByText(/deletes the call with all its answers.*cannot be undone/)).toBeTruthy();
    // The safe choice has the focus.
    expect(document.activeElement).toBe(button('Keep'));
    await click('Keep');
    expect(document.activeElement).toBe(button('Delete'));
    expect(deleteSession).not.toHaveBeenCalled();

    await click('Delete');
    await click('Yes, delete');
    expect(vi.mocked(deleteSession).mock.calls).toEqual([['2']]);
    expect(isHome()).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Job interview/ })).toBe(null);
    expect(document.activeElement).toBe(screen.getByRole('main'));
});

it('goes to Home after a delete also when the list cannot be read any more', async () => {
    vi.mocked(deleteSession).mockImplementation(async () => (setState({ history: null }), true));
    await open();
    await click('Delete');
    await click('Yes, delete');
    expect(isHome()).toBe(true);
});

it('keeps a call that could not be deleted, and shows why', async () => {
    vi.mocked(deleteSession).mockImplementation(async () => (setState({ error: 'Could not delete the call.' }), false));
    await open();
    await click('Delete');
    await click('Yes, delete');
    expect(heading()).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Could not delete the call.');
    expect(rows()).toHaveLength(3);
});

it('while one delete runs there is no second one, and it does not close another call at its end', async () => {
    vi.mocked(getSession).mockImplementation(async id => ({ ...record, sessionId: id, profile: id === '3' ? 'sales' : 'interview' }));
    const deleted = Promise.withResolvers<boolean>();
    vi.mocked(deleteSession).mockReturnValueOnce(deleted.promise);
    render(<App />);
    await click(/^Job interview/);
    await click('Delete');
    await click('Yes, delete');
    const cannotDelete = async () => {
        expect(button('Delete').getAttribute('aria-disabled')).toBe('true');
        await click('Delete');
        expect(screen.queryByRole('alertdialog')).toBe(null);
    };
    await cannotDelete();
    await click(/^Sales call/);
    await cannotDelete();

    await act(async () => {
        setState({ history: sessions.filter(({ id }) => id !== '2') });
        deleted.resolve(true);
    });
    expect(screen.getByRole('heading', { name: 'Sales call' })).toBeTruthy();
    expect(button('Delete').getAttribute('aria-disabled')).toBe('false');
    expect(rows()).toHaveLength(2);
});

it('opens the call that was clicked last, also when the one before arrives later', async () => {
    const first = Promise.withResolvers<SessionRecord>();
    vi.mocked(getSession).mockReturnValueOnce(first.promise);
    render(<App />);
    await click(/^Sales call/);
    await click(/^Job interview/);
    await act(async () => first.resolve({ ...record, conversationHistory: [{ timestamp: 0, transcription: 'The older click', ai_response: '' }] }));
    expect(panel().textContent).toContain('mutex');
});

it('a call that arrives after a click on "New session" is not opened any more', async () => {
    const late = Promise.withResolvers<SessionRecord>();
    vi.mocked(getSession).mockReturnValueOnce(late.promise);
    render(<App />);
    await click(/^Job interview/);
    await click('New session');
    await act(async () => late.resolve(record));
    expect(isHome()).toBe(true);
});

it('another call begins at its conversation', async () => {
    await open();
    await showTab('Screenshots, 1');
    vi.mocked(getSession).mockResolvedValue({ ...record, sessionId: '3' });
    await click(/^Sales call/);
    expect(screen.getByRole('tab', { name: 'Conversation' }).getAttribute('aria-selected')).toBe('true');
});

it('stays open behind the settings, and closes when all past calls are deleted there', async () => {
    vi.mocked(deleteHistory).mockImplementation(async () => (setState({ history: [] }), true));
    await open();
    await click('Settings');
    await click('Close');
    await aMoment();
    expect(heading()).toBeTruthy();

    await click('Settings');
    await click('Your data');
    await click('Delete past calls');
    await click('Yes, delete');
    await click('Close');
    expect(isHome()).toBe(true);
});

it('copies each answer of a past call, also those to screenshots', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await open();
    await click('Copy the answer');
    await showTab('Screenshots, 1');
    await click('Copy the answer');
    expect(writeText.mock.calls).toEqual([['A lock.'], ['Use `map`.']]);
});

it('copies the whole call as plain text in its order, with the date, but without the notes, the long prompt, the summary and the full text', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.useFakeTimers({ now: createdAt + minutes(60), toFake: ['Date'] });
    await open({
        ...{ provider: 'claude', model: 'opus', customPrompt: 'My private notes', summary: '## Summary\nOf the call', fullText },
        conversationHistory: [
            ...record.conversationHistory,
            // An answer without an end must not change the ones after it.
            { timestamp: createdAt + minutes(3), transcription: '[I said]: Hm.\nAnd **why**?', ai_response: '```js\nlock(' },
            { timestamp: createdAt + minutes(4), transcription: ' ', ai_response: 'Say **this**.' },
            { timestamp: createdAt + minutes(5), transcription: 'Stopped?', ai_response: '' },
        ],
    });
    expect(line()).toContain('Today');
    await showTab('Summary');
    await click('Copy call');
    expect(writeText.mock.calls).toEqual([
        [
            `Job interview
Jan 5, 2026 at 09:00, 24 minutes, answered by Claude opus

09:01
Question: What is <b>a</b> **mutex**?
Answer: A lock.

09:02
Screenshot
Answer: Use \`map\`.

09:03
Question: [I said]: Hm.
And **why**?
Answer: \`\`\`js
lock(

09:04
Answer: Say this.

09:05
Question: Stopped?`,
        ],
    ]);
    expect(button('Copied')).toBeTruthy();
});

it('shows the full text when it was saved, with who said it, and copies it on its own', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.useFakeTimers({ now: createdAt + minutes(60), toFake: ['Date'] });
    await open();
    expect(screen.queryByRole('tab', { name: 'Full text' })).toBe(null);
    await click('Delete');
    expect(screen.getByRole('alertdialog').textContent).not.toContain('full text');
    await click('Keep');

    vi.mocked(getSession).mockResolvedValue({ ...record, sessionId: '3', fullText });
    await click(/^Sales call/);
    expect(panel().textContent).toContain('**mutex**');
    await showTab('Full text');
    expect([...panel().querySelectorAll('.grid')].map(({ textContent }) => textContent)).toEqual([
        '09:00The callHello, can you hear me?',
        '09:01What is a mutex?',
        '09:02YouA <b>lock</b>.',
    ]);
    await click('Copy full text');
    expect(writeText.mock.calls).toEqual([
        [
            `Job interview
Jan 5, 2026 at 09:00, 24 minutes

09:00 The call: Hello, can you hear me?
09:01 The call: What is a mutex?
09:02 You: A <b>lock</b>.`,
        ],
    ]);
    await click('Delete');
    expect(screen.getByRole('alertdialog').textContent).toContain('its full text');
});

it('a call with nothing but its full text begins there', async () => {
    const fallback = { provider: 'codex', model: 'gpt-x' };
    await open({ provider: 'claude', model: 'opus', fallback, conversationHistory: [], screenAnalysisHistory: [], fullText });
    expect(line()).toBe('Jan 5, 2026 at 09:00, 24 minutes');
    expect(panel().textContent).toContain('Hello, can you hear me?');
    expect(button('Copy call').disabled).toBe(true);
    await showTab('Summary');
    expect(button('Write summary and follow-up')).toBeTruthy();
    expect(panel().textContent).toContain('Sends this call with its full text to');
});

it('says when the call was not copied, and an empty call has nothing to copy', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('no')) } });
    await open();
    await click('Copy call');
    expect(button('Not copied')).toBeTruthy();
    vi.mocked(getSession).mockResolvedValue({ ...record, sessionId: '3', conversationHistory: [], screenAnalysisHistory: [] });
    await click(/^Sales call/);
    expect(button('Copy call').disabled).toBe(true);
});

it('a call that a search has found opens at that place, with the words highlighted while they are searched', async () => {
    const highlights = new Map<string, Set<Range>>();
    const words = () => [...(highlights.get('found') ?? [])].map(String);
    vi.stubGlobal('CSS', { highlights });
    vi.stubGlobal('Highlight', Set);
    // Each question and answer is 100 px high.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        return new DOMRect(0, this.matches('[role=tabpanel] .grid') ? 50 + 100 * [...this.parentElement!.children].indexOf(this) : 50);
    });
    const [question] = record.conversationHistory;
    vi.mocked(getSession).mockResolvedValue({
        ...record,
        fullText,
        conversationHistory: [
            question!,
            { ...question!, transcription: 'And a map?', ai_response: 'A **Map** has keys.\n\n```js\nconsole.log(map);\n```' },
        ],
    });
    const find = async (query: string, kind: 'question' | 'screen' | 'heard', position: number) => {
        vi.mocked(searchCalls).mockResolvedValue({ hits: [{ id: '2', kind, position, text: `Found ${query}` }], error: '' });
        fireEvent.change(field('Search your calls'), { target: { value: query } });
        await screen.findByText((_, element) => element?.tagName === 'SPAN' && element.textContent === `Found ${query}`);
        await click(/^Job interview/);
    };
    render(<App />);
    await find('map', 'question', 1);
    expect(panel().scrollTop).toBe(100);
    expect(words()).toEqual(['map', 'Map', 'map']);
    // The colours of code cut it into three.
    expect(panel().querySelector('pre span')?.textContent).toBe('console');
    fireEvent.change(field('Search your calls'), { target: { value: 'console.log(' } });
    expect(words()).toEqual(['console.log(']);

    // A second click goes back to it.
    panel().scrollTop = 0;
    await showTab('Screenshots, 1');
    expect(words()).toEqual([]);
    await click(/^Job interview/);
    expect(panel().scrollTop).toBe(100);

    // The same call again, at another place.
    await find('use', 'screen', 0);
    expect(panel().textContent).toContain('Use map.');
    expect(panel().scrollTop).toBe(0);
    expect(words()).toEqual(['Use']);

    await find('mutex', 'heard', 1);
    expect(screen.getByRole('tab', { name: 'Full text' }).getAttribute('aria-selected')).toBe('true');
    expect(panel().scrollTop).toBe(100);
    expect(words()).toEqual(['mutex']);
    await find('use', 'screen', 0);

    fireEvent.change(field('Search your calls'), { target: { value: '' } });
    expect(highlights.size).toBe(0);
    expect(panel().textContent).toContain('Use map.');

    fireEvent.change(field('Search your calls'), { target: { value: 'use' } });
    expect(words()).toEqual(['Use']);
    await click('New session');
    expect(highlights.size).toBe(0);
});
