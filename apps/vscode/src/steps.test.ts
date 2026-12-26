import { expect, it } from 'vitest';
import { type Change, endOf, findChanges, splitIntoSteps, stepsOf } from './steps.ts';

it('types letter by letter, and a new line with its indentation', () => {
    expect(splitIntoSteps('if (a)\n    b\n\n\tc')).toEqual(['i', 'f', ' ', '(', 'a', ')', '\n    ', 'b', '\n', '\n\t', 'c']);
    expect(splitIntoSteps('')).toEqual([]);
});

it('takes the line ends of every system', () => expect(splitIntoSteps('a\r\n  b\rc')).toEqual(['a', '\n  ', 'b', '\n', 'c']));

it('does not cut a character in two', () => expect(splitIntoSteps('é😀')).toEqual(['é', '😀']));

it('knows where the next step goes', () => {
    expect(endOf({ line: 2, character: 4 }, 'a')).toEqual({ line: 2, character: 5 });
    expect(endOf({ line: 2, character: 4 }, '😀')).toEqual({ line: 2, character: 6 });
    expect(endOf({ line: 2, character: 4 }, '\n    ')).toEqual({ line: 3, character: 4 });
});

/** Does the changes one after another, as the editor does. */
function change(text: string, changes: readonly Change[]) {
    const offset = ({ line, character }: Change['start']) =>
        text
            .split('\n')
            .slice(0, line)
            .reduce((sum, { length }) => sum + length + 1, 0) + character;
    for (const { start, end, text: added } of changes) text = text.slice(0, offset(start)) + added + text.slice(offset(end));
    return text;
}

const FILE = 'function count(text: string) {\n    const words = split(text);\n    return words.length;\n}\n';
it.each<[string, string, Change[]]>([
    ['nothing', FILE, []],
    // Only the letters that differ.
    [
        'a word',
        FILE.replace('split(text)', 'split(text.trim())'),
        [{ start: { line: 1, character: 28 }, end: { line: 1, character: 28 }, text: '.trim()' }],
    ],
    ['a name', FILE.replace('length', 'size'), [{ start: { line: 2, character: 17 }, end: { line: 2, character: 23 }, text: 'size' }]],
    // At the end of the line before it, as when somebody writes it.
    [
        'a new line',
        FILE.replace('    return', '    log(words);\n    return'),
        [{ start: { line: 1, character: 30 }, end: { line: 1, character: 30 }, text: '\n    log(words);' }],
    ],
    ['a line less', FILE.replace('    return words.length;\n', ''), [{ start: { line: 2, character: 0 }, end: { line: 3, character: 0 }, text: '' }]],
    [
        'the first and the last line',
        `// Words\n${FILE}count('');\n`,
        [
            { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, text: '// Words\n' },
            { start: { line: 4, character: 1 }, end: { line: 4, character: 1 }, text: "\ncount('');" },
        ],
    ],
])('finds what is different: %s', (_what, after, changes) => {
    expect(findChanges(FILE, after)).toEqual(changes);
    expect(change(FILE, changes)).toBe(after);
});

it('always ends with the new text, also when it is typed step by step', () => {
    // The same numbers every time.
    let seed = 1;
    const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
    const LINES = ['', 'a', 'b', '  a', '}', '😀', '😁', 'a😀b', 'long line'];
    const make = () => Array.from({ length: random(8) }, () => LINES[random(LINES.length)]).join('\n');
    for (let round = 0; round < 3000; round++) {
        const [before, after] = [make(), make()];
        const changes = findChanges(before, after);
        expect(change(before, changes)).toBe(after);
        expect(change(before, changes.flatMap(stepsOf))).toBe(after);
        for (const { text } of changes) expect(text.isWellFormed()).toBe(true);
    }
});

it('changes a file with too many lines to compare them all', () => {
    const before = Array.from({ length: 3000 }, (_, index) => `${index}`);
    const after = before.with(10, 'x').with(2990, 'y').join('\n');
    expect(change(before.join('\n'), findChanges(before.join('\n'), after))).toBe(after);
});
