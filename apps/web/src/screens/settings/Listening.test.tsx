// @vitest-environment happy-dom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, click, field, open, select, setUp, tearDown, type } from '../../../test/settings.tsx';
import { settings } from '../../../test/state.ts';
import { App } from '../../App.tsx';
import { downloadSpeechModel, removeSpeechModel, setKey, updateSettings } from '../../client.ts';
import { getState, setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

const KEY = 'sk-made-up';
const noKeys = { ...settings, hasKey: { openai: false, groq: false } };

it('a saved key is never shown: it says "Saved", and the field for a new one is empty', async () => {
    await open('Listening');
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByLabelText('OpenAI key')).toBe(null);
    await click('Replace');
    expect(field('OpenAI key').value).toBe('');
    expect(field('OpenAI key').type).toBe('password');
    expect(document.activeElement).toBe(field('OpenAI key'));

    await select('Service', 'groq');
    expect(field('Groq key').value).toBe('');
    expect(screen.queryByText('Saved')).toBe(null);
    expect(screen.queryByRole('button', { name: 'Remove' })).toBe(null);
});

it('without a key Start is off and Home says what to do', async () => {
    setState({ settings: { ...settings, hasKey: { openai: false, groq: true } } });
    render(<App />);
    expect(button('Start session').disabled).toBe(true);
    expect(screen.queryByText(/saved for listening/)).toBe(null);
    await click('Add an OpenAI key');
    await select('Service', 'groq');
    await click('Close');
    expect(button('Start session').disabled).toBe(false);
    expect(screen.getByText('Groq key saved for listening')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Add .* key/ })).toBe(null);
});

it('empties the key field only when the key was saved, and never keeps the key in the store', async () => {
    setState({ settings: noKeys });
    await open('Listening');
    expect(button('Save key').disabled).toBe(true);
    type('OpenAI key', KEY);
    vi.mocked(setKey).mockImplementationOnce(async () => (setState({ error: 'Could not write.' }), false));
    field('OpenAI key').focus();
    await click('Save key');
    expect(field('OpenAI key').value).toBe(KEY);
    expect(screen.getByRole('alert').textContent).toBe('Could not write.');

    // Enter submits the form.
    await act(async () => void fireEvent.submit(field('OpenAI key').form!));
    expect(vi.mocked(setKey).mock.calls).toEqual([
        ['openai', KEY],
        ['openai', KEY],
    ]);
    expect(screen.queryByLabelText('OpenAI key')).toBe(null);
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(JSON.stringify(getState())).not.toContain(KEY);
    // The field is gone, and with it the focus would be.
    expect(document.activeElement).toBe(button('Replace'));

    await click('Remove');
    expect(vi.mocked(setKey).mock.lastCall).toEqual(['openai', '']);
    expect(field('OpenAI key').value).toBe('');
});

it('a key counts as saved until its removal is done, and nothing else can be done with it meanwhile', async () => {
    const removed = Promise.withResolvers<boolean>();
    vi.mocked(setKey).mockReturnValueOnce(removed.promise);
    await open('Listening');
    await click('Remove');
    for (const name of ['Replace', 'Remove']) {
        expect(button(name).getAttribute('aria-disabled')).toBe('true');
        await click(name);
    }
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByLabelText('OpenAI key')).toBe(null);
    expect(setKey).toHaveBeenCalledOnce();

    // The page hears of it a moment before the call is over.
    await act(async () => setState({ settings: noKeys }));
    await act(async () => removed.resolve(true));
    expect(screen.queryByText('Saved')).toBe(null);
    expect(document.activeElement).toBe(field('OpenAI key'));
});

it('the end of a removal does not take the focus from somewhere else', async () => {
    const removed = Promise.withResolvers<boolean>();
    vi.mocked(setKey).mockReturnValueOnce(removed.promise);
    await open('Listening');
    await click('Remove');
    field('Service').focus();
    await act(async () => {
        setState({ settings: noKeys });
        removed.resolve(true);
    });
    expect(field('OpenAI key')).toBeTruthy();
    expect(document.activeElement).toBe(field('Service'));
});

it('a removal that failed says why and changes nothing', async () => {
    vi.mocked(setKey).mockImplementationOnce(async () => (setState({ error: 'Could not write.' }), false));
    await open('Listening');
    await click('Remove');
    expect(screen.getByRole('alert').textContent).toBe('Could not write.');
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(document.activeElement).toBe(button('Remove'));
    await click('Replace');
    expect(field('OpenAI key')).toBeTruthy();
});

it('a late answer to a saved key leaves what is typed by then', async () => {
    const saved = Promise.withResolvers<boolean>();
    vi.mocked(setKey).mockReturnValueOnce(saved.promise);
    setState({ settings: noKeys });
    await open('Listening');
    type('OpenAI key', KEY);
    await click('Save key');
    type('OpenAI key', 'another');
    await act(async () => {
        setState({ settings });
        saved.resolve(true);
    });
    expect(field('OpenAI key').value).toBe('another');
});

