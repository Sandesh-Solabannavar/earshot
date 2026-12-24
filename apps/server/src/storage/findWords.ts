const BEFORE = 14;
const LENGTH = 160;

/** As long as the text, so that a place in one is the same place in the other. Only the Turkish İ would grow. */
export const toLower = (text: string) => text.replaceAll('İ', 'i').toLowerCase();

/** A short part of the question or the answer around the first word, or null unless the two together have all words. They come from `toLower`. */
export function findWords(words: ReadonlyArray<string>, question: string, answer: string): string | null {
    const [inQuestion, inAnswer] = [question, answer].map(text => {
        const lower = toLower(text);
        return words.filter(word => lower.includes(word));
    });
    if (!words.every(word => inQuestion!.includes(word) || inAnswer!.includes(word))) return null;

    // The one with more of the words, on one line. The stars of bold words are not shown.
    const best = inAnswer!.length > inQuestion!.length ? answer.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1') : question;
    const text = best.replace(/\s+/g, ' ').trim();
    const places = words.map(word => toLower(text).indexOf(word)).filter(place => place !== -1);
    // None is left when the search was for the stars themselves.
    const first = places.length > 0 ? Math.min(...places) : 0;
    // At the beginning of a word, unless that is far away.
    const start = first > BEFORE ? Math.max(text.lastIndexOf(' ', first - BEFORE) + 1, first - 2 * BEFORE) : 0;
    // The cut can leave half an emoji at both ends.
    const part = text.slice(start, start + LENGTH).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
    return start > 0 ? `… ${part}` : part;
}
