import { MAX_FILE, type OpenFile, writeCode } from '@earshot/contracts/editorLink';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activate, readOpenFile, typeIntoFile } from './extension.ts';
import { follow, type Link, pair } from './link.ts';

vi.mock('./link.ts');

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
        const document = {
            text,
            uri: Object.assign(new URL('file:///home/me/demo.ts'), { scheme: 'file', path: '/home/me/demo.ts' }),
            getText: () => document.text,
        };
        const editor = {
            document,
            selection: new Selection(at, at),
            isWritable: true,
            undoStops: [] as [boolean, boolean][],
            revealRange: () => {},
            /** Any change of the file, by the extension or by the user. */
            change(position: Position, inserted: string, end = position) {
                const lines = document.text.split(eol);
                const offset = ({ line, character }: Position) =>
                    lines.slice(0, line).reduce((sum, { length }) => sum + length + eol.length, 0) + character;
                const written = inserted.replaceAll('\n', eol);
                document.text = document.text.slice(0, offset(position)) + written + document.text.slice(offset(end));
                events.emit('change', { document, contentChanges: [{ range: new Range(position, end), text: written }] });
            },
            async edit(
                build: (builder: { insert(position: Position, text: string): void; delete(range: Range): void }) => void,
                stops: { undoStopBefore: boolean; undoStopAfter: boolean }
            ) {
                await Promise.resolve();
                if (!editor.isWritable) return false;
                editor.undoStops.push([stops.undoStopBefore, stops.undoStopAfter]);
                build({
                    insert: (position, inserted) => editor.change(position, inserted),
                    delete: ({ start, end }) => editor.change(start, '', end),
                });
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
            const hide = () => void (item.isShown = false);
            const item = { text: '', isShown: false, show: () => void (item.isShown = true), hide, dispose: hide };
            items.push(item);
            return item;
        },
        setStatusBarMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showErrorMessage: vi.fn(),
        showInputBox: vi.fn(),
        state: { focused: true },
        onDidChangeWindowState: on('window'),
    };
    const settings: Record<string, unknown> = { lettersPerSecond: 1000 };
    const commands = new Map<string, () => unknown>();
    const executeCommand = vi.fn();
    return { events, items, window, settings, commands, executeCommand, openFile, Position, Range, Selection, clipboard: { text: '' } };
});

