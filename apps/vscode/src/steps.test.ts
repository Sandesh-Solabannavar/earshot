import { expect, it } from 'vitest';
import { endOf, splitIntoSteps } from './steps.ts';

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
