/** What is typed at once: a letter, or a new line together with its indentation, like an editor adds it. */
export const splitIntoSteps = (text: string): string[] => text.replace(/\r\n?/g, '\n').match(/\n[ \t]*|[^\n]/gu) ?? [];

/** Where the next step goes. Counted in lines, because a file from Windows has longer line ends than the text. */
export const endOf = ({ line, character }: { readonly line: number; readonly character: number }, step: string) =>
    step.startsWith('\n') ? { line: line + 1, character: step.length - 1 } : { line, character: character + step.length };
