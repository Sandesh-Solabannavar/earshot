// @vitest-environment happy-dom
import { NO_NOTES } from '@earshot/contracts';
import { act, createEvent, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, choose, click, field, open, setUp, tearDown, type } from '../../../test/settings.tsx';
import { settings } from '../../../test/state.ts';
import { updateSettings } from '../../client.ts';
import { setState } from '../../store.ts';

vi.mock('../../client.ts');
beforeEach(setUp);
afterEach(tearDown);

it('shows a refused context and keeps the typed text', async () => {
    await open('Context');
    vi.mocked(updateSettings).mockImplementationOnce(async () => (setState({ error: 'The custom context is over the limit.' }), false));
    type('About you', 'Far too long');
    expect(updateSettings).not.toHaveBeenCalled();
    await click('Save');
    expect(screen.getByRole('alert').textContent).toBe('The custom context is over the limit.');
    expect(field('About you').value).toBe('Far too long');
    await click('Save');
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([{ customPrompt: 'Far too long', screenshotPrompt: '', notes: NO_NOTES }]);
    expect(button('Save').disabled).toBe(true);
});

it('keeps an unsaved context on the other pages and after closing, and says so in the list', async () => {
    await open('Context');
    type('About you', 'Not saved');
    await click('Context (not saved)');
    await click('General');
    expect(button('Context (not saved)')).toBeTruthy();
    await click('Close');
    expect(updateSettings).not.toHaveBeenCalled();
    await click('Settings');
    await click('Context (not saved)');
    expect(field('About you').value).toBe('Not saved');
    await click('Save');
    expect(button('Context')).toBeTruthy();
});

it.each([
    ['typed', 'One and two'],
    // As it was before the save.
    ['cleared', ''],
])('a late answer to a saved text leaves what was %s by then', async (_, later) => {
    const written = Promise.withResolvers<void>();
    vi.mocked(updateSettings).mockImplementationOnce(async patch => {
        await written.promise;
        setState({ settings: { ...settings, ...patch } });
        return true;
    });
    await open('Context');
    for (const name of ['About you', 'Only for a job interview']) type(name, 'One');
    await click('Save');
    for (const name of ['About you', 'Only for a job interview']) type(name, later);
    await act(async () => written.resolve());
    for (const name of ['About you', 'Only for a job interview']) expect(field(name).value).toBe(later);
    await click('Context (not saved)');
    await click('Save');
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([
        { customPrompt: later, screenshotPrompt: '', notes: { ...NO_NOTES, interview: later } },
    ]);
    expect(button('Context')).toBeTruthy();
});

it('saves one of the six kinds of call at once', async () => {
    await open('Context');
    expect(screen.getAllByRole('radio')).toHaveLength(6);
    expect(screen.getByRole('radio', { name: 'Job interview' }).getAttribute('aria-checked')).toBe('true');
    await choose('Sales call');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ profile: 'sales' }]]);
    expect(screen.getByRole('radio', { name: 'Sales call' }).getAttribute('aria-checked')).toBe('true');
});

it('each kind of call has notes of its own, and all unsaved texts are saved together', async () => {
    setState({ settings: { ...settings, notes: { ...NO_NOTES, interview: 'The job post' } } });
    await open('Context');
    expect(field('Only for a job interview').value).toBe('The job post');
    type('Only for a job interview', 'Another job');
    await choose('Sales call');
    expect(field('Only for a sales call').value).toBe('');
    type('Only for a sales call', 'Our prices');
    await choose('Exam');
    expect(field('Only for an exam').value).toBe('');
    type('About you', 'Me');
    await click('Save');
    const notes = { ...NO_NOTES, interview: 'Another job', sales: 'Our prices' };
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([{ customPrompt: 'Me', screenshotPrompt: '', notes }]);
    expect(button('Context')).toBeTruthy();
    // The dot of the kinds that have some.
    expect(screen.getAllByRole('radio', { name: /has notes/ })).toHaveLength(2);
    await choose('Job interview has notes');
    expect(field('Only for a job interview').value).toBe('Another job');
});

it('is saved again once a text is as it was before', async () => {
    await open('Context');
    type('Only for a job interview', 'The job post');
    expect(button('Context (not saved)')).toBeTruthy();
    type('Only for a job interview', '');
    expect(button('Context')).toBeTruthy();
    expect(button('Save').disabled).toBe(true);
});

