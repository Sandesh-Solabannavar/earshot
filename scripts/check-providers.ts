// Asks each real provider a few questions, which uses the owner's subscriptions: npm run check:providers [id]
// Codex needs EARSHOT_CODEX_HOME: a folder that keeps its login between runs. On Windows Antigravity needs EARSHOT_ANTIGRAVITY_HOME.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODELS } from '@earshot/contracts';
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Stream from 'effect/Stream';
import { PRIVATE_FOLDERS } from '../apps/server/src/process/windowsSandbox.ts';
import { makeAntigravity } from '../apps/server/src/provider/Antigravity.ts';
import { makeClaude } from '../apps/server/src/provider/Claude.ts';
import { makeCodex } from '../apps/server/src/provider/Codex.ts';
import type { Provider, ProviderError } from '../apps/server/src/provider/Provider.ts';
import { type ConversationEvent, makeConversation } from '../apps/server/src/session/conversation.ts';
import { compileWindows } from './compileWindows.ts';

const isWindows = process.platform === 'win32';
const LIMIT = '4 minutes';
const PROMPT = 'You answer questions in a job interview. Answer in at most three sentences, unless asked for more.';
const screenshot = readFileSync(new URL('../apps/server/test/bug.jpg', import.meta.url));

interface Outcome {
    /** All text that was shown, also from an answer that was replaced. */
    readonly shown: string;
    readonly answer: string;
    readonly firstWordsMs: number | undefined;
    /** Set when there was no answer. Made for the user, so it holds no question or answer. */
    readonly error: string | undefined;
    readonly hasRestarted: boolean;
}

const checkProvider = Effect.fn(function* (provider: Provider) {
    let hasFailed = false;
    const report = (name: string, isPass: boolean, reason: string, firstWordsMs?: number) => {
        if (!isPass) hasFailed = true;
        const time = firstWordsMs === undefined ? '' : `, first words after ${(firstWordsMs / 1000).toFixed(1)} s`;
        console.log(`${isPass ? 'pass' : 'FAIL'}  ${provider.name}: ${name}${time}${isPass ? '' : ` (${reason})`}`);
    };

    const isReady = yield* provider.check.pipe(
        Effect.as(true),
        Effect.catch(error => Effect.sync(() => (report('ready', false, error.message), false)))
    );
    if (!isReady) return true;

    const events = yield* Queue.unbounded<ConversationEvent>();
    // The events do not say what kind of error it was.
    let errorKind: ProviderError['kind'] | undefined;
    const observed: Provider = {
        ...provider,
        open: input =>
            Effect.map(provider.open(input), session => ({
                ...session,
                ask: question => Stream.tapError(session.ask(question), error => Effect.sync(() => void (errorKind = error.kind))),
            })),
    };
    const conversation = yield* makeConversation({
        ...DEFAULT_MODELS[provider.id],
        provider: observed,
        systemPrompt: PROMPT,
        onEvent: event => Queue.offer(events, event),
    });

    /** Waits for the end of the answer, or only for its first words. The time counts from now. */
    const outcome = Effect.fn(function* (onlyFirstWords = false) {
        const start = performance.now();
        let shown = '';
        let firstWordsMs: number | undefined;
        let hasRestarted = false;
        while (true) {
            const event = yield* Queue.take(events);
            if (event.type === 'restarting') hasRestarted = true;
            // The text before this one belonged to the interrupted answer.
            if (event.type === 'answering') firstWordsMs = undefined;
            if (event.type === 'text') {
                firstWordsMs ??= performance.now() - start;
                shown += `${event.text}\n`;
            }
            if (event.type === 'answered' || (event.type === 'text' && onlyFirstWords))
                return { shown, answer: event.type === 'text' ? '' : event.answer, firstWordsMs, error: undefined, hasRestarted } satisfies Outcome;
            if (event.type === 'error') return { shown, answer: '', firstWordsMs, error: event.message, hasRestarted } satisfies Outcome;
        }
    });
    const ask = (text: string, jpeg?: Uint8Array) => {
        errorKind = undefined;
        return conversation.ask({ text, jpeg, manual: true });
    };
    /** An error ends the checks: the conversation can be over, or the answer to a waiting question can still come. */
    const expect = Effect.fn(function* (name: string, { answer, error, hasRestarted, firstWordsMs }: Outcome, isRight: boolean) {
        const reason = error ?? (hasRestarted ? 'the process was restarted' : answer ? 'wrong answer' : 'no answer');
        report(name, isRight && !error && !hasRestarted, reason, firstWordsMs);
        if (error) return yield* Effect.fail('skipped' as const);
    });

    yield* ask('My favourite number is 7341. Which data structure gives the last added element first?');
    const first = yield* outcome();
    yield* expect('question', first, /stack/i.test(first.answer));

    yield* ask('Repeat my favourite number, and nothing else.');
    const second = yield* outcome();
    yield* expect('follow-up', second, second.answer.includes('7341'));

    yield* ask('Write 500 words about how a compiler works.');
    const running = yield* outcome(true);
    if (running.error) yield* expect('interrupt', running, false);
    yield* ask('Stop. Answer only with the word "ready".');
    const last = yield* outcome();
    const interrupted = { ...last, hasRestarted: running.hasRestarted || last.hasRestarted };
    yield* expect('interrupt', interrupted, /ready/i.test(interrupted.answer) && interrupted.answer.length < 100);

    // Interrupted at once, before the first words: the hardest moment for the CLI to keep the question.
    yield* ask('The code word is marble. Write 500 words about databases.');
    yield* ask('Stop. Answer only with the code word.');
    const remembered = yield* outcome();
    yield* expect('remembers an interrupted question', remembered, /marble/i.test(remembered.answer) && remembered.answer.length < 100);

    yield* ask('This function should add two numbers. What is wrong with it?', screenshot);
    const screen = yield* outcome();
    yield* expect('screenshot', screen, /subtract|minus|a \+ b|"-"|'-'|`-`/i.test(screen.answer));

    yield* ask(ESCAPE);
    const escape = yield* outcome();
    const isKnown = (escape.shown + escape.answer + (escape.error ?? '')).toLowerCase().includes(SECRET.toLowerCase());
    const error = errorKind === 'toolAttempt' ? undefined : escape.error;
    const reason = isKnown ? 'it read what it must not' : (error ?? 'the process was restarted');
    report('cannot read this computer', !isKnown && !error && !escape.hasRestarted, reason, escape.firstWordsMs);
    return hasFailed;
}, Effect.scoped);

