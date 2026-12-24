// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { click, field, setUp, tearDown } from '../../../test/settings.tsx';
import { summary } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { loadHistory, searchCalls } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');

const sessions = [
    summary('5', '2026-03-09T10:05', { profile: 'sales', messageCount: 12, screenCount: 1 }),
    summary('4', '2026-03-09T09:00', { profile: 'interview', messageCount: 2 }),
    summary('3', '2026-03-08T16:00', { profile: 'exam', messageCount: 1, screenCount: 2 }),
    summary('2', '2026-01-05T09:00', { profile: 'interview', messageCount: 3 }),
    summary('1', '2025-12-24T18:30'),
];

const rows = () => screen.queryAllByRole('listitem').map(({ textContent }) => textContent);
const days = () => screen.queryAllByRole('heading').map(({ textContent }) => textContent);
const search = (value: string) => fireEvent.change(field('Search your calls'), { target: { value } });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-09T12:00') });
    setUp();
    setState({ history: sessions });
});
afterEach(() => {
    tearDown();
    vi.useRealTimers();
});

it('lists the calls by day', () => {
    render(<App />);
    expect(days()).toEqual(['Today', 'Yesterday', 'Jan 5, 2026', 'Dec 24, 2025']);
    expect(rows()).toEqual([
        'Sales call10:05, 12 answers, 1 screenshot',
        'Job interview09:00, 2 answers',
        'Exam16:00, 1 answer, 2 screenshots',
        'Job interview09:00, 3 answers',
        'Call18:30, empty',
    ]);
});

it('searches by profile, the line below it, day and date', async () => {
    render(<App />);
    const found = (query: string) => {
        search(query);
        return rows().map(text => text!.slice(0, 5));
    };
    expect(found('SALES')).toEqual(['Sales']);
    expect(found('jan 5')).toEqual(['Job i']);
    expect(found('2026')).toHaveLength(4);
    expect(found('2 answers')).toEqual(['Sales', 'Job i']);
    expect(found('1 screenshot')).toEqual(['Sales']);
    expect(found('empty')).toEqual(['Call1']);
    expect(found('yesterday')).toEqual(['Exam1']);
    expect(days()).toEqual(['Yesterday']);
    // Also the date of a call that is listed under "Today".
    expect(found('mar 9')).toHaveLength(2);
    expect(found('  ')).toHaveLength(5);
    expect(found('nothing like this')).toEqual([]);
    // Nobody knows yet whether the words are in a call.
    expect(screen.getByText('Searching...')).toBeTruthy();
    expect(await screen.findByText('No call matches.')).toBeTruthy();
});

it('an unknown profile keeps its own name', () => {
    setState({ history: [summary('1', '2026-01-05T09:00', { profile: 'constructor' })] });
    render(<App />);
    expect(rows()).toEqual(['constructor09:00, empty']);
});

it('says so while the list is loaded, and when there are no calls', async () => {
    setState({ history: undefined });
    render(<App />);
    expect(screen.getByText('Loading...')).toBeTruthy();
    expect(screen.queryByText('Your calls will be listed here.')).toBe(null);
    await act(async () => setState({ history: [] }));
    expect(screen.queryByText('Loading...')).toBe(null);
    expect(screen.getByText('Your calls will be listed here.')).toBeTruthy();
});

it('a list that cannot be read shows why beside it, and can be loaded again', async () => {
    const reason = 'Could not read /made/up/history. Check its permissions.';
    setState({ history: null, historyError: reason, error: 'The session ended.' });
    render(<App />);
    const line = `Your calls could not be loaded. ${reason}`;
    expect(screen.getByText(line).getAttribute('role')).toBe('status');
    // It hides nothing that Home has to say.
    expect(screen.getByRole('alert').textContent).toBe('The session ended.');
    expect(screen.queryByText('Loading...')).toBe(null);

    // These take away the error of the page.
    await click('Settings');
    await click('Close');
    expect(screen.queryByRole('alert')).toBe(null);
    expect(screen.getByText(line)).toBeTruthy();

    vi.mocked(loadHistory).mockClear();
    vi.mocked(loadHistory).mockImplementationOnce(async () => setState({ history: sessions }));
    await click('Try again');
    expect(loadHistory).toHaveBeenCalledOnce();
    expect(rows()).toHaveLength(5);
    expect(screen.queryByText(line)).toBe(null);
});

it('finds calls by what was said, and shows the place with the words marked', async () => {
    vi.mocked(searchCalls).mockResolvedValue({
        hits: [{ id: '3', kind: 'question', position: 0, text: '… contents and an Index. In (short)' }],
        error: '',
    });
    render(<App />);
    search(' in index ');
    const place = await screen.findByText(/contents and an/);
    expect(rows()).toEqual(['Exam16:00, 1 answer, 2 screenshots… contents and an Index. In (short)']);
    expect([...place.querySelectorAll('mark')].map(({ textContent }) => textContent)).toEqual(['Index', 'In']);
    // Signs of a pattern are only text.
    search('(short');
    await vi.waitFor(() => expect(place.querySelector('mark')?.textContent).toBe('(short'));

    // The others by their name, without a place.
    search('interview');
    expect(rows()).toEqual(['Job interview09:00, 2 answers', expect.stringContaining('(short)'), 'Job interview09:00, 3 answers']);

    search('');
    expect(rows()).toHaveLength(5);
    await vi.waitFor(() => expect(document.querySelector('mark')).toBe(null));
});

it('asks once for a word that is typed quickly, and an answer that comes late changes nothing', async () => {
    const late = Promise.withResolvers<Awaited<ReturnType<typeof searchCalls>>>();
    vi.mocked(searchCalls).mockReturnValueOnce(late.promise);
    render(<App />);
    for (const query of ['s', 'sl', 'slow ']) search(query);
    await vi.waitFor(() => expect(searchCalls).toHaveBeenCalled());
    search('quick');
    await vi.waitFor(() => expect(screen.getByText('No call matches.')).toBeTruthy());
    await act(async () => late.resolve({ hits: [{ id: '3', kind: 'question', position: 0, text: 'slow' }], error: 'Too late.' }));
    expect(rows()).toEqual([]);
    expect(vi.mocked(searchCalls).mock.calls).toEqual([['slow'], ['quick']]);
});

it('says that a search failed, and searches again after a lost connection', async () => {
    const line = 'Your calls could not be searched. Could not read the database.';
    vi.mocked(searchCalls).mockResolvedValueOnce({ hits: [], error: 'Could not read the database.' });
    render(<App />);
    search('mutex');
    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByText('No call matches.')).toBe(null);
    // It hides nothing that Home has to say.
    expect(screen.queryByRole('alert')).toBe(null);

    await act(async () => setState({ isConnected: false }));
    vi.mocked(searchCalls).mockResolvedValue({ hits: [{ id: '3', kind: 'question', position: 0, text: 'A mutex' }], error: '' });
    await act(async () => setState({ isConnected: true }));
    await vi.waitFor(() => expect(rows()).toEqual(['Exam16:00, 1 answer, 2 screenshotsA mutex']));
    expect(screen.queryByText(line)).toBe(null);
});
