import { expect, it } from 'vitest';
import { findWords, toLower } from './findWords.ts';

it('finds all words in the question and the answer together, in any order and any case', () => {
    const find = (query: string) => findWords(toLower(query).split(' '), 'What about a SLOW query?', 'Add an **index**.\nÜber all: measure.');
    expect(find('query slow')).toBe('What about a SLOW query?');
    expect(find('index')).toBe('Add an index. Über all: measure.');
    expect(find('über')).toBe('Add an index. Über all: measure.');
    expect(find('measure')).toBe('… index. Über all: measure.');
    // One word in each: the question stands first.
    expect(find('slow index')).toBe('What about a SLOW query?');
    // The one with more of the words.
    expect(find('slow index measure')).toBe('Add an index. Über all: measure.');
    expect(find('slow table')).toBe(null);
    expect(find('**index**')).toBe('Add an index. Über all: measure.');
});

it('finds stars that are code, and shows them', () => {
    const answer = 'Use `def f(**kwargs): return 2 ** 3`.';
    expect(findWords(['**kwargs'], '', answer)).toBe(answer);
    expect(findWords(['f(kwargs)'], '', answer)).toBe(null);
});

it('keeps the part short, also without spaces, and leaves no half of an emoji', () => {
    for (const before of ['x'.repeat(5000), '😀'.repeat(50), `${'😀'.repeat(50)}x`]) {
        const part = findWords(['needle'], '', `${before}needle${'😀'.repeat(5000)}`)!;
        expect(part).toContain('needle');
        expect(part.length).toBeLessThan(170);
        expect(part.isWellFormed()).toBe(true);
    }
});

it('a letter that is longer in lower case does not move the place', () => {
    expect(findWords(['needle'], '', `${'İ'.repeat(40)} needle here`)).toContain('needle here');
    expect(findWords([toLower('İSTANBUL')], '', 'From İstanbul.')).toBe('From İstanbul.');
});