it('offers the 30 languages, and keeps one that is not in the list', async () => {
    await open('Listening');
    const names = () => within(field('Speech language')).getAllByRole('option').length;
    expect(field('Speech language').value).toBe('en');
    expect(names()).toBe(31);
    await select('Speech language', 'cmn-CN');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ language: 'cmn-CN' }]]);
    expect(names()).toBe(30);
});

it('with the speech model on this computer it needs no key: downloads, cancels, tries again and removes it', async () => {
    setState({ settings: { ...settings, transcriptionProvider: 'local', hasKey: { openai: false, groq: false } } });
    const model = (change: object) => act(async () => setState({ speechModel: { status: 'missing', megabytes: 0, error: '', ...change } }));
    await open('Listening');
    expect(screen.queryByLabelText('OpenAI key')).toBeNull();
    expect(screen.getByText('Downloaded once, 335 MB. Uses about 800 MB of memory during a call.')).toBeTruthy();
    await click('Download');
    expect(downloadSpeechModel).toHaveBeenCalledTimes(1);

    await model({ status: 'loading', megabytes: 67 });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('67');
    expect(document.activeElement).toBe(button('Cancel'));
    // The second click of a double click on Download.
    await act(async () => void fireEvent.click(button('Cancel'), { detail: 2 }));
    expect(removeSpeechModel).not.toHaveBeenCalled();
    await click('Cancel');
    expect(removeSpeechModel).toHaveBeenCalledTimes(1);

    await model({ error: 'The download stopped.' });
    expect(screen.getByRole('alert').textContent).toBe('The download stopped.');
    await click('Try again');
    expect(downloadSpeechModel).toHaveBeenCalledTimes(2);

    await model({ status: 'ready', megabytes: 335 });
    await click('Remove');
    expect(removeSpeechModel).toHaveBeenCalledTimes(2);
});

it('says which languages work on this computer, and that names from the notes do not', async () => {
    setState({ settings: { ...settings, transcriptionProvider: 'local', language: 'de-DE', hearNames: true } });
    await open('Listening');
    const groups = () => [...field('Speech language').querySelectorAll('optgroup')].map(group => [group.label, group.children.length]);
    expect(groups()).toEqual([
        ['Works on this computer', 18],
        ['Needs OpenAI or Groq', 12],
    ]);
    const warning = 'Does not work on this computer. Choose OpenAI or Groq for it.';
    expect(screen.queryByText(warning)).toBeNull();
    await select('Speech language', 'hi-IN');
    expect(screen.getByText(warning)).toBeTruthy();
    const names = screen.getByRole<HTMLButtonElement>('switch', { name: 'Listen for names from your notes' });
    expect([names.disabled, names.getAttribute('aria-checked')]).toEqual([true, 'false']);

    await select('Service', 'openai');
    expect(screen.queryByText(warning)).toBeNull();
    expect(groups()).toEqual([]);
    expect([names.disabled, names.getAttribute('aria-checked')]).toEqual([false, 'true']);
});

it('saves what to listen to', async () => {
    await open('Listening');
    expect([...field('Listen to').querySelectorAll('option')].map(({ textContent }) => textContent)).toEqual([
        'The call',
        'Only me',
        'The call and me',
    ]);
    await select('Listen to', 'both');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ audioMode: 'both' }]]);
});

it('the switch for names from the notes is off at first, and saves', async () => {
    await open('Listening');
    const names = () => screen.getByRole('switch', { name: 'Listen for names from your notes' });
    expect(names().getAttribute('aria-checked')).toBe('false');
    await act(async () => void fireEvent.click(names()));
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ hearNames: true }]]);
    expect(names().getAttribute('aria-checked')).toBe('true');
});

it('uses the graphics card until the user switches it off, only for speech to text on this computer', async () => {
    await open('Listening');
    const graphics = () => screen.queryByRole('switch', { name: 'Use the graphics card' });
    expect(graphics()).toBeNull();
    await select('Service', 'local');
    expect(graphics()!.getAttribute('aria-checked')).toBe('true');
    screen.getByText(/^It takes over when it is faster/);
    await act(async () => void fireEvent.click(graphics()!));
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([{ useGraphicsCard: false }]);
    expect(graphics()!.getAttribute('aria-checked')).toBe('false');
    screen.getByText(/the graphics card stays free$/);
});

it('answers every sentence at first, says what waits otherwise, and saves', async () => {
    await open('Listening');
    expect([...field('What to answer').querySelectorAll('option')].map(({ textContent }) => textContent)).toEqual([
        'Every sentence',
        'Only questions',
        'Only when I ask',
    ]);
    screen.getByText(/^Every sentence is answered/);
    await select('What to answer', 'questions');
    expect(screen.getByText(/^Questions are answered at once, in English also requests/).textContent).toContain(
        'or until you press Ctrl + Shift + ↵'
    );
    await select('What to answer', 'asked');
    expect(screen.getByText(/^What is heard waits until you press/).textContent).toContain('Ctrl + Shift + ↵');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ answerTo: 'questions' }], [{ answerTo: 'asked' }]]);
});
