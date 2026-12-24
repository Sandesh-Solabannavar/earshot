import { readFileSync } from 'node:fs';
import { getDocument, PDFWorker } from 'pdfjs-dist';
import { afterEach, expect, it, vi } from 'vitest';
import { readNotesFile } from './notesFile.ts';

// The same library, built for Node.js.
vi.mock('pdfjs-dist', async () => {
    const library = await import('pdfjs-dist/legacy/build/pdf.mjs');
    return { ...library, getDocument: vi.fn(library.getDocument) };
});
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs') }));

/** A PDF with these lines on its pages. */
function pdf(...pages: string[][]) {
    const contents = pages.map(lines => `BT /F 12 Tf 14 TL 20 280 Td ${lines.map(line => `(${line}) Tj T*`).join(' ')} ET`);
    const objects = [
        '<</Type/Catalog/Pages 2 0 R>>',
        `<</Type/Pages/Kids[${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}]/Count ${pages.length}>>`,
        '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
        ...contents.flatMap((content, index) => [
            `<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Resources<</Font<</F 3 0 R>>>>/Contents ${5 + index * 2} 0 R>>`,
            `<</Length ${content.length}>>stream\n${content}\nendstream`,
        ]),
    ];
    let file = '%PDF-1.4\n';
    const places = objects.map((object, index) => {
        const place = file.length;
        file += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return `${String(place).padStart(10, '0')} 00000 n \n`;
    });
    const size = objects.length + 1;
    return `${file}xref\n0 ${size}\n0000000000 65535 f \n${places.join('')}trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${file.length}\n%%EOF`;
}
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const read = (name: string, ...content: BlobPart[]) => readNotesFile(new File(content, name));

it.each(['notes.txt', 'notes.md', 'NOTES.MARKDOWN'])('reads %s as it is written', async name => {
    expect(await read(name, '# Größe\r\n\r\n- 12 €\n')).toEqual({ text: '# Größe\n\n- 12 €' });
});

it('reads the older kinds of text files of Windows', async () => {
    expect(await read('a.txt', new Uint8Array([0xef, 0xbb, 0xbf, 0x48, 0x69]))).toEqual({ text: 'Hi' });
    expect(await read('a.txt', new Uint8Array([0xff, 0xfe, 0x48, 0, 0xfc, 0]))).toEqual({ text: 'Hü' });
    expect(await read('a.txt', new Uint8Array([0xfe, 0xff, 0, 0x48, 0, 0xfc]))).toEqual({ text: 'Hü' });
    expect(await read('a.txt', new Uint8Array([0x48, 0xfc, 0x80]))).toEqual({ text: 'Hü€' });
});

it('leaves out the zeros that no program can be started with', async () => {
    expect(await read('a.txt', 'a\0b')).toEqual({ text: 'ab' });
});

it('reads the lines and pages of a PDF', async () => {
    expect(await read('CV.PDF', pdf(['Alex Example', 'Support lead'], ['Skills']))).toEqual({ text: 'Alex Example\nSupport lead\n\nSkills' });
});

it('says why a file gives no text', async () => {
    expect(await read('scan.pdf', pdf([], []))).toEqual({ problem: 'scan.pdf has no text in it. It may only have pictures.' });
    expect(await read('empty.txt', ' \n')).toEqual({ problem: 'empty.txt has no text in it.' });
    const locked = new Uint8Array(readFileSync(new URL('../test/password.pdf', import.meta.url)));
    expect(await read('locked.pdf', locked)).toEqual({ problem: 'locked.pdf has a password. Save a copy without one and choose that.' });
    expect(await read('broken.pdf', 'hello')).toEqual({ problem: 'broken.pdf cannot be read. It may be damaged.' });
    for (const name of ['prices.xlsx', 'cv.docx', 'folder', 'pdf'])
        expect(await read(name, 'x')).toEqual({ problem: `${name} cannot be read. Choose a PDF, text or Markdown file.` });
});

it('refuses what is far too long to be notes', async () => {
    const problem = (name: string) => ({ problem: `${name} is too large. Choose a shorter one, or paste the part you need.` });
    expect(await read('book.txt', 'x'.repeat(500_001))).toEqual(problem('book.txt'));
    expect(await read('film.pdf', new Uint8Array(20 * 1024 * 1024 + 1))).toEqual(problem('film.pdf'));
});

it('refuses a text file by its size, before it is read', async () => {
    const file = new File(['x'.repeat(2_000_001)], 'log.txt');
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer');
    expect(await readNotesFile(file)).toHaveProperty('problem');
    expect(arrayBuffer).not.toHaveBeenCalled();
});

/** Only the first use of the library gets this document. */
const giveDocument = (promise: Promise<unknown>) => vi.mocked(getDocument).mockReturnValueOnce({ promise } as ReturnType<typeof getDocument>);
const tooLarge = { problem: 'bad.pdf is too large. Choose a shorter one, or paste the part you need.' };

it('stops in the middle of a page that never ends', async () => {
    const pull = vi.fn((page: ReadableStreamDefaultController) => page.enqueue({ items: [{ str: 'x'.repeat(100_000), hasEOL: false }] }));
    const page = { streamTextContent: () => new ReadableStream({ pull }) };
    giveDocument(Promise.resolve({ numPages: 1, getPage: async () => page }));
    expect(await read('bad.pdf', 'x')).toEqual(tooLarge);
    expect(pull.mock.calls.length).toBeLessThan(10);
});

it('gives up a PDF that takes too long, and ends its worker', async () => {
    vi.useFakeTimers();
    const destroy = vi.spyOn(PDFWorker.prototype, 'destroy');
    giveDocument(new Promise(() => {}));
    const reading = read('bad.pdf', 'x');
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(29_000);
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reading).toEqual(tooLarge);
    expect(destroy).toHaveBeenCalledOnce();
});
