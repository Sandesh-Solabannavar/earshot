import type { Answer, ProviderInfo } from '@earshot/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { provider, summary } from '../test/state.ts';
import {
    answerIndex,
    canStart,
    type CardEvent,
    cardAfter,
    choiceName,
    describeSession,
    describeUsage,
    elapsed,
    formatLength,
    groupByDay,
    stepAnswer,
    themeOf,
} from './view.ts';

// With summer time, from 29 March to 25 October 2026.
beforeEach(() => vi.stubEnv('TZ', 'Europe/Berlin'));
afterEach(() => vi.unstubAllEnvs());

const answers = (...ids: string[]): Answer[] => ids.map(id => ({ id, kind: 'question', question: '', text: id, done: true }));

it('names the effort of a model, but not for one without levels', () => {
    const model = (id: string, efforts: string[]) => ({ id, label: id.toUpperCase(), efforts, defaultEffort: null });
    const providers = [{ ...provider, models: [model('a', ['low']), model('b', [])] }];
    const nameOf = (model: string, effort: string | null) => choiceName(providers, { provider: 'claude', model, effort });
    expect([nameOf('a', 'low'), nameOf('b', 'low'), nameOf('c', 'xhigh'), nameOf('c', null)]).toEqual([
        'Claude A (Low)',
        'Claude B',
        'Claude c (Extra High)',
        'Claude c',
    ]);
});

it('shows a new answer at once only when the newest one was being viewed', () => {
    expect(answerIndex([], null)).toBe(-1);
    expect(answerIndex(answers('a'), null)).toBe(0);
    expect(answerIndex(answers('a', 'b'), null)).toBe(1);

    const older = stepAnswer(answers('a', 'b'), null, -1);
    expect(answerIndex(answers('a', 'b'), older)).toBe(0);
    expect(answerIndex(answers('a', 'b', 'c'), older)).toBe(0);

    // Back on the newest one, the next answer is shown at once again.
    const newest = stepAnswer(answers('a', 'b'), older, 1);
    expect(answerIndex(answers('a', 'b', 'c'), newest)).toBe(2);
});

it('stays inside the list', () => {
    const list = answers('a', 'b');
    expect(answerIndex(list, stepAnswer(list, 'a', -1))).toBe(0);
    expect(answerIndex(list, stepAnswer(list, null, 1))).toBe(1);
    expect(stepAnswer([], null, -1)).toBe(null);
    expect(stepAnswer([], null, 1)).toBe(null);
    // The only answer is also the newest.
    expect(stepAnswer(answers('a'), null, -1)).toBe(null);
});

it('goes to the newest answer when a new session has other answers', () => {
    expect(answerIndex(answers('x', 'y'), 'a')).toBe(1);
});

it.each<[event: CardEvent, closed: string, onNewest: string, onOlder: string]>([
    ['arrived', 'newest', 'newest', 'b'],
    ['problem', 'newest', 'newest', 'b'],
    ['typing', 'newest', 'newest', 'b'],
    ['next', 'closed', 'closed', 'c'],
    ['previous', 'newest', 'c', 'a'],
    ['close', 'closed', 'closed', 'closed'],
])('the card after "%s": closed gives %s, open on the newest %s, open on an older one %s', (event, ...expected) => {
    const list = answers('a', 'b', 'c', 'd');
    const states = [
        { isOpen: false, viewed: null },
        { isOpen: true, viewed: null },
        { isOpen: true, viewed: 'b' },
    ];
    const shown = states
        .map(state => cardAfter(state, event, list))
        .map(({ isOpen, viewed }) => (isOpen ? (viewed ?? 'newest') : (viewed ?? 'closed')));
    expect(shown).toEqual(expected);
});

it('the card at the ends of the list', () => {
    const list = answers('a', 'b');
    const onNewest = { isOpen: true, viewed: null };
    expect(cardAfter({ isOpen: true, viewed: 'a' }, 'previous', list)).toEqual({ isOpen: true, viewed: 'a' });
    // From here on the next answer is shown at once again.
    expect(cardAfter({ isOpen: true, viewed: 'a' }, 'next', list)).toEqual(onNewest);
    // Without any answer.
    expect(cardAfter({ isOpen: false, viewed: null }, 'previous', []).isOpen).toBe(false);
    expect(cardAfter(onNewest, 'previous', [])).toEqual(onNewest);
    expect(cardAfter(onNewest, 'next', []).isOpen).toBe(false);
});

it('shows the time as minutes and seconds, with hours only when needed', () => {
    expect(elapsed(1000, 1000)).toBe('0:00');
    expect(elapsed(0, 252_900)).toBe('4:12');
    expect(elapsed(0, 3_723_000)).toBe('1:02:03');
    // The clock was set back.
    expect(elapsed(5000, 0)).toBe('0:00');
});

it('a session can start while the check still runs, but not with a provider that has a problem', () => {
    const states: ProviderInfo['state'][] = ['checking', 'ready', 'notInstalled', 'signedOut', 'noSandbox', 'failed'];
    expect(states.filter(state => canStart(state, true))).toEqual(['checking', 'ready']);
    expect(canStart(undefined, true)).toBe(false);
});

