// @vitest-environment happy-dom
import { DEFAULT_MODELS, type SessionRecord } from '@earshot/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, setUp, tearDown } from '../../../test/settings.tsx';
import { idle, settings, summary } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { deleteSession, getSession, writeSummary } from '../../client.ts';
import { getState, setState } from '../../store.ts';
import { splitSummary } from './Summary.tsx';

vi.mock('../../client.ts');

const TEXT = `## Summary
- They want **desks**.

## Next steps
- **You:** send a price

## Follow-up email
Subject: The price for [company]

Hi [name],

see you by [date].`;
const record = (id: string): SessionRecord => ({
    ...{ sessionId: id, createdAt: 0, lastUpdated: 60_000, profile: 'sales', customPrompt: null, screenAnalysisHistory: [] },
    conversationHistory: [{ timestamp: 1, transcription: 'How much?', ai_response: 'It depends.' }],
});
/** The texts that are being written, in the order they were asked for. */
let asked: { readonly id: string; readonly end: (result: { summary?: string; error?: string }) => Promise<void> }[] = [];
const copied = vi.fn(async (_text: string) => {});

const panel = () => screen.getByRole('tabpanel');
const parts = () => screen.queryAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent);
const showCall = (name: RegExp) => click(name);
const showTab = () => act(async () => void fireEvent.mouseDown(screen.getByRole('tab', { name: 'Summary' })));
const open = async (change: Partial<SessionRecord> = {}) => {
    vi.mocked(getSession).mockImplementation(async id => ({ ...record(id), ...change }));
    render(<App />);
    await showCall(/^Sales call/);
    await showTab();
};

beforeEach(() => {
    setUp();
    asked = [];
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(copied);
    vi.mocked(deleteSession).mockImplementation(async id => {
        setState({ history: getState().history?.filter(session => session.id !== id) });
        return true;
    });
    vi.mocked(writeSummary).mockImplementation(id => {
        const ended = Promise.withResolvers<{ summary: string; error: string }>();
        asked.push({ id, end: result => act(async () => ended.resolve({ summary: '', error: '', ...result })) });
        return { ended: ended.promise, stop: () => void ended.resolve({ summary: '', error: '' }) };
    });
    setState({ history: [summary('1', '2026-01-05T09:00', { profile: 'sales' }), summary('2', '2026-01-04T09:00', { profile: 'meeting' })] });
});
afterEach(() => {
    tearDown();
    copied.mockReset();
});

it('writes nothing until the user asks, says where the call goes, and shows the parts with what is left to fill in', async () => {
    setState({ settings: { ...settings, fallbackModel: DEFAULT_MODELS.codex } });
    await open();
    expect(writeSummary).not.toHaveBeenCalled();
    expect(panel().textContent).toContain('Sends this call to Claude m, or to codex gpt-6-luna when the usage has run out');
    await click('Write summary and follow-up');
    expect(asked.map(({ id }) => id)).toEqual(['1']);
    expect(screen.getByRole('status').textContent).toContain('Writing');
    // The same button, so that it still has the focus.
    expect(document.activeElement).toBe(button('Stop'));

    await asked[0]!.end({ summary: TEXT });
    expect(parts()).toEqual(['Summary', 'Next steps', 'Follow-up email']);
    expect(document.activeElement).toBe(button('Write again'));
    expect([...panel().querySelectorAll('mark')].map(({ textContent }) => textContent)).toEqual(['[company]', '[name]', '[date]']);
    for (const name of ['Copy the summary', 'Copy the subject', 'Copy the email']) await click(name);
    expect(copied.mock.calls).toEqual([['- They want desks.'], ['The price for [company]'], ['Hi [name],\n\nsee you by [date].']]);
});

it('shows a saved one at once, and keeps it when writing again fails or is stopped', async () => {
    await open({ summary: TEXT });
    expect(parts()).toHaveLength(3);
    await click('Write again');
    expect(parts()).toHaveLength(3);
    await asked[0]!.end({ error: 'Claude has no usage left.' });
    expect(screen.getByRole('alert').textContent).toBe('Claude has no usage left.');
    expect(parts()).toHaveLength(3);
    await click('Try again');
    expect(screen.queryByRole('alert')).toBe(null);
    await click('Stop');
    expect(button('Write again')).toBeTruthy();
    expect(parts()).toHaveLength(3);
});

it('offers to write again also when the text has no summary in it', async () => {
    await open({ summary: '## Next steps\n- A' });
    expect(parts()).toEqual(['Next steps']);
    expect(button('Write again')).toBeTruthy();
});

it('goes on while another call is shown, and never appears in that one', async () => {
    await open();
    await click('Write summary and follow-up');
    await showCall(/^Business meeting/);
    await showTab();
    expect(button('Write summary and follow-up')).toBeTruthy();
    await showCall(/^Sales call/);
    await showTab();
    expect(button('Stop')).toBeTruthy();
    await showCall(/^Business meeting/);
    await showTab();
    await asked[0]!.end({ summary: TEXT });
    expect(parts()).toEqual([]);
});

it.each([
    [
        'the call is deleted',
        async () => {
            await click('Delete');
            await click('Yes, delete');
        },
    ],
    ['a session starts', () => act(async () => setState({ session: { ...idle, status: 'starting' } }))],
])('stops when %s', async (_, end) => {
    const stop = vi.fn();
    vi.mocked(writeSummary).mockReturnValue({ ended: new Promise(() => {}), stop });
    await open();
    await click('Write summary and follow-up');
    expect(stop).not.toHaveBeenCalled();
    await end();
    expect(stop).toHaveBeenCalled();
});

it('the second click of a double-click does not stop it', async () => {
    await open();
    const target = button('Write summary and follow-up');
    await act(async () => void fireEvent.click(target, { detail: 1 }));
    await act(async () => void fireEvent.click(target, { detail: 2 }));
    expect(button('Stop')).toBeTruthy();
});

it('an exam has no email, and a call without anything has no button', async () => {
    await open({ profile: 'exam' });
    expect(button('Write summary')).toBeTruthy();
    expect(panel().textContent).not.toContain('email');
    vi.mocked(getSession).mockResolvedValue({ ...record('2'), conversationHistory: [] });
    await showCall(/^Business meeting/);
    await showTab();
    expect(panel().textContent).toBe('Nothing was saved here.');
});

it.each([
    ['without headings', 'Just a text.', { summary: 'Just a text.', nextSteps: '', subject: '', email: '' }],
    [
        'with other signs around the headings, words before them and no subject',
        'Here it is:\n\n### **Summary**\n- A\r\n\n# Next steps:\n- B\n## Follow-up email\nHi',
        { summary: 'Here it is:\n\n- A', nextSteps: '- B', subject: '', email: 'Hi' },
    ],
    [
        'with a part that comes twice',
        '## Summary\n- A\n## Next steps\n- B\n## Summary\n- C',
        { summary: '- A\n\n- C', nextSteps: '- B', subject: '', email: '' },
    ],
    ['with only the first part', '## Summary\n- Summary of a talk', { summary: '- Summary of a talk', nextSteps: '', subject: '', email: '' }],
])('splits a text %s', (_, text, result) => expect(splitSummary(text)).toEqual(result));
