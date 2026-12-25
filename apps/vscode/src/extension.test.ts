import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activate, typeIntoFile } from './extension.ts';

/** As much of VS Code as the extension uses, with one open file. */
const code = await vi.hoisted(async () => {
    const { EventEmitter } = await import('node:events');
    const events = new EventEmitter();
    const on = (name: string) => (listener: (event: unknown) => void) => {
        events.on(name, listener);
        return { dispose: () => void events.off(name, listener) };
    };
    class Position {
        readonly line: number;
        readonly character: number;
        constructor(line: number, character: number) {
            this.line = line;
            this.character = character;
        }
        isEqual(other: Position) {
            return this.line === other.line && this.character === other.character;
        }
    }
    class Range {
        readonly start: Position;
        readonly end: Position;
        constructor(start: Position, end: Position) {
            this.start = start;
            this.end = end;
        }
        isEqual(other: Range) {
            return this.start.isEqual(other.start) && this.end.isEqual(other.end);
        }
    }
    class Selection extends Range {
        get active() {
            return this.end;
        }
    }
    function openFile(text: string, line: number, character: number, eol = '\n') {
        const at = new Position(line, character);
        const document = { text };
        const editor = {
            document,
            selection: new Selection(at, at),
            isWritable: true,
            undoStops: [] as [boolean, boolean][],
            revealRange: () => {},
            /** Any change of the file, by the extension or by the user. */
            change(position: Position, inserted: string) {
                const lines = document.text.split(eol);
                const offset = lines.slice(0, position.line).reduce((sum, { length }) => sum + length + eol.length, 0) + position.character;
                const written = inserted.replaceAll('\n', eol);
                document.text = document.text.slice(0, offset) + written + document.text.slice(offset);
                events.emit('change', { document, contentChanges: [{ range: new Range(position, position), text: written }] });
            },
            async edit(
                build: (builder: { insert(position: Position, text: string): void }) => void,
                stops: { undoStopBefore: boolean; undoStopAfter: boolean }
            ) {
                await Promise.resolve();
                if (!editor.isWritable) return false;
                editor.undoStops.push([stops.undoStopBefore, stops.undoStopAfter]);
                build({ insert: (position, inserted) => editor.change(position, inserted) });
                return true;
            },
        };
        window.activeTextEditor = editor;
        return editor;
    }
    const items: { text: string; isShown: boolean }[] = [];
    const window = {
        activeTextEditor: undefined as ReturnType<typeof openFile> | undefined,
        onDidChangeActiveTextEditor: on('editor'),
        onDidChangeTextEditorSelection: on('selection'),
        createStatusBarItem() {
            const item = { text: '', isShown: false, show: () => void (item.isShown = true), dispose: () => void (item.isShown = false) };
            items.push(item);
            return item;
        },
        setStatusBarMessage: vi.fn(),
        showWarningMessage: vi.fn(),
    };
    const settings = { lettersPerSecond: 1000 as unknown };
    const commands = new Map<string, () => unknown>();
    const executeCommand = vi.fn();
    return { events, items, window, settings, commands, executeCommand, openFile, Position, Range, Selection, clipboard: { text: '' } };
});

