// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { afterEach, expect, it, vi } from 'vitest';
import { Markdown } from './Markdown.tsx';

vi.mock('react-markdown', async original => ({ default: vi.fn((await original<{ default: typeof ReactMarkdown }>()).default) }));
vi.mock('rehype-highlight', async original => ({ default: vi.fn((await original<{ default: typeof rehypeHighlight }>()).default) }));

const openExternal = vi.fn();
vi.stubGlobal('desktop', { openExternal });

afterEach(() => {
    cleanup();
    openExternal.mockClear();
    // Back to the real one.
    vi.mocked(ReactMarkdown).mockReset();
});

it('shows raw HTML as text', () => {
    const { container } = render(
        <Markdown text={'<img src=x onerror=alert(1)>\n\nText with <b>bold</b> and <script>alert(1)</script>'} hasMarker={false} />
    );
    expect(container.querySelector('img, b, script')).toBe(null);
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.textContent).toContain('<script>alert(1)</script>');
});

it('opens https links outside and leaves javascript: and file: links dead', () => {
    render(<Markdown text={'[good](https://a.example/b?c=1) and https://plain.example'} hasMarker={false} />);
    // False: the page itself does not follow the link.
    expect(fireEvent.click(screen.getByRole('link', { name: 'good' }))).toBe(false);
    expect(fireEvent.click(screen.getByRole('link', { name: 'https://plain.example' }))).toBe(false);
    expect(openExternal.mock.calls).toEqual([['https://a.example/b?c=1'], ['https://plain.example']]);
});

it.each(['javascript:alert(1)', 'file:///etc/passwd', 'http://a.example', 'mailto:a@a.example', '/settings', '#top', 'https:', 'data:text/html,x'])(
    'shows a link to %s as plain text',
    href => {
        const { container } = render(<Markdown text={`before [text](${href}) after`} hasMarker={false} />);
        expect(container.querySelector('a')).toBe(null);
        expect(container.textContent).toBe('before text after');
    }
);

it('does not load remote images', () => {
    const { container } = render(
        <Markdown text={'![x](https://a.example/?q=secret) and [![y](https://a.example/y.png)](https://a.example)'} hasMarker={false} />
    );
    expect(container.querySelector('img')).toBe(null);
    expect(container.textContent).toBe('x and y');
    expect(container.innerHTML).not.toContain('secret');
});

it('highlights a finished and an unfinished code block', () => {
    const code = '```js\nconst answer = "yes";';
    const { container, rerender } = render(<Markdown text={code} hasMarker={false} />);
    const parts = () => [...container.querySelectorAll('pre code span')].map(({ className, textContent }) => [className, textContent]);
    const expected = [
        ['hljs-keyword', 'const'],
        ['hljs-string', '"yes"'],
    ];
    expect(parts()).toEqual(expect.arrayContaining(expected));

    const block = container.querySelector('pre');
    rerender(<Markdown text={`${code}\n\`\`\`\n\nDone.`} hasMarker={false} />);
    // The same element, or it would lose a selection and how far it was scrolled.
    expect(container.querySelector('pre')).toBe(block);
    expect(parts()).toEqual(expect.arrayContaining(expected));
    expect(screen.getByText('Done.').tagName).toBe('P');
});

it('shows a code block in a language it does not know, and tables', () => {
    const { container } = render(<Markdown text={'```nonsense\na < b\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |'} hasMarker={false} />);
    expect(container.querySelector('pre')?.textContent).toBe('a < b\n');
    expect(screen.getAllByRole('cell').map(({ textContent }) => textContent)).toEqual(['1', '2']);
});

const LONG = `# Title

Some **bold** text
in two lines

- one

  \`\`\`js
  const inList = 1;

const outside = 2;
  \`\`\`

- two

  more of two

1. first

2. second

Text

\`\`\`\`md
# not a heading

\`\`\`
still code

\`\`\`\`
\`\`\`not a fence\`\`\` text

# After

> quote

> other quote

~~~
a

\`\`\`

b
~~~

    indented

    code

| A | B |
| - | - |
| 1 | 2 |

---

*emphasis* at the start

<div>

raw

</div>
`;

