import type { TextContent } from 'pdfjs-dist/types/src/display/api';

export const NOTES_FILES = '.pdf,.txt,.md,.markdown';

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_PDF_MS = 30_000;
/** Several times what can be saved, so that there is room to cut. */
const MAX_LETTERS = 500_000;

/** `problem` is for the user and begins with the name of the file. */
type Notes = { readonly text: string } | { readonly problem: string };

/** In UTF-8, or in the older ways that Windows saves text. */
function decode(bytes: Uint8Array) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder('windows-1252').decode(bytes);
    }
}

/** Reads no further than a little over `MAX_LETTERS`: a small file can unpack to more than the memory holds. Undefined when it takes too long. */
async function readPdf(data: Uint8Array) {
    // Large, and most people never need it.
    const [{ getDocument, GlobalWorkerOptions, PDFWorker, VerbosityLevel }, { default: workerUrl }] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]);
    GlobalWorkerOptions.workerSrc = workerUrl;
    // Its warnings could name what is in the file.
    const verbosity = VerbosityLevel.ERRORS;
    // One of its own, which can be ended at once. The library would wait for an answer from one that is stuck.
    const worker = new PDFWorker({ verbosity });
    async function readPages() {
        const pdf = await getDocument({ data, worker, verbosity }).promise;
        let text = '';
        for (let number = 1; number <= pdf.numPages && text.length <= MAX_LETTERS; number++) {
            const reader = (await pdf.getPage(number)).streamTextContent().getReader();
            for (let part = await reader.read(); !part.done && text.length <= MAX_LETTERS; part = await reader.read()) {
                for (const item of (part.value as TextContent).items) if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
            }
            text += '\n\n';
        }
        return text;
    }
    let timer;
    const tooLong = new Promise<undefined>(resolve => (timer = setTimeout(resolve, MAX_PDF_MS)));
    try {
        return await Promise.race([readPages(), tooLong]);
    } finally {
        clearTimeout(timer);
        worker.destroy();
    }
}

/** The text of a PDF, text or Markdown file. The file does not leave the page. */
export async function readNotesFile(file: File): Promise<Notes> {
    const { name } = file;
    const kind = NOTES_FILES.split(',').find(ending => name.toLowerCase().endsWith(ending));
    if (!kind) return { problem: `${name} cannot be read. Choose a PDF, text or Markdown file.` };
    const isPdf = kind === '.pdf';
    const tooLarge = { problem: `${name} is too large. Choose a shorter one, or paste the part you need.` };
    // No letter of a text file needs more than 4 bytes.
    if (file.size > (isPdf ? MAX_PDF_BYTES : 4 * MAX_LETTERS)) return tooLarge;
    try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const raw = isPdf ? await readPdf(bytes) : decode(bytes);
        if (raw === undefined) return tooLarge;
        // The notes are given to other programs at their start, which fails with a zero in them.
        const text = raw.replaceAll('\0', '').replaceAll('\r\n', '\n').trim();
        if (text.length > MAX_LETTERS) return tooLarge;
        if (!text) return { problem: `${name} has no text in it.${isPdf ? ' It may only have pictures.' : ''}` };
        return { text };
    } catch (error) {
        const isLocked = error instanceof Error && error.name === 'PasswordException';
        return { problem: `${name} ${isLocked ? 'has a password. Save a copy without one and choose that.' : 'cannot be read. It may be damaged.'}` };
    }
}
