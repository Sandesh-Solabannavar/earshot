// @vitest-environment happy-dom
import type { SessionState } from '@earshot/contracts';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aMoment, button, click, open, setUp, tearDown } from '../../../test/settings.tsx';
import { idle, provider, settings } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

const page = () => screen.getByRole('heading', { level: 3 }).textContent;

it.each([
    ['its button', () => click('Close')],
    ['Escape', () => act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }))],
    [
        'a click beside it',
        () =>
            act(async () => {
                const veil = document.querySelector('[data-slot=dialog-overlay]')!;
                fireEvent.pointerDown(veil);
                fireEvent.click(veil);
            }),
    ],
])('closes with %s, and the focus goes back to what opened it', async (_, close) => {
    setState({ settings: { ...settings, hasKey: { openai: false, groq: false } } });
    render(<App />);
    const opener = button('Add an OpenAI key');
    await click('Add an OpenAI key');
    expect(page()).toBe('Listening');
    await aMoment();
    // Not on Close: Enter still held would close it again.
    expect(document.activeElement).toBe(button('Listening'));
    await close();
    expect(screen.queryByRole('dialog')).toBe(null);
    await aMoment();
    expect(document.activeElement).toBe(opener);
});

it('opened from the list of models, the focus goes back to the button of that list', async () => {
    setState({ providers: [provider, { ...provider, id: 'codex', name: 'Codex', state: 'signedOut' }] });
    render(<App />);
    const opener = button('Claude m');
    await click('Claude m');
    await click('Codex Not signed in');
    await click('Set up Codex');
    await aMoment();
    expect(page()).toBe('Providers');
    expect(document.activeElement).toBe(button('Providers'));
    await click('Close');
    await aMoment();
    expect(document.activeElement).toBe(opener);
});

it.each(['starting', 'listening'] satisfies SessionState['status'][])('the dialog closes when a session starts: %s', async status => {
    await open('General');
    await act(async () => setState({ session: { ...idle, status } }));
    expect(screen.queryByRole('dialog')).toBe(null);
    await aMoment();
    expect(document.activeElement).toBe(screen.getByRole('main'));
    // And it does not come back by itself.
    await act(async () => setState({ session: idle }));
    expect(screen.queryByRole('dialog')).toBe(null);
    expect(button('Start session')).toBeTruthy();
});

it('lists the seven pages and marks the one that is shown', async () => {
    render(<App />);
    await click('Settings');
    expect(page()).toBe('General');
    for (const name of ['Providers', 'Listening', 'Context', 'Shortcuts', 'VS Code', 'Your data', 'General']) {
        await click(name);
        expect(page()).toBe(name);
        expect(document.querySelectorAll('[role=dialog] [aria-current=page]')).toHaveLength(1);
        expect(button(name).getAttribute('aria-current')).toBe('page');
    }
});

it('the error of a save is gone after a look at another page and after closing', async () => {
    await open('General');
    const fail = () => act(async () => setState({ error: 'Could not write.' }));
    await fail();
    expect(screen.getByRole('alert').textContent).toBe('Could not write.');
    await click('Providers');
    expect(screen.queryByRole('alert')).toBe(null);
    await fail();
    await click('Close');
    expect(screen.queryByRole('alert')).toBe(null);
});

it('says so while the server is gone', async () => {
    await open('General');
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByText('Connecting...')).toBe(null);
    await act(async () => setState({ isConnected: false }));
    expect(dialog.getByText('Connecting...')).toBeTruthy();
});