vi.mock('vscode', () => ({
    Position: code.Position,
    Range: code.Range,
    Selection: code.Selection,
    ThemeColor: class {},
    StatusBarAlignment: { Left: 1, Right: 2 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    window: code.window,
    workspace: {
        onDidChangeTextDocument: (listener: (event: unknown) => void) => on('change', listener),
        getConfiguration: () => ({ get: (name: string) => code.settings[name] }),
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
/** The status of the typing. The first item is that of the connection. */
const typingItems = () => code.items.slice(1);

const secrets = {
    saved: undefined as string | undefined,
    get: async () => secrets.saved,
    async store(key: string, value: string) {
        secrets.saved = value;
        code.events.emit('secret', { key });
    },
    async delete(key: string) {
        secrets.saved = undefined;
        code.events.emit('secret', { key });
    },
    onDidChange: (listener: (event: unknown) => void) => on('secret', listener),
};
const PAIRING = { id: '0123456789abcdef', key: 'A'.repeat(43), port: 27429, addresses: ['127.0.0.1'] };
const start = () => activate({ subscriptions, secrets } as unknown as Parameters<typeof activate>[0]);
/** Of each connection that was begun. */
const links = () =>
    vi
        .mocked(follow)
        .mock.calls.map(([getPairing, options], index) => ({ getPairing, ...options, link: vi.mocked(follow).mock.results[index]!.value as Link }));

beforeEach(() => {
    code.settings.lettersPerSecond = 1000;
    code.window.activeTextEditor = undefined;
    secrets.saved = undefined;
    vi.mocked(follow).mockImplementation(() => ({ focus: vi.fn(), dispose: vi.fn() }));
    start();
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
    expect(typingItems()).toMatchObject([{ text: expect.stringContaining('AI is typing'), isShown: true }]);
    expect(code.executeCommand).toHaveBeenLastCalledWith('setContext', 'earshot.isTyping', true);
    await run('stopTyping');
    expect(await typing).toBe('stopped');
    expect(typingItems()[0]!.isShown).toBe(false);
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

const read = () => readOpenFile() as OpenFile;

it.each(['\n', '\r\n'])('turns the file the AI has read into the new one, and leaves the rest as it is, with %j', async eol => {
    const before = 'const a = 1;\n\nfunction b() {\n    return a;\n}\n\n';
    const file = openFile(before.replaceAll('\n', eol), 1, 0, eol);
    const { name, text, version } = read();
    expect({ name, text }).toEqual({ name: 'demo.ts', text: before });
    expect(code.window.setStatusBarMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('gives this file'), 5000);
    // An answer has no line end after its last line.
    const after = 'const a = 12;\n\nfunction b() {\n    log(a);\n    return -a;\n}';
    expect(await typeIntoFile(after, version)).toBe('done');
    expect(file.document.text).toBe(`${after}\n\n`.replaceAll('\n', eol));
    // "2", and "log(a);", a new line and "return -" in the place of "return ". All undone at once.
    expect(file.undoStops).toHaveLength(18);
    expect(file.undoStops.filter(([before, after]) => before || after)).toEqual([
        [true, false],
        [false, true],
    ]);
});

it('removes what is no longer in the file, and stops when the user does something', async () => {
    const file = openFile('keep();\nremove();\nkeep();');
    expect(await typeIntoFile('keep();\nkeep();', read().version)).toBe('done');
    expect(file.document.text).toBe('keep();\nkeep();');
    const typing = typeIntoFile(`${LONG}\nkeep();`, read().version);
    await typed(file, 30);
    file.change(new code.Position(0, 0), 'y');
    expect(await typing).toBe('stopped');
});

it('does not touch a file that has changed since the AI has read it, or another one', async () => {
    const file = openFile('a');
    const { version } = read();
    file.change(new code.Position(0, 1), 'b');
    expect(await typeIntoFile('c', version)).toBe('changed');
    expect(file.document.text).toBe('ab');
    const other = openFile('a');
    other.document.uri.pathname = '/other.ts';
    expect(await typeIntoFile('c', version)).toBe('changed');
    expect(other.document.text).toBe('a');
    // The same one again, as after an undo.
    openFile('a');
    expect(await typeIntoFile('c', version)).toBe('done');
});

it('gives no file when none is open, it is too long, or it is being typed in', async () => {
    expect(readOpenFile()).toBe('noFile');
    openFile('x').document.uri.scheme = 'output';
    expect(readOpenFile()).toBe('noFile');
    openFile('x'.repeat(MAX_FILE + 1));
    expect(readOpenFile()).toBe('tooLong');
    expect(code.window.setStatusBarMessage).not.toHaveBeenCalled();
    const file = openFile();
    const typing = typeIntoFile(LONG);
    await typed(file, 3);
    expect(readOpenFile()).toBe('busy');
    await run('stopTyping');
    await typing;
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

it('connects with the code, keeps the pairing, and shows whether Earshot is there', async () => {
    expect(follow).not.toHaveBeenCalled();
    expect(code.items[0]!.isShown).toBe(false);
    code.window.showInputBox.mockResolvedValue('the code');
    vi.mocked(pair).mockResolvedValue(PAIRING);
    await run('connect');
    // Nobody should read it on a shared screen.
    expect(code.window.showInputBox).toHaveBeenCalledWith(expect.objectContaining({ password: true }));
    expect(pair).toHaveBeenCalledExactlyOnceWith('the code');
    expect(secrets.saved).toBe(writeCode(PAIRING));
    await vi.waitFor(() => expect(links()).toHaveLength(1));
    const [first] = links();
    expect(first!.getPairing()).toEqual(PAIRING);
    expect(code.items[0]).toMatchObject({ text: expect.stringContaining('disconnect'), isShown: true });
    first!.onChange(true);
    expect(code.items[0]!.text).toBe('$(plug) Earshot');

    // It types into the open file, as with the clipboard.
    const file = openFile();
    expect(await first!.type('abc')).toBe('done');
    expect(file.document.text).toBe('abc');

    code.events.emit('window', { focused: false });
    expect(first!.link.focus).not.toHaveBeenCalled();
    code.events.emit('window', { focused: true });
    expect(first!.link.focus).toHaveBeenCalledOnce();

    await run('disconnect');
    await vi.waitFor(() => expect(first!.link.dispose).toHaveBeenCalled());
    expect(secrets.saved).toBeUndefined();
    expect(code.items[0]!.isShown).toBe(false);
});

it('connects by itself in a new window, and to another address when the settings have one', async () => {
    secrets.saved = writeCode(PAIRING);
    start();
    await vi.waitFor(() => expect(links()).toHaveLength(1));
    const [{ getPairing }] = links() as [ReturnType<typeof links>[0]];
    code.settings.address = ' my-pc ';
    expect(getPairing()).toEqual({ ...PAIRING, addresses: ['my-pc'] });
    code.settings.address = 'http://my-pc';
    expect(getPairing()).toEqual(PAIRING);
    delete code.settings.address;
});

it('keeps the old pairing when a new code does not work, and says why', async () => {
    secrets.saved = 'old';
    code.window.showInputBox.mockResolvedValue(undefined);
    await run('connect');
    expect(pair).not.toHaveBeenCalled();
    code.window.showInputBox.mockResolvedValue('wrong');
    vi.mocked(pair).mockRejectedValue(new Error('Get a new one.'));
    await run('connect');
    expect(code.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('Get a new one.');
    expect(secrets.saved).toBe('old');
});

it.each([
    ['disconnected', () => run('disconnect')],
    ['switched off', () => subscriptions.forEach(each => each.dispose())],
])('does not connect any more when it was %s while VS Code still looked for the key', async (_what, end) => {
    const reading = Promise.withResolvers<string>();
    vi.spyOn(secrets, 'get').mockReturnValueOnce(reading.promise);
    start();
    await end();
    reading.resolve(writeCode(PAIRING));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(follow).not.toHaveBeenCalled();
});
