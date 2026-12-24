// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CopyAnswer } from './Copy.tsx';
import { Markdown } from './Markdown.tsx';

const writeText = vi.fn<(text: string) => Promise<void>>();
const copy = (name = 'Copy the answer') => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

beforeEach(() => {
    writeText.mockResolvedValue();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
});

it.each([
    ['takes the stars of the marker away', '**Say this.** Then **that**, *slowly*.', 'Say this. Then that, *slowly*.'],
    ['keeps lists', '1. **One**\n2. Two\n\n- three', '1. One\n2. Two\n\n- three'],
    ['keeps code', '**Yes:**\n\n```py\nf(**a, **b)\n```\n\nUse `**a` or ``**`**``.', 'Yes:\n\n```py\nf(**a, **b)\n```\n\nUse `**a` or ``**`**``.'],
    ['keeps code that is still being written', '**Yes:**\n~~~py\nf(**a, **b)', 'Yes:\n~~~py\nf(**a, **b)'],
    ['keeps stars that mark nothing', '2 ** 3 ** 4 and **open', '2 ** 3 ** 4 and **open'],
])('copying an answer %s', async (_, answer, copied) => {
    render(<CopyAnswer text={answer} />);
    await copy();
    expect(writeText.mock.calls).toEqual([[copied]]);
});

it('says for 2 s that it was copied', async () => {
    vi.useFakeTimers();
    render(<CopyAnswer text="A" />);
    await copy();
    const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
    await pass(1900);
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    await pass(100);
    expect(screen.getByRole('button', { name: 'Copy the answer' })).toBeTruthy();
});

it('says when it was not copied, and can be tried again', async () => {
    render(<CopyAnswer text="A" />);
    writeText.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));
    await copy();
    await copy('Not copied');
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(2);
});

it('each piece of code has a button that copies only that code, as far as it is written', async () => {
    const { rerender } = render(
        <Markdown text={'Use `x`.\n\n```js\nconst a = "**1**";\n  a;\n```\n\n- in a list\n\n  ```\n  b < c\n  ```'} hasMarker />
    );
    const buttons = screen.getAllByRole('button', { name: 'Copy the code' });
    for (const button of buttons) await act(async () => void fireEvent.click(button));
    expect(writeText.mock.calls).toEqual([['const a = "**1**";\n  a;'], ['b < c']]);

    rerender(<Markdown text={'```js\none\ntw'} hasMarker />);
    await act(async () => void fireEvent.click(screen.getByRole('button')));
    expect(writeText).toHaveBeenLastCalledWith('one\ntw');
});

it('keeps its hidden label inside, which would make the page higher than the window', () => {
    render(<Markdown text={'```\nb\n```'} hasMarker />);
    render(<CopyAnswer text="A" />);
    expect(screen.getByRole('button', { name: 'Copy the answer' }).classList).toContain('relative');
    // This one has a place of its own.
    const { classList } = screen.getByRole('button', { name: 'Copy the code' });
    expect([classList.contains('absolute'), classList.contains('relative')]).toEqual([true, false]);
});
