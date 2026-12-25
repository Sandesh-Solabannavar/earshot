import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { isAddress, MAX_FILE, type OpenFile, type Pairing, readCode, type TypeResult, writeCode } from '@earshot/contracts/editorLink';
import * as vscode from 'vscode';
import { follow, type Link, pair } from './link.ts';
import { type Change, findChanges, stepsOf } from './steps.ts';

const DEFAULT_SPEED = 15;
/** Where VS Code keeps the pairing, encrypted by the system. */
const SECRET = 'pairing';
const PROBLEMS: Partial<Record<TypeResult, string>> = {
    busy: 'Earshot is still typing. Press Esc to stop it.',
    noFile: 'Open the file that the text belongs in and click where it should go. Then try again.',
    failed: 'This file cannot be changed.',
};

/** Stops the typing that is under way. */
let stop: (() => void) | undefined;

function readDelay() {
    // Settings can be written by hand.
    const speed = Number(vscode.workspace.getConfiguration('earshot').get('lettersPerSecond'));
    return 1000 / (speed >= 1 ? speed : DEFAULT_SPEED);
}

/** With the line ends that Earshot uses. */
const textOf = (document: vscode.TextDocument) => document.getText().replaceAll('\r\n', '\n');
const versionOf = (document: vscode.TextDocument) =>
    createHash('sha256')
        .update(`${document.uri}\n${textOf(document)}`)
        .digest('hex');

/** The open file for the AI, or why there is none. */
export function readOpenFile(): OpenFile | TypeResult {
    if (stop) return 'busy';
    const document = vscode.window.activeTextEditor?.document;
    // What programs print is shown in an editor too.
    if (!document || document.uri.scheme === 'output') return 'noFile';
    const text = textOf(document);
    if (text.length > MAX_FILE) return 'tooLong';
    vscode.window.setStatusBarMessage('$(eye) Earshot gives this file to the AI.', 5000);
    return { name: posix.basename(document.uri.path), text, version: versionOf(document) };
}

/** What turns the file into the text. The line ends at the end of the file stay, because an answer has none there. */
function changesFor(document: vscode.TextDocument, text: string) {
    const before = textOf(document);
    return findChanges(before, text.replace(/\r\n?/g, '\n').replace(/\n+$/, '') + /\n*$/.exec(before)![0]);
}

/**
 * Types until the end, or until the user does anything in the editor: at the cursor of the open file or, with a version, where the file has
 * to change to become the text.
 */
export async function typeIntoFile(text: string, version?: string): Promise<TypeResult> {
    if (stop) return 'busy';
    const editor = vscode.window.activeTextEditor;
    if (!editor) return 'noFile';
    const { document } = editor;
    // The user has worked in it since, or it is another one.
    if (version !== undefined && versionOf(document) !== version) return 'changed';
    const { active } = editor.selection;
    const changes: Change[] = version === undefined ? [{ start: active, end: active, text }] : changesFor(document, text);
    const stopped = new AbortController();
    stop = () => stopped.abort();
    /** What is being done right now. Every other change is one of the user. */
    let own: { readonly range: vscode.Range; readonly text: string } | undefined;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, Number.MAX_SAFE_INTEGER);
    status.text = '$(sparkle) AI is typing. Press Esc to stop.';
    status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    status.command = 'earshot.stopTyping';
    status.show();
    const listeners = [
        status,
        vscode.workspace.onDidChangeTextDocument(({ document: changed, contentChanges }) => {
            // Without changes it was only saved.
            if (changed !== document || contentChanges.length === 0) return;
            const [change] = contentChanges;
            const isOwn =
                contentChanges.length === 1 &&
                own !== undefined &&
                change!.text.replaceAll('\r\n', '\n') === own.text &&
                change!.range.isEqual(own.range);
            if (!isOwn) stop?.();
        }),
        vscode.window.onDidChangeActiveTextEditor(active => {
            if (active !== editor) stop?.();
        }),
        vscode.window.onDidChangeTextEditorSelection(({ textEditor, kind }) => {
            const { Keyboard, Mouse } = vscode.TextEditorSelectionChangeKind;
            if (textEditor === editor && (kind === Keyboard || kind === Mouse)) stop?.();
        }),
    ];
    void vscode.commands.executeCommand('setContext', 'earshot.isTyping', true);
    try {
        const steps = changes.flatMap(change => stepsOf(change).map((step, index) => ({ ...step, isFirst: index === 0 })));
        const delay = readDelay();
        for (const [index, { start, end, text, isFirst }] of steps.entries()) {
            const next = performance.now() + delay;
            const from = new vscode.Position(start.line, start.character);
            const to = new vscode.Position(end.line, end.character);
            // From there the cursor moves along with what is inserted. Nothing that the user had selected is replaced.
            if (isFirst) editor.selection = new vscode.Selection(from, to);
            own = { range: new vscode.Range(from, to), text };
            // Inserted instead of typed, so that no suggestion and no automatic bracket changes it.
            const isDone = await editor
                .edit(builder => (text ? builder.insert(from, text) : builder.delete(new vscode.Range(from, to))), {
                    undoStopBefore: index === 0,
                    undoStopAfter: index === steps.length - 1,
                })
                .then(
                    isDone => isDone,
                    () => false
                );
            own = undefined;
            if (stopped.signal.aborted) return 'stopped';
            if (!isDone) return 'failed';
            editor.revealRange(new vscode.Range(from, from));
            if (index < steps.length - 1)
                await setTimeout(Math.max(0, next - performance.now()), undefined, { signal: stopped.signal }).catch(() => {});
            if (stopped.signal.aborted) return 'stopped';
        }
        return 'done';
    } finally {
        stop = undefined;
        listeners.forEach(listener => void listener.dispose());
        void vscode.commands.executeCommand('setContext', 'earshot.isTyping', false);
    }
}