vi.mock('vscode', () => ({
    Position: code.Position,
    Range: code.Range,
    Selection: code.Selection,
    ThemeColor: class {},
    StatusBarAlignment: { Left: 1 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    window: code.window,
    workspace: {
        onDidChangeTextDocument: (listener: (event: unknown) => void) => on('change', listener),
        getConfiguration: () => ({ get: () => code.settings.lettersPerSecond }),
    },
    commands: {
        executeCommand: code.executeCommand,
        registerCommand(name: string, run: () => unknown) {
            code.commands.set(name, run);
            return { dispose() {} };
        },
    },
    env: { clipboard: { readText: async () => code.clipboard.text } },
}));
function on(name: string, listener: (event: unknown) => void) {
    code.events.on(name, listener);
    return { dispose: () => void code.events.off(name, listener) };
}

const subscriptions: { dispose(): void }[] = [];
const run = (name: string) => code.commands.get(`earshot.${name}`)!();
const openFile = (text = '', line = 0, character = 0, eol?: string) => code.openFile(text, line, character, eol);
/** After some letters, so that the typing is under way. */
const typed = (file: ReturnType<typeof openFile>, letters: number) =>
    vi.waitFor(() => expect(file.document.text.length).toBeGreaterThanOrEqual(letters), { interval: 1 });
const LONG = 'x'.repeat(2000);

beforeEach(() => {
    code.settings.lettersPerSecond = 1000;
    code.window.activeTextEditor = undefined;
    activate({ subscriptions } as unknown as Parameters<typeof activate>[0]);
});
afterEach(() => {
    subscriptions.splice(0).forEach(({ dispose }) => dispose());
    // Nothing goes on listening after the end.
    expect(code.events.eventNames()).toEqual([]);
    expect(code.items.some(({ isShown }) => isShown)).toBe(false);
    code.items.length = 0;
    vi.clearAllMocks();
});

it('types the text at the cursor and leaves the rest as it is', async () => {
    const file = openFile('before\n\nafter', 1, 0);
    expect(await typeIntoFile('if (a) {\r\n    b("c");\r\n}')).toBe('done');
    expect(file.document.text).toBe('before\nif (a) {\n    b("c");\n}\nafter');
});

it('types into a file with the line ends of Windows', async () => {
    const file = openFile('before\r\n\r\nafter', 1, 0, '\r\n');
    expect(await typeIntoFile('a\n  b\nc')).toBe('done');
    expect(file.document.text).toBe('before\r\na\r\n  b\r\nc\r\nafter');
});

it('keeps what was selected', async () => {
    const file = openFile('keep', 0, 4);
    file.selection = new code.Selection(new code.Position(0, 0), new code.Position(0, 4));
    await typeIntoFile('!');
    expect(file.document.text).toBe('keep!');
    expect(file.selection.start).toEqual(file.selection.end);
});

it('can be undone at once', async () => {
    const file = openFile();
    await typeIntoFile('abc');
    expect(file.undoStops).toEqual([
        [true, false],
        [false, false],
        [false, true],
    ]);
});

it('types letter by letter at the speed of the settings', async () => {
    code.settings.lettersPerSecond = 50;
    const file = openFile();
    const start = performance.now();
    await typeIntoFile('0123456789');
    expect(file.undoStops).toHaveLength(10);
    expect(performance.now() - start).toBeGreaterThan(170);
    expect(performance.now() - start).toBeLessThan(600);
});

it.each([0, -5, 'fast', undefined])('types also with %s as the speed', async speed => {
    code.settings.lettersPerSecond = speed;
    openFile();
    expect(await typeIntoFile('a')).toBe('done');
});

it('says that an AI is typing as long as it does', async () => {
    const file = openFile();
    const typing = typeIntoFile(LONG);
    await typed(file, 3);
    expect(code.items).toMatchObject([{ text: expect.stringContaining('AI is typing'), isShown: true }]);
    expect(code.executeCommand).toHaveBeenLastCalledWith('setContext', 'earshot.isTyping', true);
    await run('stopTyping');
    expect(await typing).toBe('stopped');
    expect(code.items[0]!.isShown).toBe(false);
    expect(code.executeCommand).toHaveBeenLastCalledWith('setContext', 'earshot.isTyping', false);
});

const stops: [string, (file: ReturnType<typeof openFile>) => void][] = [
    ['presses Esc', () => void run('stopTyping')],
    ['types something', file => file.change(new code.Position(0, 0), 'y')],
    ['clicks into the file', file => code.events.emit('selection', { textEditor: file, kind: 2 })],
    ['moves the cursor', file => code.events.emit('selection', { textEditor: file, kind: 1 })],
    ['opens another file', () => code.events.emit('editor', openFile())],
    ['closes the file', () => code.events.emit('editor', undefined)],
    ['closes VS Code', () => subscriptions.splice(0).forEach(({ dispose }) => dispose())],
];
it.each(stops)('stops at once when the user %s', async (_what, act) => {
    const file = openFile();
    const typing = typeIntoFile(LONG);
    await typed(file, 5);
    act(file);
    const { length } = file.document.text;
    expect(await typing).toBe('stopped');
    // The letter that was already on its way.
    expect(file.document.text.length).toBeLessThanOrEqual(length + 1);
});

it('does not wait for the next letter when it is stopped', async () => {
    code.settings.lettersPerSecond = 1;
    const file = openFile();
    const start = performance.now();
    const typing = typeIntoFile('abc');
    await typed(file, 1);
    await run('stopTyping');
    expect(await typing).toBe('stopped');
    expect(performance.now() - start).toBeLessThan(500);
});

it('goes on when something else happens', async () => {
    const file = openFile();
    const typing = typeIntoFile('x'.repeat(50));
    await typed(file, 5);
    // The cursor moves along by itself, the file is saved, and another file changes.
    code.events.emit('selection', { textEditor: file, kind: undefined });
    code.events.emit('change', { document: file.document, contentChanges: [] });
    code.events.emit('change', { document: {}, contentChanges: [{ text: 'z' }] });
    code.events.emit('selection', { textEditor: {}, kind: 2 });
    expect(await typing).toBe('done');
    expect(file.document.text).toBe('x'.repeat(50));
});

it('types one text at a time', async () => {
    const file = openFile();
    const typing = typeIntoFile('x'.repeat(50));
    expect(await typeIntoFile('second')).toBe('busy');
    expect(await typing).toBe('done');
    expect(file.document.text).toBe('x'.repeat(50));
    expect(await typeIntoFile('!')).toBe('done');
});

it('says so when no file is open or the file cannot be changed', async () => {
    expect(await typeIntoFile('a')).toBe('noFile');
    openFile().isWritable = false;
    expect(await typeIntoFile('a')).toBe('failed');
    const closed = openFile();
    closed.edit = () => Promise.reject(new Error('closed'));
    expect(await typeIntoFile('a')).toBe('failed');
});

it('types the clipboard, and says why when it does not', async () => {
    code.clipboard.text = 'const a = 1;';
    await run('typeClipboard');
    expect(code.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('Open the file'));
    const file = openFile();
    await run('typeClipboard');
    expect(file.document.text).toBe('const a = 1;');
    code.clipboard.text = '';
    await run('typeClipboard');
    expect(code.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('clipboard is empty'));
    expect(code.window.showWarningMessage).toHaveBeenCalledTimes(2);
});
