// @vitest-environment happy-dom
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, choose, click, field, open, setUp, tearDown, type } from '../../../test/settings.tsx';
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
    expect(vi.mocked(updateSettings).mock.lastCall).toEqual([{ customPrompt: 'Far too long' }]);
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

it('a late answer to a saved text leaves what is typed by then', async () => {
    const saved = Promise.withResolvers<boolean>();
    vi.mocked(updateSettings).mockReturnValueOnce(saved.promise);
    await open('Context');
    type('About you', 'One');
    await click('Save');
    type('About you', 'One and two');
    await act(async () => saved.resolve(true));
    expect(field('About you').value).toBe('One and two');
});

it('saves one of the six kinds of call at once', async () => {
    await open('Context');
    expect(screen.getAllByRole('radio')).toHaveLength(6);
    expect(screen.getByRole('radio', { name: 'Job interview' }).getAttribute('aria-checked')).toBe('true');
    await choose('Sales call');
    expect(vi.mocked(updateSettings).mock.calls).toEqual([[{ profile: 'sales' }]]);
    expect(screen.getByRole('radio', { name: 'Sales call' }).getAttribute('aria-checked')).toBe('true');
});
