// Names and terms in the notes of the user, for the service that turns speech into text.

const MAX_NAMES = 100;
const MAX_NAME_LENGTH = 50;
/** Longer ones are keys and the like. */
const MAX_WORD_LENGTH = 30;

/** Email addresses, handles and links. `Node.js/React` is not one. */
const PRIVATE = /@|:\/\/|^\W*www\.|\.(?!js\/)\p{L}{2,}\//iu;
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}.+#&'’_-]*/gu;
/** What does not belong to the word: `Zerodha's`, `Kafka.` */
const WORD_END = /(?:['’]s)?[.'’&_-]*$/;
const SENTENCE_END = /[.!?]\s/;
/** `iOS`, `EKS`, `S3`: a name also at the start of a sentence. */
const TERM = /.\p{Lu}|^\p{L}.*\d/u;
/** `Kafka`, but not `I'm`. */
const CAPITALIZED = /^(?!I['’])\p{Lu}./u;
const isName = (word: string) => TERM.test(word) || CAPITALIZED.test(word);

/** Knows a name by its spelling, so one that is all in small letters is not found. */
export function namesIn(notes: string): string[] {
    const found = new Set<string>();
    for (const line of notes.split('\n')) {
        const text = line
            .split(/\s+/)
            .map(word => (PRIVATE.test(word) ? '|' : word))
            .join(' ');
        const words = Array.from(text.matchAll(WORD), ({ 0: raw, index }) => {
            const word = raw.length > MAX_WORD_LENGTH ? '' : raw.replace(WORD_END, '');
            return { word, start: index, end: index + word.length };
        });
        /** What stands between a word and the one before it. */
        const gapBefore = (index: number) => text.slice(words[index - 1]?.end ?? 0, words[index]!.start);

        for (let first = 0, next; first < words.length; first = next) {
            next = first + 1;
            if (!isName(words[first]!.word)) continue;
            // `Priya Raghunathan` is one name.
            while (next < words.length && isName(words[next]!.word) && gapBefore(next) === ' ') next++;

            // The first word of a sentence has a capital letter anyway. `Kafka, Redis` is a list, and `Skills:` a label.
            const startsSentence = first === 0 || SENTENCE_END.test(gapBefore(first));
            const isLabel = next < words.length && gapBefore(next).startsWith(':');
            const goesOn = next < words.length && !SENTENCE_END.test(gapBefore(next)) && !isName(words[next]!.word);
            const isOrdinary = startsSentence && (isLabel || goesOn) && !TERM.test(words[first]!.word);

            const names = words.slice(isOrdinary ? first + 1 : first, next).map(({ word }) => word);
            const name = names.join(' ');
            for (const one of name.length > MAX_NAME_LENGTH ? names : [name]) if (one) found.add(one);
            if (found.size >= MAX_NAMES) return [...found].slice(0, MAX_NAMES);
        }
    }
    return [...found];
}