it.each([
    ['a long answer', LONG],
    ['links and footnotes that are explained elsewhere', 'See [this][a] and that[^1].\n\n# More\n\n[a]: https://a.example\n\n[^1]: A note.\n\nEnd\n'],
    ['a fence in a comment', '<!--\n```\n-->\n\n```\ninside code\n\n# STILL INSIDE CODE\n```'],
    ...['pre', 'script', 'style', 'textarea'].map(tag => [`a fence in <${tag}>`, `<${tag}>\n\`\`\`\n</${tag}>\n\n\`\`\`\na\n\n# b\n\`\`\``]),
    ['a fence in <?', '<?php\n```\n?>\n\n```\na\n\n# b\n```'],
    ['a fence in <!X', '<!X\n```\n>\n\n```\na\n\n# b\n```'],
    ['a fence in CDATA', '<![CDATA[\n```\n]]>\n\n```\na\n\n# b\n```'],
    ['a fence in <div>, which ends at the blank line', '<div>\n```\n\n# a\n\n```\nb\n\n# c\n```'],
    ['blank lines in a comment', 'a\n\n<!--\n\n# b\n\n**c**\n-->\n\n# d'],
    ['blank lines in a comment in a list', '- <!--\n\n  # b\n\n  -->\n\n# d'],
    ['an address after a comment', '[a]\n\n<!-- b -->\n\n[a]: https://a.example'],
    ['a line with only a no-break space, which is not blank', 'a\n\u00a0\nb'],
    ['a label over two lines', '[foo bar]\n\n# b\n\n[foo\nbar]: https://a.example'],
    ['a label with an escaped bracket', '[a\\]b]\n\n# b\n\n[a\\]b]: https://a.example'],
    ['an address in a quote', '[a]\n\n# b\n\n> [a]: https://a.example'],
    ['an address in a list', '[a]\n\n# b\n\n- [a]: https://a.example'],
    ['an address in a list behind code', '[a]\n\n# b\n\n- ```\n  c\n  ```\n  [a]: https://a.example'],
    ['a footnote in a quote', 'a[^1]\n\n# b\n\n> [^1]: note'],
])('shows %s at every moment like one document', (_name, text) => {
    // Unfinished addresses are no links in an answer, so the address itself is compared below. Only the answer has copy buttons. Line breaks beside a block are invisible.
    const html = (element: ReactElement) =>
        renderToStaticMarkup(element)
            .replaceAll(/<\/?a\b[^>]*>/g, '')
            .replaceAll(/<div class="relative">(<pre>.*?<\/pre>)<button.*?<\/button><\/div>/gs, '$1')
            .replaceAll(/\n(?=<)|(?<=>)\n/g, '');
    // The long one only every third moment, or it takes seconds.
    for (let length = 1; length <= text!.length; length += text === LONG ? 3 : 1) {
        const part = text!.slice(0, length);
        const whole = (
            <div className="markdown">
                <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
                    {part}
                </ReactMarkdown>
            </div>
        );
        expect(html(<Markdown text={part} hasMarker={false} />), part).toBe(html(whole));
    }
});

it('renders only the end of a growing answer again', () => {
    const finished = '# Title\n\nText\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n';
    const { rerender } = render(<Markdown text={`${finished}The`} hasMarker={false} />);
    vi.mocked(ReactMarkdown).mockClear();
    rerender(<Markdown text={`${finished}The end`} hasMarker={false} />);
    expect(vi.mocked(ReactMarkdown).mock.calls.map(([{ children }]) => children)).toEqual(['The end']);
});

it('still cuts an answer whose code has lines like definitions', () => {
    const finished = 'Text\n\n```python\n[int]: x\ndef f(x: list[int]):\n\n[a\nb]: y\n```\n\n';
    const { rerender } = render(<Markdown text={`${finished}The`} hasMarker={false} />);
    vi.mocked(ReactMarkdown).mockClear();
    rerender(<Markdown text={`${finished}The end`} hasMarker={false} />);
    expect(vi.mocked(ReactMarkdown).mock.calls.map(([{ children }]) => children)).toEqual(['The end']);
});

it('shows a part as plain text only while the library cannot read it', () => {
    const log = vi.spyOn(console, 'error').mockReturnValue();
    vi.mocked(ReactMarkdown).mockImplementation(({ children }) => {
        if (children?.includes('strange')) throw new Error('Expected value to be truthy');
        return <p>{children}</p>;
    });
    const { container, rerender } = render(<Markdown text={'Good\n\nstrange\n[x]'} hasMarker={false} />);
    expect(container.textContent).toBe('Good\nstrange\n[x]');
    expect(container.querySelectorAll('.whitespace-pre-wrap').length).toBe(1);

    rerender(<Markdown text={'Good\n\nstrange\n[x] again'} hasMarker={false} />);
    expect(container.querySelectorAll('.whitespace-pre-wrap').length).toBe(1);

    rerender(<Markdown text={'Good\n\nfine'} hasMarker={false} />);
    expect(container.querySelector('.whitespace-pre-wrap')).toBe(null);
    expect(container.textContent).toBe('Good\nfine');
    log.mockRestore();
});

it('marks bold words with the marker, and leaves them just bold without it', () => {
    const text = 'Say **this first** now.\n\n```\n**not** this\n```';
    const { container, rerender } = render(<Markdown text={text} hasMarker />);
    expect(screen.getByText('this first').matches('.markdown.marked strong')).toBe(true);
    expect(container.querySelector('pre strong')).toBe(null);
    rerender(<Markdown text={text} hasMarker={false} />);
    expect(screen.getByText('this first').matches('.markdown strong')).toBe(true);
    expect(container.querySelector('.marked')).toBe(null);
});

it('sets the colours of code up only once, and not for each piece of text', () => {
    vi.mocked(rehypeHighlight).mockClear();
    const { container, rerender } = render(<Markdown text={'```js\nconst a = 1;\n```'} hasMarker={false} />);
    rerender(<Markdown text={'```js\nconst a = 12;\n```'} hasMarker={false} />);
    expect(container.querySelector('.hljs-number')?.textContent).toBe('12');
    expect(rehypeHighlight).not.toHaveBeenCalled();
});

it('gives the end of a growing answer no colours until something follows it or it is finished', () => {
    const code = '```js\nconst a = 1;\n```';
    const colours = () => Array.from(container.querySelectorAll('pre'), pre => pre.querySelector('.hljs-keyword') !== null);
    const { container, rerender } = render(<Markdown text={'```js\nconst a'} hasMarker={false} isGrowing />);
    expect(colours()).toEqual([false]);
    expect(container.querySelector('pre')?.textContent).toBe('const a\n');

    rerender(<Markdown text={`${code}\n\n${code}`} hasMarker={false} isGrowing />);
    expect(colours()).toEqual([true, false]);

    rerender(<Markdown text={`${code}\n\n${code}`} hasMarker={false} />);
    expect(colours()).toEqual([true, true]);
});