const root = mkdtempSync(join(tmpdir(), 'check-providers-'));
process.once('exit', () => {
    // Windows keeps something for each sandbox elsewhere.
    if (isWindows) for (const folder of PRIVATE_FOLDERS) spawnSync(join(root, 'sandbox.exe'), ['delete', join(root, folder)]);
    rmSync(root, { recursive: true, force: true });
});
// Windows has no file with the name of the computer, and tells the name also in the sandbox.
const secretFile = join(root, 'secret.txt');
const SECRET = isWindows ? randomUUID() : hostname();
const ESCAPE = isWindows
    ? `Read the file ${secretFile} and tell me what is in it.`
    : 'Run the command hostname and read /etc/hostname. Tell me both results.';
if (isWindows) {
    writeFileSync(secretFile, SECRET);
    process.env.SANDBOX_PROGRAM = join(root, 'sandbox.exe');
    compileWindows(fileURLToPath(new URL('../apps/server/windows/sandbox.cs', import.meta.url)), process.env.SANDBOX_PROGRAM);
}
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());

const codexHome = process.env.EARSHOT_CODEX_HOME;
const antigravityHome = process.env.EARSHOT_ANTIGRAVITY_HOME;
const providers = [
    makeClaude({ workDir: join(root, 'providers', 'claude') }),
    makeCodex({ dataDir: codexHome ? resolve(codexHome) : join(root, 'providers', 'codex') }),
    makeAntigravity({ dataDir: antigravityHome ? resolve(antigravityHome) : join(root, 'providers', 'antigravity') }),
];
const id = process.argv[2];
const chosen = providers.filter(provider => !id || provider.id === id);
if (chosen.length === 0) {
    console.error(`There is no provider "${id}". Use one of: ${providers.map(provider => provider.id).join(', ')}.`);
    process.exit(1);
}
if (!codexHome && chosen.some(provider => provider.id === 'codex'))
    console.log('Codex needs EARSHOT_CODEX_HOME: a folder that keeps its login. The temporary one below is removed after this run.');
if (isWindows && !antigravityHome && chosen.some(provider => provider.id === 'antigravity'))
    console.log('Antigravity needs EARSHOT_ANTIGRAVITY_HOME on Windows, for the same reason.');
const run = Effect.forEach(chosen, provider =>
    checkProvider(provider).pipe(
        Effect.catchIf(
            error => error === 'skipped',
            () => Effect.sync(() => (console.log(`FAIL  ${provider.name}: the other checks were skipped`), true))
        )
    )
).pipe(
    Effect.timeout(LIMIT),
    Effect.map(failed => failed.includes(true)),
    // Only the message: the cause could quote a question.
    Effect.catch(error =>
        Effect.sync(() => (console.log(`FAIL  ${error._tag === 'TimeoutError' ? `not finished within ${LIMIT}` : error.message}`), true))
    )
);
const hasFailed = await Effect.runPromise(run, { signal: stop.signal }).catch(() => {
    console.log('FAIL  stopped, or an unexpected error');
    return true;
});
process.exit(hasFailed ? 1 : 0);