it('the instruction for screenshots is one for every kind of call', async () => {
    setState({ settings: { ...settings, screenshotPrompt: 'Only the code' } });
    await open('Context');
    expect(field('For screenshots').value).toBe('Only the code');
    type('For screenshots', 'Only the code, in Python');
    await choose('Exam');
    expect(field('For screenshots').value).toBe('Only the code, in Python');
    await click('Save');
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([{ customPrompt: '', screenshotPrompt: 'Only the code, in Python', notes: NO_NOTES }]);
    expect(button('Context')).toBeTruthy();
});

/** The first file picker is that of About you. */
const picker = (index: number) => document.querySelectorAll<HTMLInputElement>('input[type=file]')[index]!;
const choosing = (index: number, ...files: File[]) => act(async () => void fireEvent.change(picker(index), { target: { files } }));
const said = async (text: string) => expect(await screen.findByText(text)).toBeTruthy();

it('adds the text of a file below what is there, and saves it only with the button', async () => {
    setState({ settings: { ...settings, customPrompt: 'I sell shoes.\n' } });
    await open('Context');
    const opened = vi.spyOn(picker(0), 'click');
    await click('Load from file: About you');
    expect(opened).toHaveBeenCalledOnce();
    await choosing(0, new File(['Alex Example'], 'cv.txt'));
    await said('Added the text of cv.txt. Check it, then save.');
    expect(field('About you').value).toBe('I sell shoes.\n\nAlex Example');
    expect(updateSettings).not.toHaveBeenCalled();
    await click('Save');
    expect(vi.mocked(updateSettings).mock.lastCall![0].customPrompt).toBe('I sell shoes.\n\nAlex Example');
    expect(screen.queryByText(/^Added the text/)).toBe(null);
});

it('a file goes to the kind of call it was chosen for, also when another one is shown by then', async () => {
    await open('Context');
    const read = Promise.withResolvers<ArrayBuffer>();
    const file = new File([], 'job.md');
    file.arrayBuffer = () => read.promise;
    await choosing(1, file);
    await said('Reading job.md...');
    type('Only for a job interview', 'Mine');
    await choose('Exam');
    await act(async () => read.resolve(new TextEncoder().encode('The job post').buffer));
    expect(field('Only for an exam').value).toBe('');
    expect(screen.queryByText(/job\.md/)).toBe(null);
    await choose('Job interview');
    expect(field('Only for a job interview').value).toBe('Mine\n\nThe job post');
    await said('Added the text of job.md. Check it, then save.');
});

it('a save while the file is read is not undone by it', async () => {
    await open('Context');
    const read = Promise.withResolvers<ArrayBuffer>();
    const file = new File([], 'cv.txt');
    file.arrayBuffer = () => read.promise;
    type('About you', 'Mine');
    await choosing(0, file);
    await click('Save');
    await act(async () => read.resolve(new TextEncoder().encode('Alex').buffer));
    expect(field('About you').value).toBe('Mine\n\nAlex');
});

it('says why a file cannot be used, and leaves the text alone', async () => {
    await open('Context');
    type('About you', 'Mine');
    await choosing(0, new File(['x'], 'prices.xlsx'));
    await said('prices.xlsx cannot be read. Choose a PDF, text or Markdown file.');
    expect(field('About you').value).toBe('Mine');
});

it('takes a file that is dropped on the box, but not a text, which the box takes itself', async () => {
    await open('Context');
    const drag = (name: 'dragOver' | 'drop', files: File[], types = ['Files']) => {
        const event = createEvent[name](field('About you'), { dataTransfer: { types, files } });
        fireEvent(field('About you'), event);
        return event.defaultPrevented;
    };
    expect(drag('dragOver', [], ['text/plain'])).toBe(false);
    expect(drag('drop', [], ['text/plain'])).toBe(false);
    expect(screen.queryByText('Drop the file to add its text')).toBe(null);
    expect(drag('dragOver', [])).toBe(true);
    await said('Drop the file to add its text');
    fireEvent.dragLeave(field('About you'));
    expect(screen.queryByText('Drop the file to add its text')).toBe(null);

    drag('dragOver', []);
    expect(drag('drop', [new File(['Alex'], 'cv.txt')])).toBe(true);
    await said('Added the text of cv.txt. Check it, then save.');
    expect(screen.queryByText('Drop the file to add its text')).toBe(null);
    expect(field('About you').value).toBe('Alex');

    drag('drop', [new File(['1'], '1.txt'), new File(['2'], '2.txt')]);
    await said('Drop one file at a time.');
    expect(field('About you').value).toBe('Alex');
});