async function typeClipboard() {
    const text = await vscode.env.clipboard.readText();
    if (!text) return void vscode.window.showWarningMessage('The clipboard is empty. Copy the text first.');
    const result = await typeIntoFile(text);
    if (result === 'stopped') vscode.window.setStatusBarMessage('Typing stopped.', 5000);
    const problem = PROBLEMS[result];
    if (problem) void vscode.window.showWarningMessage(problem);
}

/** Keeps the connection to Earshot for as long as there is a pairing. All windows share the pairing, and each has a connection. */
function startLink({ secrets, subscriptions }: vscode.ExtensionContext) {
    let link: Link | undefined;
    let restarts = 0;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);

    function show(isConnected: boolean) {
        status.text = isConnected ? '$(plug) Earshot' : '$(debug-disconnect) Earshot';
        status.tooltip = isConnected ? 'Connected to Earshot' : 'Earshot is not open or cannot be reached';
        status.show();
    }
    async function restart() {
        const turn = ++restarts;
        const saved = readCode((await secrets.get(SECRET)) ?? '');
        // It was changed or deleted in the meantime.
        if (turn !== restarts) return;
        link?.dispose();
        link = undefined;
        if (!saved) return status.hide();
        show(false);
        const getPairing = (): Pairing => {
            const address = String(vscode.workspace.getConfiguration('earshot').get('address') ?? '').trim();
            return isAddress(address) ? { ...saved, addresses: [address] } : saved;
        };
        const mine = follow(getPairing, {
            isFocused: () => vscode.window.state.focused,
            onChange: isConnected => link === mine && show(isConnected),
            type: typeIntoFile,
            read: readOpenFile,
        });
        link = mine;
    }

    async function connect() {
        const code = await vscode.window.showInputBox({
            title: 'Connect to Earshot',
            prompt: 'Paste the code from the settings of Earshot, under VS Code.',
            password: true,
            ignoreFocusOut: true,
        });
        if (!code) return;
        try {
            await secrets.store(SECRET, writeCode(await pair(code)));
            void vscode.window.showInformationMessage('VS Code is connected to Earshot.');
        } catch (error) {
            void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'VS Code could not save the connection.');
        }
    }

    subscriptions.push(
        status,
        vscode.commands.registerCommand('earshot.connect', connect),
        vscode.commands.registerCommand('earshot.disconnect', () => secrets.delete(SECRET)),
        // Also when another window has changed it.
        secrets.onDidChange(({ key }) => key === SECRET && restart()),
        vscode.window.onDidChangeWindowState(({ focused }) => focused && link?.focus()),
        { dispose: () => (restarts++, link?.dispose()) }
    );
    void restart();
}

export function activate(context: vscode.ExtensionContext) {
    startLink(context);
    context.subscriptions.push(
        vscode.commands.registerCommand('earshot.typeClipboard', typeClipboard),
        vscode.commands.registerCommand('earshot.stopTyping', () => stop?.()),
        { dispose: () => stop?.() }
    );
}
