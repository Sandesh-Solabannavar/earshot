import { setTimeout } from 'node:timers/promises';
import { isAddress, type Pairing, readCode, type TypeResult, writeCode } from '@earshot/contracts/editorLink';
import * as vscode from 'vscode';
import { follow, type Link, pair } from './link.ts';
import { endOf, splitIntoSteps } from './steps.ts';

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

/** Types at the cursor of the open file until the end, or until the user does anything in the editor. */
export async function typeIntoFile(text: string): Promise<TypeResult> {
    if (stop) return 'busy';
    const editor = vscode.window.activeTextEditor;
    if (!editor) return 'noFile';
    const { document } = editor;
    const stopped = new AbortController();
    stop = () => stopped.abort();
    let position = editor.selection.active;
    /** What is being inserted right now. Every other change is one of the user. */
    let own: string | undefined;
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
                change!.text.replaceAll('\r\n', '\n') === own &&
                change!.range.isEqual(new vscode.Range(position, position));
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
        // The cursor moves along with what is inserted, and nothing that was selected is replaced.
        editor.selection = new vscode.Selection(position, position);
        const steps = splitIntoSteps(text);
        const delay = readDelay();
        for (const [index, step] of steps.entries()) {
            const next = performance.now() + delay;
            own = step;
            // Inserted instead of typed, so that no suggestion and no automatic bracket changes it.
            const isInserted = await editor
                .edit(builder => builder.insert(position, step), { undoStopBefore: index === 0, undoStopAfter: index === steps.length - 1 })
                .then(
                    isDone => isDone,
                    () => false
                );
            own = undefined;
            if (stopped.signal.aborted) return 'stopped';
            if (!isInserted) return 'failed';
            const { line, character } = endOf(position, step);
            position = new vscode.Position(line, character);
            editor.revealRange(new vscode.Range(position, position));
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
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);

    function show(isConnected: boolean) {
        status.text = isConnected ? '$(plug) Earshot' : '$(debug-disconnect) Earshot';
        status.tooltip = isConnected ? 'Connected to Earshot' : 'Earshot is not open or cannot be reached';
        status.show();
    }
    async function restart() {
        const saved = readCode((await secrets.get(SECRET)) ?? '');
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
        { dispose: () => link?.dispose() }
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