it('a session cannot start without a key', () => {
    expect(canStart('ready', false)).toBe(false);
});

it('gives a known theme id', () => {
    expect(themeOf('sepia')).toBe('sepia');
    expect(themeOf('nonsense')).toBe('dark');
    expect(themeOf('toString')).toBe('dark');
});

const at = (date: string) => new Date(date).getTime();
/** The groups as `label: ids`. */
const groups = (now: string, ...dates: string[]) =>
    groupByDay(
        dates.map((date, index) => summary(`${index}`, date)),
        at(now)
    ).map(({ label, sessions }) => `${label}: ${sessions.map(({ id }) => id).join(' ')}`);

it('groups calls by calendar days, not by 24 hours', () => {
    expect(groups('2026-12-23T00:05', '2026-12-23T00:00', '2026-12-22T23:59', '2026-12-22T00:00', '2026-12-21T23:59')).toEqual([
        'Today: 0',
        'Yesterday: 1 2',
        'Monday: 3',
    ]);
    expect(groups('2026-12-23T23:59', '2026-12-23T00:00', '2026-12-22T00:00')).toEqual(['Today: 0', 'Yesterday: 1']);
});

it('names the weekday for the five days before yesterday, then the date', () => {
    // From Wednesday back.
    const dates = [21, 20, 19, 18, 17, 16].map(day => `2026-12-${day}T12:00`);
    expect(groups('2026-12-23T12:00', ...dates)).toEqual(['Monday: 0', 'Sunday: 1', 'Saturday: 2', 'Friday: 3', 'Thursday: 4', 'Dec 16, 2026: 5']);
});

it('days of 23 and 25 hours count as one day', () => {
    // A test of the zone itself: this night has no 02:30.
    expect(at('2026-03-29T03:00') - at('2026-03-29T01:00')).toBe(3_600_000);
    expect(groups('2026-03-30T00:30', '2026-03-29T00:15', '2026-03-28T23:45')).toEqual(['Yesterday: 0', 'Saturday: 1']);
    expect(groups('2026-10-26T00:10', '2026-10-25T00:05', '2026-10-24T23:55')).toEqual(['Yesterday: 0', 'Saturday: 1']);
});

it('a call from last year has its year, one from the future its date, and an empty list no groups', () => {
    expect(groups('2026-01-01T09:00', '2026-01-02T09:00', '2025-12-31T23:00', '2025-01-01T09:00')).toEqual([
        'Jan 2, 2026: 0',
        'Yesterday: 1',
        'Jan 1, 2025: 2',
    ]);
    expect(groups('2026-01-01T09:00')).toEqual([]);
});

it('puts the newest call first, also when the list is not in order', () => {
    expect(groups('2026-12-23T12:00', '2026-12-22T09:00', '2026-12-23T09:00', '2026-12-22T10:00')).toEqual(['Today: 1', 'Yesterday: 2 0']);
});

it.each([
    [5, 1, '09:05, 5 answers, 1 screenshot'],
    [1, 2, '09:05, 1 answer, 2 screenshots'],
    [3, 0, '09:05, 3 answers'],
    [0, 1, '09:05, 1 screenshot'],
    [0, 0, '09:05, empty'],
])('describes a call with %i answers and %i screenshots', (messageCount, screenCount, line) => {
    expect(describeSession(summary('1', '2026-12-23T09:05', { messageCount, screenCount }))).toBe(line);
});

it('writes the hours after noon and midnight with two digits', () => {
    expect(describeSession(summary('1', '2026-12-23T16:05'))).toBe('16:05, empty');
    expect(describeSession(summary('1', '2026-12-23T00:05'))).toBe('00:05, empty');
});

it('a call with only its full text is not empty', () => {
    expect(describeSession(summary('1', '2026-12-23T16:05', { hasFullText: true }))).toBe('16:05, no answers');
});

it.each([
    // Versions before 0.0.1 could save a file without its last time.
    [-5000, 'under a minute'],
    [59.9, 'under a minute'],
    [60, '1 minute'],
    [89, '1 minute'],
    [24 * 60, '24 minutes'],
    [59.6 * 60, '1 hour'],
    [65 * 60, '1 hour 5 minutes'],
    [121 * 60, '2 hours 1 minute'],
])('a length of %d s is "%s"', (seconds, words) => {
    expect(formatLength(seconds * 1000)).toBe(words);
});

it.each([
    [62, '2026-12-24T16:40', '62% of usage left, renews at 16:40'],
    [45, '2026-12-28T09:00', '45% of usage left, renews Dec 28, 09:00'],
    [0, '2026-12-25T00:05', 'no usage left, renews Dec 25, 00:05'],
    [8, null, '8% of usage left'],
])('says that %d%% are left until %s', (percentLeft, end, text) => {
    const resetsAt = end && new Date(end).getTime();
    expect(describeUsage({ percentLeft, resetsAt: resetsAt || null }, new Date('2026-12-24T14:00').getTime())).toBe(text);
});
