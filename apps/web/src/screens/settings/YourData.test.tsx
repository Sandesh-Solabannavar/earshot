// @vitest-environment happy-dom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, field, open, quit, setUp, tearDown, type } from '../../../test/settings.tsx';
import { summary } from '../../../test/state.ts';
import { deleteHistory, eraseAll, getReport, restoreDefaults, updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');

const sessions = [summary('2', '2026-01-02T10:00', { messageCount: 12 }), summary('1', '2026-01-01T09:00', { messageCount: 3 })];
const rows = () => screen.queryAllByRole('listitem').map(({ textContent }) => textContent);

beforeEach(() => {
    setUp();
    setState({ history: sessions });
});
afterEach(tearDown);

it('restores the defaults only after confirming, and Restore says that About you and the notes are emptied', async () => {
    await open('Your data');
    await click('Restore default settings');
    expect(
        screen.getByText(/General.*Shortcuts.*listened to.*speech language.*kind of call.*empties About you, the notes.*for screenshots.*keys.*stay/)
    ).toBeTruthy();
    expect(restoreDefaults).not.toHaveBeenCalled();
    // The safe choice has the focus.
    expect(document.activeElement).toBe(button('Keep'));
    await click('Keep');
    expect(document.activeElement).toBe(button('Restore default settings'));
    expect(restoreDefaults).not.toHaveBeenCalled();
    await click('Restore default settings');
    await click('Yes, restore');
    expect(restoreDefaults).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toBe('The default settings are back.');
});

it.each([
    ['Restore default settings', 'Yes, restore'],
    ['Delete everything', 'Yes, delete'],
])('"%s" also drops an unsaved context, but only when it worked', async (name, yes) => {
    vi.stubGlobal('desktop', undefined);
    vi.mocked(restoreDefaults).mockResolvedValueOnce(false);
    vi.mocked(eraseAll).mockResolvedValueOnce(false);
    await open('Context');
    type('About you', 'Not saved');
    type('Only for a job interview', 'Not saved');
    await click('Your data');
    await click(name);
    await click(yes);
    expect(button('Context (not saved)')).toBeTruthy();
    await click(name);
    await click(yes);
    await click('Context');
    expect(field('About you').value).toBe('');
    expect(field('Only for a job interview').value).toBe('');
});

it('on Windows names both sign-ins that go with the rest', async () => {
    Object.assign(window.desktop!, { isWindows: true });
    await open('Your data');
    await click('Delete everything');
    expect(
        screen.getByText(/About you, your notes, the speech model and this app's Codex and Antigravity sign-ins\. Then the app closes/)
    ).toBeTruthy();
});

it('saves the full text of calls only after a yes, says what that means, and stops at one click', async () => {
    const name = 'Save the full text of calls';
    const toggle = () => screen.queryByRole('switch', { name });
    const flip = () =>
        act(async () => {
            toggle()!.focus();
            fireEvent.click(toggle()!);
        });
    await open('Your data');
    expect(toggle()!.getAttribute('aria-checked')).toBe('false');
    await flip();
    expect(screen.getByRole('alertdialog', { name }).textContent).toMatch(/what other people say.*not encrypted.*permission/);
    // The safe choice has the focus.
    expect(document.activeElement).toBe(button('Keep off'));
    await click('Keep off');
    expect(document.activeElement).toBe(toggle());
    await flip();
    expect(updateSettings).not.toHaveBeenCalled();
    await click('Yes, save it');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ fullText: true }]]);
    expect(toggle()!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(toggle());
    await flip();
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ fullText: true }], [{ fullText: false }]]);
    expect(screen.getByText(/already saved stay/)).toBeTruthy();
});

it.each([
    ['Delete past calls', 'Yes, delete', deleteHistory],
    ['Save the full text of calls', 'Yes, save it', updateSettings],
])('the second click of a double-click on "%s" does not confirm it', async (name, yes, action) => {
    await open('Your data');
    const clickYes = (detail: number) => act(async () => void fireEvent.click(button(yes), { detail }));
    await act(async () => void fireEvent.click(field(name), { detail: 1 }));
    await clickYes(2);
    expect(action).not.toHaveBeenCalled();
    await clickYes(1);
    expect(action).toHaveBeenCalledOnce();
});

it('deletes all data only after confirming, and then quits', async () => {
    await open('Your data');
    await click('Delete everything');
    expect(screen.getByText(/past calls.*Codex sign-in.*Then the app closes/)).toBeTruthy();
    const erased = Promise.withResolvers<boolean>();
    vi.mocked(eraseAll).mockReturnValueOnce(erased.promise);
    expect(eraseAll).not.toHaveBeenCalled();
    await click('Yes, delete');
    expect(eraseAll).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    await act(async () => erased.resolve(true));
    expect(quit).toHaveBeenCalledOnce();
});

