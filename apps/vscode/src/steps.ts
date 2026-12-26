/** What is typed at once: a letter, or a new line together with its indentation, like an editor adds it. */
export const splitIntoSteps = (text: string): string[] => text.replace(/\r\n?/g, '\n').match(/\n[ \t]*|[^\n]/gu) ?? [];

/** Where the next step goes. Counted in lines, because a file from Windows has longer line ends than the text. */
export const endOf = ({ line, character }: { readonly line: number; readonly character: number }, step: string) =>
    step.startsWith('\n') ? { line: line + 1, character: step.length - 1 } : { line, character: character + step.length };

interface Place {
    readonly line: number;
    readonly character: number;
}
/** The text takes the place of what is between start and end, which are the same when nothing is removed. */
export interface Change {
    readonly start: Place;
    readonly end: Place;
    readonly text: string;
}

/** Removes at once, and then types. */
export function stepsOf({ start, end, text }: Change): Change[] {
    const isAdded = start.line === end.line && start.character === end.character;
    const steps: Change[] = isAdded ? [] : [{ start, end, text: '' }];
    let place = start;
    for (const step of splitIntoSteps(text)) {
        steps.push({ start: place, end: place, text: step });
        place = endOf(place, step);
    }
    return steps;
}

const placeAt = (textBefore: string): Place => {
    const lines = textBefore.split('\n');
    return { line: lines.length - 1, character: lines.at(-1)!.length };
};
/** Each with its line end. */
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** How much two texts have in common at the start and, apart from that, at the end. Never cuts a character in two. */
function sharedEnds(a: string, b: string) {
    const max = Math.min(a.length, b.length);
    let start = 0;
    while (start < max && a[start] === b[start]) start++;
    if (/[\uD800-\uDBFF]$/.test(a.slice(0, start))) start--;
    let end = 0;
    while (end < max - start && a.at(-1 - end) === b.at(-1 - end)) end++;
    if (end > 0 && /^[\uDC00-\uDFFF]/.test(a.slice(-end))) end--;
    return { start, end };
}

/** 16 MB of memory for a moment. */
const MAX_COMPARED = 4_000_000;

/** For each pair of lines, how many the two texts have in common from there on. Undefined when that are too many to compare. */
function countCommon(old: readonly string[], next: readonly string[]) {
    const width = next.length + 1;
    if ((old.length + 1) * width > MAX_COMPARED) return;
    const counts = new Uint32Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i--)
        for (let j = next.length - 1; j >= 0; j--)
            counts[i * width + j] =
                old[i] === next[j] ? counts[(i + 1) * width + j + 1]! + 1 : Math.max(counts[(i + 1) * width + j]!, counts[i * width + j + 1]!);
    return (i: number, j: number) => counts[i * width + j]!;
}

/** What to change, from top to bottom. Each place counts what the changes before it have done. */
export function findChanges(before: string, after: string): Change[] {
    const old = linesOf(before);
    const next = linesOf(after);
    const common = countCommon(old, next);
    const changes: Change[] = [];
    /** What is right by now. */
    let done = '';
    let removed = '';
    let added = '';
    function add() {
        const { start, end } = sharedEnds(removed, added);
        let head = done + added.slice(0, start);
        const gone = removed.slice(start, removed.length - end);
        let text = added.slice(start, added.length - end);
        done += added;
        removed = added = '';
        if (!gone && !text) return;
        // A new line begins at the end of the one before it, as when somebody writes it.
        if (!gone && head.endsWith('\n') && text.endsWith('\n')) {
            head = head.slice(0, -1);
            text = `\n${text.slice(0, -1)}`;
        }
        changes.push({ start: placeAt(head), end: placeAt(head + gone), text });
    }
    let i = 0;
    let j = 0;
    while (i < old.length || j < next.length) {
        if (old[i] === next[j]) {
            add();
            done += old[i++];
            j++;
        } else if (j >= next.length || (i < old.length && (!common || common(i + 1, j) >= common(i, j + 1)))) removed += old[i++];
        else added += next[j++];
    }
    add();
    return changes;
}
