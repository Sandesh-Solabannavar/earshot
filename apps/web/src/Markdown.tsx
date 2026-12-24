import { Component, type ComponentProps, memo, type ReactNode, useRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { CopyButton } from './Copy.tsx';

const isHttps = (url: string | undefined): url is string => url !== undefined && URL.canParse(url) && new URL(url).protocol === 'https:';

function Code({ children }: ComponentProps<'pre'>) {
    const code = useRef<HTMLPreElement>(null);
    return (
        <div className="relative">
            <pre ref={code}>{children}</pre>
            <CopyButton
                label="Copy the code"
                // Markdown ends all code with a line break.
                getText={() => code.current!.textContent.replace(/\n$/, '')}
                className="absolute top-1 right-1 bg-well"
            />
        </div>
    );
}

const components: Components = {
    a: ({ href, children }) =>
        isHttps(href) ? (
            <a
                href={href}
                onClick={event => {
                    event.preventDefault();
                    window.desktop?.openExternal(href);
                }}
            >
                {children}
            </a>
        ) : (
            <>{children}</>
        ),
    // Loading a picture would send its address, which can contain anything from the call.
    img: ({ alt }) => <>{alt}</>,
    pre: Code,
};
const remarkPlugins = [remarkGfm];
const rehypePlugins = [rehypeHighlight];

// What can stand before a block in quotes and lists.
const INSIDE = String.raw`^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*`;
/** HTML that goes on over blank lines, such as a comment. */
const LONG_HTML = new RegExp(`${INSIDE}<(?:[!?]|(?:pre|script|style|textarea)\\b)`, 'i');
const HTML = new RegExp(`${INSIDE}</?[a-z]`, 'i');
/** The address of a link or the text of a footnote. The label can go over lines. */
const DEFINITION = new RegExp(`${INSIDE}\\[(?:\\\\[^]|[^\\\\[\\]])+\\]:`, 'm');

/**
 * Cuts an answer where a block surely ends. While it grows, all parts but the last stay the same and are not rendered again.
 * The whole of a long answer would take longer than a frame, 20 times a second.
 * shortcut: one code block of over 7 KB still takes longer than a frame, highlight only its new lines if that gets in the way
 */
function split(text: string) {
    const parts: string[][] = [[]];
    const outsideCode: string[] = [];
    let fence = '';
    let fenceIndent = 0;
    /** From here on nobody knows whether a fence begins or ends code, so nothing is cut. */
    let isUnclear = false;
    let isInHtml = false;
    let isAfterBlank = false;
    for (const line of text.split('\n')) {
        // An indented line or another point can still belong to the list before it.
        if (!isUnclear && !fence && isAfterBlank && /^(?!([-*+]|\d+[.)])(\s|$))\S/.test(line)) parts.push([]);
        parts.at(-1)!.push(line);
        // An indented fence can be the end of code in a list.
        if (isUnclear || !fence || fenceIndent > 0) outsideCode.push(line);

        // Only these are blank in Markdown.
        const indent = line.search(/[^ \t\r]/);
        const [, mark, rest = ''] = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line) ?? [];
        isAfterBlank = indent === -1;
        if (!fence) {
            if (LONG_HTML.test(line)) isUnclear = true;
            isInHtml = !isAfterBlank && (isInHtml || HTML.test(line));
            // With another backtick behind them, they are code within the line.
            if (mark && !(mark.startsWith('`') && rest.includes('`'))) {
                fence = mark;
                fenceIndent = indent;
                // There it can be text.
                if (isInHtml) isUnclear = true;
            }
        } else if (indent !== -1 && indent < fenceIndent) {
            // This ends the code if it is in a list, and otherwise not.
            isUnclear = true;
        } else if (mark?.startsWith(fence) && !rest.trim()) fence = '';
    }
    // It can belong to any part.
    return DEFINITION.test(outsideCode.join('\n')) ? [text] : parts.map(lines => lines.join('\n'));
}

/** The library fails on a few strange texts. Without this, React would take the whole page away. Tries again when the text changes. */
class PlainOnError extends Component<{ text: string; children: ReactNode }> {
    state = { hasFailed: false };
    static getDerivedStateFromError = () => ({ hasFailed: true });
    componentDidUpdate(before: { text: string }) {
        if (this.state.hasFailed && before.text !== this.props.text) this.setState({ hasFailed: false });
    }
    render() {
        return this.state.hasFailed ? <p className="whitespace-pre-wrap">{this.props.text}</p> : this.props.children;
    }
}

const Part = memo(function Part({ text }: { text: string }) {
    return (
        <PlainOnError text={text}>
            <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
                {text}
            </ReactMarkdown>
        </PlainOnError>
    );
});

/** Shows an answer, which is untrusted text. Raw HTML in it stays text. */
export const Markdown = memo(function Markdown({ text, hasMarker }: { text: string; hasMarker: boolean }) {
    return (
        <div className={hasMarker ? 'markdown marked' : 'markdown'}>
            {split(text).map((part, index) => (
                <Part key={index} text={part} />
            ))}
        </div>
    );
});