it('shows the problem report before it can be copied, and copies exactly that', async () => {
    const text = 'Earshot 1.0.0 on Windows (x64)\n    first words of answer 0.8 s typical';
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const loaded = Promise.withResolvers<string>();
    vi.mocked(getReport).mockReturnValueOnce(loaded.promise);
    await open('Your data');
    expect(getReport).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBe(null);
    await click('Show the problem report');
    // It is on its way.
    await click('Show the problem report');
    await act(async () => loaded.resolve(text));
    expect(getReport).toHaveBeenCalledOnce();
    const shown = screen.getByRole('region', { name: 'Problem report' });
    expect(shown.textContent).toBe(text);
    expect(document.activeElement).toBe(shown);
    expect(writeText).not.toHaveBeenCalled();
    await click('Copy');
    expect(writeText.mock.calls).toEqual([[text]]);
    // The focus stays on the button.
    expect(document.activeElement).toBe(button('Copied'));
    await click('Close the problem report');
    expect(screen.queryByRole('region')).toBe(null);
    expect(document.activeElement).toBe(button('Show the problem report'));
});

it('says when the report could not be copied', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('Refused.')) } });
    vi.mocked(getReport).mockResolvedValueOnce('A report.');
    await open('Your data');
    await click('Show the problem report');
    await click('Copy');
    expect(button('Not copied')).toBeTruthy();
});

it('can be asked for the report again after it failed, and shows why it did', async () => {
    vi.mocked(getReport).mockImplementationOnce(async () => void setState({ error: 'There is no connection to the server. Try again.' }));
    vi.mocked(getReport).mockResolvedValueOnce('A report.');
    await open('Your data');
    await click('Show the problem report');
    expect(screen.getByRole('alert').textContent).toMatch(/no connection/);
    await click('Show the problem report');
    expect(screen.getByText('A report.')).toBeTruthy();
});

it.each(['while everything is deleted', 'afterwards'])('%s nothing can be changed on any page, and the dialog stays', async when => {
    const erased = Promise.withResolvers<boolean>();
    vi.mocked(eraseAll).mockReturnValueOnce(erased.promise);
    await open('Your data');
    await click('Delete everything');
    await click('Yes, delete');
    if (when === 'afterwards') await act(async () => erased.resolve(true));
    // A change now would write files again.
    for (const page of ['General', 'Providers', 'Listening', 'Context', 'Shortcuts', 'Your data']) {
        await click(page);
        expect(screen.getByRole('heading', { level: 3, name: page }).closest('fieldset')!.disabled).toBe(true);
    }
    await click('Close');
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
});

it('does not quit when the data could not be deleted, and shows why', async () => {
    vi.mocked(eraseAll).mockImplementationOnce(async () => (setState({ error: 'Could not delete the folder.' }), false));
    await open('Your data');
    await click('Delete everything');
    await click('Yes, delete');
    expect(quit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Could not delete the folder.');
    expect(screen.queryByText('All data is deleted.')).toBe(null);
    expect(button('Restore default settings').closest('fieldset')!.disabled).toBe(false);
});

it('in a browser it says that the data is deleted', async () => {
    vi.stubGlobal('desktop', undefined);
    await open('Your data');
    await click('Delete everything');
    expect(screen.queryByText(/the app closes/)).toBe(null);
    await click('Yes, delete');
    expect(screen.getByText('All data is deleted.')).toBeTruthy();
});

it('deletes all past calls only after confirming, one time at a time', async () => {
    const deleted = Promise.withResolvers<boolean>();
    vi.mocked(deleteHistory).mockReturnValueOnce(deleted.promise);
    await open('Your data');
    await click('Delete past calls');
    expect(screen.getByText(/deletes all past calls.*cannot be undone/)).toBeTruthy();
    expect(deleteHistory).not.toHaveBeenCalled();
    await click('Yes, delete');
    await click('Delete past calls');
    expect(screen.queryByRole('button', { name: 'Yes, delete' })).toBe(null);
    await act(async () => {
        setState({ history: [] });
        deleted.resolve(true);
    });
    expect(deleteHistory).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toBe('All past calls are deleted.');
    await click('Close');
    expect(rows()).toEqual([]);
    expect(screen.getByText('Your calls will be listed here.')).toBeTruthy();
});

it('after a "delete all" that failed halfway only the sessions that are left are shown, with the reason', async () => {
    const message = 'Could not delete history.';
    vi.mocked(deleteHistory).mockImplementationOnce(async () => (setState({ error: message, history: [sessions[1]!] }), false));
    await open('Your data');
    await click('Delete past calls');
    await click('Yes, delete');
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.queryByText('All past calls are deleted.')).toBe(null);
    await click('Close');
    expect(rows()).toEqual(['Call09:00, 3 answers']);
});

it('keeps the list when nobody knows what is left', async () => {
    vi.mocked(deleteHistory).mockResolvedValueOnce(false);
    await open('Your data');
    await click('Delete past calls');
    await click('Yes, delete');
    expect(screen.queryByText('All past calls are deleted.')).toBe(null);
    await click('Close');
    expect(rows()).toHaveLength(2);
});
