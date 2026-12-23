import type { Answer, SessionState } from '@earshot/contracts';
import { expect, it } from 'vitest';
import { idle, settings } from '../test/state.ts';
import { expectNewest, getState, receive, reduce, setState } from './store.ts';

const answer = (id: string, text: string): Answer => ({ id, kind: 'question', question: 'Why?', text, done: false });

const state: SessionState = {
    status: 'answering',
    message: 'Answering...',
    isError: false,
    startedAt: 1700000000000,
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    asked: null,
    sound: false,
    answers: [answer('1', 'First'), answer('2', 'Sec')],
};

it('a snapshot replaces everything, an answer event updates by id or appends', () => {
    const other: SessionState = { ...state, status: 'listening', provider: 'codex', answers: [answer('9', 'Other')] };
    expect(reduce(state, { type: 'snapshot', state: other })).toEqual(other);

    const updated = reduce(state, { type: 'answer', answer: answer('1', 'First answer'), asked: null });
    expect(updated).toEqual({ ...state, answers: [answer('1', 'First answer'), answer('2', 'Sec')] });

    const appended = reduce(state, { type: 'answer', answer: answer('3', 'Third'), asked: null });
    expect(appended.answers.map(({ id }) => id)).toEqual(['1', '2', '3']);
});

it('a status event keeps the answers', () => {
    const event = { type: 'status', status: 'listening', message: 'Listening', isError: false, asked: null } as const;
    expect(reduce(state, event)).toEqual({ ...state, status: 'listening', message: 'Listening' });
});

it('what is being answered comes with a status and goes with the answer, and the sound changes nothing else', () => {
    const asked = { kind: 'question', question: 'And when?' } as const;
    const waiting = reduce(state, { type: 'status', status: 'answering', message: 'Answering...', isError: false, asked });
    expect(waiting).toEqual({ ...state, asked });
    expect(reduce(waiting, { type: 'sound', sound: true })).toEqual({ ...waiting, sound: true });
    expect(reduce(waiting, { type: 'answer', answer: answer('3', 'Today'), asked: null }).asked).toBe(null);
});

const LOST = "The app's server restarted, so the session ended. Finished answers are in your past calls.";

it.each([
    ['an open session is gone after a lost connection', state, false, idle, LOST],
    ['a session that was starting is gone too', { ...idle, status: 'starting' }, false, idle, LOST],
    ['the session is still open', state, false, state, ''],
    ['the session ended by itself in the meantime and says why', state, false, { ...idle, message: 'Codex stopped.', isError: true }, ''],
    ['the user had ended the session before the connection was lost', idle, false, idle, ''],
    ['the first connection of the page', idle, false, state, ''],
    ['the connection was never lost', state, true, idle, ''],
] as const)('says that the session was lost only when it was: %s', (_, before, isConnected, now, error) => {
    setState({ session: before, isConnected, error: '' });
    receive({ type: 'snapshot', state: now });
    expect(getState()).toMatchObject({ session: now, isConnected: true, error });
});

it('ending a session normally shows no error, also when the connection is lost later', () => {
    setState({ session: state, isConnected: true, error: '' });
    receive({ type: 'status', status: 'idle', message: '', isError: false, asked: null });
    setState({ isConnected: false });
    receive({ type: 'snapshot', state: idle });
    expect(getState().error).toBe('');
});

const OLD = 'There is no connection to the server. Try again.';
const status = { type: 'status', status: 'listening', message: 'Codex: limit reached', isError: true, asked: null } as const;

it.each([
    ['a status', status, ''],
    ['a full state', { type: 'snapshot', state }, ''],
    ['an answer, which says nothing about it', { type: 'answer', answer: answer('1', 'First'), asked: null }, OLD],
    ['the sound, which says nothing about it either', { type: 'sound', sound: true }, OLD],
] as const)('an error of the page goes with the next news of the server: %s', (_, event, error) => {
    setState({ session: state, isConnected: true, error: OLD });
    receive(event);
    expect(getState().error).toBe(error);
});

it('that the session was lost stays until the next call', () => {
    setState({ session: state, isConnected: false, error: OLD });
    receive({ type: 'snapshot', state: idle });
    receive({ type: 'status', status: 'idle', message: '', isError: false, asked: null });
    receive({ type: 'snapshot', state: idle });
    expect(getState().error).toBe(LOST);
});

it('a list of calls that could not be read does not replace a newer one', () => {
    const first = expectNewest('history');
    expectNewest('history')([]);
    first(null);
    expect(getState().history).toEqual([]);
});

it('only the answer to the newest change of the settings counts', () => {
    setState({ settings });
    const first = expectNewest('settings');
    const second = expectNewest('settings');
    first({ ...settings, fontSize: 13 });
    expect(getState().settings).toBe(settings);
    second({ ...settings, fontSize: 14 });
    expect(getState().settings?.fontSize).toBe(14);
});
