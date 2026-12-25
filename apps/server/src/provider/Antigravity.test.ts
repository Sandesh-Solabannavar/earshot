import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { afterEach, beforeEach, vi } from 'vitest';
import { copyProgram, fakeProgram, isWindows, writeProgram } from '../../test/programs.ts';
import { makeTakeOver } from '../../test/takeOver.ts';
import { makeAntigravity } from './Antigravity.ts';
import type { ProviderSession } from './Provider.ts';

/** While it is set, a cancel is on its way until it is done. */
let heldCancel: Deferred.Deferred<void> | undefined;
vi.mock('../process/lineProcess.ts', async importOriginal => {
    const original = await importOriginal<typeof import('../process/lineProcess.ts')>();
    const startLineProcess: typeof original.startLineProcess = command =>
        Effect.map(original.startLineProcess(command), child => ({
            ...child,
            write: line =>
                heldCancel && line.includes('session/cancel') ? Effect.andThen(Deferred.await(heldCancel), child.write(line)) : child.write(line),
        }));
    return { ...original, startLineProcess };
});

const FAKE = fakeProgram('fake-agy');
// Only something that never comes takes this long, also on a busy computer.
const LIMIT = '10 seconds';
const { HOME, PATH } = process.env;
const BILLABLE = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_TOKEN'];

let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'agy-test-'));
    mkdirSync(join(folder, 'home', '.gemini'), { recursive: true });
    if (isWindows) mkdirSync(chats(), { recursive: true });
    writeFileSync(marker(), '');
    process.env.HOME = join(folder, 'home');
    for (const name of BILLABLE) process.env[name] = 'secret words';
});
afterEach(() => {
    heldCancel = undefined;
    Object.assign(process.env, { HOME, PATH });
    for (const name of BILLABLE) delete process.env[name];
    // Windows keeps the folder until a program that was just stopped is gone.
    rmSync(folder, { recursive: true, maxRetries: 10 });
});

const dataDir = () => join(folder, 'providers', 'antigravity');
/** What the sandbox gets on Windows. The user signs in one folder above it. */
const privateDir = () => join(dataDir(), 'private');
const geminiDir = () => (isWindows ? join(privateDir(), '.gemini') : dataDir());
const chats = (...path: string[]) => join(geminiDir(), 'antigravity-cli', ...path);
const TOKEN = 'antigravity-oauth-token';
/** Shows that the user has signed in. */
const marker = () => (isWindows ? chats(TOKEN) : join(folder, 'home', '.gemini', 'antigravity-unified-session'));
/** Of the sign-in, beside the chats. */
const KEPT = isWindows ? [TOKEN] : [];
const agy = (command = FAKE, sandbox = false) => makeAntigravity({ command, dataDir: dataDir(), sandbox });
/** The fake behaves differently under another name. */
const named = (name: string) => copyProgram(FAKE, folder, name);
const input = { model: 'gemini-4-hydrogen', effort: 'low', systemPrompt: 'prompt' };
const open = Effect.suspend(() => agy().open(input));
const signedOutMessage = () =>
    isWindows
        ? 'Antigravity is not signed in for this app. Sign in under Settings, Providers.'
        : 'Antigravity is signed out. Run "agy login" in a terminal.';

interface Entry {
    readonly args?: string[];
    readonly env?: string[];
    readonly pid?: number;
    readonly id?: number | string;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
    readonly result?: unknown;
    readonly error?: unknown;
}
const LOG = () => join(geminiDir(), 'fake-log');
const logged = () =>
    readFileSync(LOG(), 'utf8')
        .split('\n')
        // The end of the last line can still be on its way.
        .slice(0, -1)
        .map(line => JSON.parse(line) as Entry);
const paramsOf = (method: string) => logged().flatMap(entry => (entry.method === method ? [entry.params] : []));
const pidOf = () => logged()[0]?.pid ?? 0;
const isRunning = (pid: number) => {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
};

/** Asks in the background. `hasText` returns with the first text. */
const ask = Effect.fnUntraced(function* (session: ProviderSession, text: string) {
    const seen: string[] = [];
    const answer = yield* Effect.forkChild(
        Stream.runForEach(session.ask({ text }), piece => Effect.sync(() => void seen.push(piece))),
        { startImmediately: true }
    );
    const hasText = Effect.gen(function* () {
        while (seen.length === 0) yield* Effect.sleep(5);
    });
    return { seen, answer, hasText };
});
const errorOf = (session: ProviderSession, text: string) => Effect.timeout(Effect.flip(Stream.runDrain(session.ask({ text }))), LIMIT);
const answersNext = Effect.fnUntraced(function* (session: ProviderSession) {
    assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
});

it.live('starts with the private folder and safe flags', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* answersNext(session);

        const [{ args, env = [] } = {}, ...messages] = logged();
        assert.deepStrictEqual(args, [
            'acp',
            '--sandbox',
            '--include-default-customizations=false',
            '--gemini-dir',
            geminiDir(),
            '--disable-telemetry',
        ]);
        assert.notMatch(env.join(), /GEMINI|GOOGLE|ANTIGRAVITY/);
        assert.deepStrictEqual(
            messages.map(({ method }) => method),
            ['initialize', 'session/new', 'session/set_model', 'session/prompt']
        );
        for (const message of messages) assert.propertyVal(message, 'jsonrpc', '2.0');
        assert.notMatch(JSON.stringify(messages), /earshot/i);
        assert.deepNestedInclude(messages[0], {
            'params.protocolVersion': 1,
            'params.clientCapabilities': { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            'params.clientInfo.name': 'desktop-assistant',
        });
        const append = 'prompt\n\nNever use tools. Answer only from this conversation.';
        assert.deepStrictEqual(paramsOf('session/new'), [
            { cwd: isWindows ? join(privateDir(), 'work') : '/work', mcpServers: [], _meta: { antigravity: { systemPrompt: { append } } } },
        ]);
        assert.deepStrictEqual(paramsOf('session/set_model'), [{ sessionId: 'session', modelId: 'gemini-4-hydrogen-low' }]);
        assert.deepStrictEqual(paramsOf('session/prompt'), [{ sessionId: 'session', prompt: [{ type: 'text', text: 'next' }] }]);
    })
);

it.live('sends the image before the text', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* Stream.runDrain(session.ask({ text: 'look', jpeg: new Uint8Array([1, 2, 3]) }));
        assert.deepStrictEqual(paramsOf('session/prompt')[0]?.prompt, [
            { type: 'image', mimeType: 'image/jpeg', data: 'AQID' },
            { type: 'text', text: 'look' },
        ]);
    })
);

it.live('ignores thoughts and shows only the answer', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'hi' })), ['é:', 'hi']);
    })
);

it.live('refuses a permission request and fails with toolAttempt, not an empty answer', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* errorOf(session, 'permission')).kind, 'toolAttempt');
        assert.deepNestedInclude(
            logged().find(({ id }) => id === 'ask'),
            { result: { outcome: { outcome: 'cancelled' } } }
        );
        yield* answersNext(session);

        assert.strictEqual((yield* errorOf(session, 'read a file')).kind, 'toolAttempt');
        assert.nestedPropertyVal(
            logged().findLast(({ id }) => id === 'ask'),
            'error.code',
            -32601
        );
        yield* answersNext(session);
    })
);

it.live.each(['tool_call', 'tool_call_update', 'plan', 'something_new'])('fails with toolAttempt on any update that is not on the list: %s', kind =>
    Effect.gen(function* () {
        const session = yield* open;
        const { seen, answer } = yield* ask(session, `update ${kind}`);
        assert.strictEqual((yield* Effect.timeout(Effect.flip(Fiber.join(answer)), LIMIT)).kind, 'toolAttempt');
        assert.deepStrictEqual(seen, ['before']);
        // On a busy computer it is sent more than once.
        assert.deepInclude(paramsOf('session/cancel'), { sessionId: 'session' });
        yield* answersNext(session);
    })
);

it.live('a cancel that is still on its way when the answer ends does not reach the next question', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const held = yield* Deferred.make<void>();
        heldCancel = held;
        // Ends without the cancel, because the refusal is enough.
        assert.strictEqual((yield* errorOf(session, 'permission')).kind, 'toolAttempt');

        const { answer, hasText } = yield* ask(session, 'slow');
        yield* hasText;
        yield* Deferred.succeed(held, undefined);
        yield* Effect.sleep('100 millis');
        assert.deepStrictEqual(paramsOf('session/cancel'), []);
        assert.isUndefined(answer.pollUnsafe());
        assert.isTrue(yield* session.interrupt);
        yield* Fiber.join(answer);
        yield* answersNext(session);
    })
);

it.live('a quota error becomes usageLimit', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const reports = [
            'quota error',
            'notice Error 429, Message: Come back at 3pm, Status: RESOURCE_EXHAUSTED, Details: [secret words]',
            'notice Error 429, Message: Come back at 3pm, Details: [secret words]',
            'notice RESOURCE_EXHAUSTED (code 429): Come back at 3pm\nsecret words',
            'padded notice Error 429, Message: Come back at 3pm, Status: RESOURCE_EXHAUSTED',
        ];
        for (const text of reports) {
            const { seen, answer } = yield* ask(session, text);
            const { kind, message } = yield* Effect.timeout(Effect.flip(Fiber.join(answer)), LIMIT);
            assert.deepStrictEqual([kind, message], ['usageLimit', 'Antigravity: Come back at 3pm']);
            assert.deepStrictEqual(seen, []);
        }
        const bare = yield* errorOf(session, 'notice RESOURCE_EXHAUSTED secret words');
        assert.deepStrictEqual([bare.kind, bare.message], ['usageLimit', 'Antigravity has reached its usage limit. Try again later.']);
        const alone = yield* errorOf(session, 'bare Individual quota reached. Please upgrade your subscription. Resets in 108h59m48s.');
        assert.deepStrictEqual(
            [alone.kind, alone.message],
            ['usageLimit', 'Antigravity: Individual quota reached. Please upgrade your subscription. Resets in 108h59m48s.']
        );
        const long = yield* errorOf(session, `notice Error 429, Message: ${'long '.repeat(200)}, Status: RESOURCE_EXHAUSTED`);
        assert.isAtMost(long.message.length, 'Antigravity: '.length + 300);
        yield* answersNext(session);
    })
);

it.live('any other failure that agy reports as an answer is an error, but a warning inside an answer is not', () =>
    Effect.gen(function* () {
        const session = yield* open;
        for (const padding of ['', 'padded ']) {
            const { seen, answer } = yield* ask(session, `${padding}notice Error 400, Message: secret words, Status: INVALID_ARGUMENT`);
            const error = yield* Effect.flip(Fiber.join(answer));
            assert.deepStrictEqual([error.kind, error.message], ['failed', 'Antigravity could not answer. Try again.']);
            assert.deepStrictEqual(seen, []);
        }
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'warning' })), 'one\n⚠ Careful\ntwo');
    })
);

it.live('"Authentication required" becomes signedOut', () =>
    Effect.gen(function* () {
        const error = yield* Effect.flip(agy(named('signed-out')).open(input));
        assert.deepStrictEqual([error.kind, error.message], ['signedOut', signedOutMessage()]);

        // During a session it is not final: the user can sign in and go on, on Windows in the next one.
        const session = yield* open;
        const later = yield* errorOf(session, 'signed out');
        const message = isWindows ? signedOutMessage().replace(/\.$/, ', then start a new session.') : signedOutMessage();
        assert.deepStrictEqual([later.kind, later.message], ['failed', message]);
        yield* answersNext(session);
    })
);

it.live('interrupt waits for stopReason cancelled', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { seen, answer, hasText } = yield* ask(session, 'slow');
        yield* hasText;
        assert.isTrue(yield* session.interrupt);
        // Far less than the 50 ms the fake takes to end the answer.
        yield* Effect.sleep(1);
        assert.deepStrictEqual(seen, ['partial', ' late']);
        yield* Fiber.join(answer);
        yield* answersNext(session);
    })
);

it.live('repeats a cancel that agy lost because it had not started on the question', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'lost cancel');
        assert.isTrue(yield* Effect.timeout(session.interrupt, LIMIT));
        yield* Fiber.join(answer);
        const count = paramsOf('session/cancel').length;
        yield* answersNext(session);
        // None is left over that could hit the next answer.
        yield* Effect.sleep(250);
        assert.lengthOf(paramsOf('session/cancel'), count);
    })
);

it.live('interrupt is false when the answer finished by itself or nothing is running', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.isFalse(yield* session.interrupt);
        const { seen, answer, hasText } = yield* ask(session, 'finishing');
        yield* hasText;
        assert.isFalse(yield* session.interrupt);
        yield* Fiber.join(answer);
        assert.deepStrictEqual(seen, ['whole', ' answer']);
        assert.isFalse(yield* session.interrupt);
        // None before the question. After it, a busy computer gets more than one.
        const methods = logged().map(({ method }) => method);
        assert.isAbove(methods.indexOf('session/cancel'), methods.indexOf('session/prompt'));
    })
);

it.live.each(['stop cancelled', 'stop max_tokens', 'stop refusal', 'odd stop'])('an answer that did not end normally is an error: %s', text =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* errorOf(session, text)).kind, 'failed');
        yield* answersNext(session);
    })
);

it.live('output after the end of an answer does not show in the next one', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* Stream.runDrain(session.ask({ text: 'trailing' }));
        yield* Effect.sleep(20);
        yield* answersNext(session);
    })
);

it.live('a refused question can be followed by another', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'refused');
        assert.isFalse(yield* Effect.timeout(session.interrupt, LIMIT));
        const error = yield* Effect.flip(Fiber.join(answer));
        assert.strictEqual(error.kind, 'failed');
        assert.notInclude(error.message, 'secret');
        yield* answersNext(session);
    })
);

it.live('a message with an unexpected shape ends the answer with an error', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* errorOf(session, 'odd')).kind, 'failed');
        yield* answersNext(session);
    })
);

// A Node program cannot close its input on Windows.
it.live.skipIf(isWindows)('a question, cancel or refusal that cannot be written ends the answer, also while the process still runs', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* Stream.runDrain(session.ask({ text: 'deaf later' }));
        assert.strictEqual((yield* errorOf(session, 'hi')).kind, 'stopped');
        assert.isFalse(yield* session.interrupt);
        assert.strictEqual((yield* errorOf(session, 'hi')).kind, 'stopped');

        const other = yield* open;
        const { answer, hasText } = yield* ask(other, 'deaf');
        yield* hasText;
        assert.isFalse(yield* Effect.timeout(other.interrupt, LIMIT));
        assert.strictEqual((yield* Effect.flip(Fiber.join(answer))).kind, 'stopped');

        assert.strictEqual((yield* errorOf(yield* open, 'deaf permission')).kind, 'stopped');
    })
);

it.live('a stopped process fails the running question and every later one', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'crash');
        assert.isFalse(yield* Effect.timeout(session.interrupt, LIMIT));
        for (const error of [yield* Effect.flip(Fiber.join(answer)), yield* errorOf(session, 'hi')]) {
            assert.strictEqual(error.kind, 'stopped');
            assert.notInclude(error.message, 'secret');
        }
        assert.isFalse(yield* session.interrupt);
    })
);

it.live('skips lines that are not messages', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'stray' })), ['before', ' after']);
    })
);

/** Every file below the folder, with its content. */
const contents = (path: string) =>
    readdirSync(path, { recursive: true, withFileTypes: true }).flatMap(entry =>
        entry.isFile() ? [readFileSync(join(entry.parentPath, entry.name), 'utf8')] : []
    );

it.live('deletes saved chats when the session closes and before the next one opens', () =>
    Effect.gen(function* () {
        const provider = agy();
        const scope = yield* Scope.make();
        const session = yield* Scope.provide(provider.open(input), scope);
        yield* Stream.runDrain(session.ask({ text: 'my question' }));
        assert.include(contents(chats()).join(), 'my question');

        // Another session, or a check, does not take the chats of an open one away.
        yield* Effect.scoped(provider.open(input));
        yield* provider.check;
        assert.include(contents(chats()).join(), 'my question');

        yield* Scope.close(scope, Exit.void);
        assert.isFalse(isRunning(pidOf()));
        assert.sameMembers(readdirSync(chats()), ['builtin', 'installation_id', ...KEPT]);
        assert.sameMembers(contents(chats()), ['its own', 'its own', ...KEPT.map(() => '')]);

        // What a crash left behind.
        mkdirSync(chats('conversations'));
        writeFileSync(chats('conversations', 'old.db'), 'my question');
        yield* Effect.scoped(
            Effect.gen(function* () {
                yield* provider.open(input);
                assert.isFalse(existsSync(chats('conversations')));
            })
        );
    })
);

it.live.each([
    ['the chats', () => chats('conversations'), 0o500],
    ['their folder', () => chats(), 0],
    ['everything', () => dataDir(), 0],
] as const)('deletes saved chats also when a program inside has locked %s', ([, path, mode]) =>
    Effect.gen(function* () {
        // The next test does it with the rights of Windows.
        if (isWindows) return;
        const provider = agy();
        const lock = () => {
            mkdirSync(chats('conversations'), { recursive: true });
            writeFileSync(chats('conversations', 'old.db'), 'my question');
            chmodSync(path(), mode);
        };
        lock();
        yield* Effect.scoped(
            Effect.gen(function* () {
                yield* provider.open(input);
                assert.isFalse(existsSync(chats('conversations')));
                lock();
            })
        );
        assert.isFalse(existsSync(chats('conversations')));
        // It starts again after that.
        yield* Effect.scoped(provider.open(input));
    })
);

it.live.skipIf(!isWindows)('on Windows deletes saved chats that a program inside has locked, and keeps the sign-in', () =>
    Effect.gen(function* () {
        mkdirSync(chats('conversations'));
        writeFileSync(chats('conversations', 'old.db'), 'my question');
        spawnSync('icacls', [chats('conversations'), '/inheritance:r', '/deny', '*S-1-1-0:F']);
        yield* Effect.scoped(open);
        assert.isFalse(existsSync(chats('conversations')));
        assert.isTrue(existsSync(marker()));
    })
);

it.live.skipIf(!isWindows)('on Windows takes a new sign-in, once it is complete, and leaves nothing of the old one', () =>
    Effect.gen(function* () {
        writeFileSync(join(privateDir(), 'planted'), '');
        const signIn = join(dataDir(), '.gemini', 'antigravity-cli');
        mkdirSync(signIn, { recursive: true });
        yield* agy().check;
        assert.isTrue(existsSync(join(privateDir(), 'planted')));
        writeFileSync(join(signIn, TOKEN), 'new');
        yield* agy().check;
        assert.strictEqual(readFileSync(marker(), 'utf8'), 'new');
        assert.isFalse(existsSync(join(privateDir(), 'planted')));
        assert.deepStrictEqual(readdirSync(dataDir()), ['private']);
    })
);

it.live.skipIf(!isWindows)('on Windows also knows the sign-in that agy keeps in two files, once both are there', () =>
    Effect.gen(function* () {
        rmSync(marker());
        const signIn = join(dataDir(), '.gemini', 'antigravity-cli');
        mkdirSync(signIn, { recursive: true });
        writeFileSync(join(signIn, `${TOKEN}-unified`), 'new');
        assert.strictEqual((yield* Effect.flip(agy().check)).kind, 'signedOut');
        writeFileSync(join(signIn, `${TOKEN}-unified-session`), '');
        assert.isNotEmpty(yield* agy().check);
        assert.strictEqual(readFileSync(chats(`${TOKEN}-unified`), 'utf8'), 'new');
        yield* Effect.scoped(open);
        assert.isNotEmpty(yield* agy().check);
    })
);

it.live.skipIf(!isWindows)('on Windows signs in with a home folder of its own, in a file', () =>
    Effect.gen(function* () {
        const token = `process.env.USERPROFILE + '/.gemini/antigravity-cli'`;
        const login = `fs.mkdirSync(${token}, { recursive: true }); fs.writeFileSync(${token} + '/${TOKEN}', process.argv[2] + process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE)`;
        // Without node on the PATH, like without the program that opens links.
        const { PATH } = process.env;
        yield* agy(writeProgram(folder, 'login', `if (process.env.PATH !== process.env.USERPROFILE) process.exit(1); ${login}`)).signIn!;
        assert.strictEqual(process.env.PATH, PATH);
        yield* agy().check;
        assert.strictEqual(readFileSync(marker(), 'utf8'), 'logintrue');
    })
);

it.live.skipIf(!isWindows)('on Windows gives the sandbox only its private folder, and says when that cannot start', () =>
    Effect.gen(function* () {
        const { SANDBOX_PROGRAM } = process.env;
        yield* Effect.addFinalizer(() => Effect.sync(() => void Object.assign(process.env, { SANDBOX_PROGRAM })));
        // Stands in for the launcher.
        const log = JSON.stringify(join(folder, 'started'));
        process.env.SANDBOX_PROGRAM = writeProgram(
            folder,
            'launcher',
            `fs.writeFileSync(${log}, JSON.stringify({ args: process.argv.slice(2), env: process.env })); console.error('sandbox: Win32Exception 80004005'); process.exitCode = 125`
        );
        for (const effect of [Effect.asVoid(agy(FAKE, true).check), Effect.asVoid(agy(FAKE, true).open(input))]) {
            assert.strictEqual((yield* Effect.flip(effect)).kind, 'noSandbox');
            const { args, env } = JSON.parse(readFileSync(join(folder, 'started'), 'utf8'));
            assert.deepStrictEqual(args.slice(0, 3), ['run', privateDir(), realpathSync(FAKE)]);
            assert.strictEqual(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
            assert.notInclude(JSON.stringify(env), 'secret words');
        }
    })
);

it.live('never deletes outside its own folder through a link', () =>
    Effect.gen(function* () {
        const outside = join(folder, 'outside');
        mkdirSync(join(outside, 'conversations'), { recursive: true });
        writeFileSync(join(outside, 'conversations', 'precious'), 'keep');
        const isUntouched = () => assert.deepStrictEqual(contents(outside), ['keep']);

        mkdirSync(chats('brain'), { recursive: true });
        symlinkSync(outside, chats('brain', 'link'), 'junction');
        symlinkSync(join(outside, 'conversations'), chats('conversations'), 'junction');
        yield* Effect.scoped(open);
        isUntouched();
        assert.isFalse(existsSync(chats('brain')));

        rmSync(chats(), { recursive: true });
        symlinkSync(outside, chats(), 'junction');
        // On Windows the sign-in is gone with it.
        yield* isWindows ? Effect.flip(Effect.scoped(open)) : Effect.scoped(open);
        isUntouched();
        assert.isUndefined(lstatSync(chats(), { throwIfNoEntry: false }));
    })
);

it.live('closing the scope ends the process', () =>
    Effect.gen(function* () {
        const scope = yield* Scope.make();
        const session = yield* Scope.provide(open, scope);
        assert.isTrue(isRunning(pidOf()));
        const { answer, hasText } = yield* ask(session, 'slow');
        yield* hasText;
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(isRunning(pidOf()));
        assert.strictEqual((yield* Effect.timeout(Effect.flip(Fiber.join(answer)), LIMIT)).kind, 'stopped');
        assert.strictEqual((yield* errorOf(session, 'hi')).kind, 'stopped');
    })
);

it.live('check gives the models and asks nothing', () =>
    Effect.gen(function* () {
        assert.deepStrictEqual(yield* agy().check, [
            { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high'], defaultEffort: 'low' },
            { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: ['medium'], defaultEffort: 'medium' },
            { id: 'gemini-orchestrator', label: 'Orchestrator (Neon)', efforts: [], defaultEffort: null },
        ]);
        assert.deepStrictEqual(
            logged().map(({ args }) => args),
            [['models']]
        );
        assert.notMatch(logged()[0]?.env?.join() ?? '', /GEMINI|GOOGLE|ANTIGRAVITY/);
    })
);

it.live('signed out, not installed and other failures are told apart', () =>
    Effect.gen(function* () {
        const missing = agy('/nonexistent/agy');
        assert.strictEqual((yield* Effect.flip(missing.check)).kind, 'notInstalled');
        assert.strictEqual((yield* Effect.flip(missing.open(input))).kind, 'notInstalled');
        const signedOut = yield* Effect.flip(agy(named('signed-out')).check);
        assert.deepStrictEqual([signedOut.kind, signedOut.message], ['signedOut', signedOutMessage()]);
        assert.strictEqual(agy().signInCommand, isWindows ? null : 'agy login');
        const expect = isWindows
            ? 'Could not check the Antigravity sign-in. Check your internet connection, or try again later.'
            : 'Could not check the Antigravity sign-in. Run "agy models" in a terminal.';
        for (const command of [named('broken'), writeProgram(folder, 'quiet', '')]) {
            const { kind, message } = yield* Effect.flip(agy(command).check);
            assert.deepStrictEqual([kind, message], ['failed', expect]);
        }

        // agy makes this file when the user signs in, and bwrap would refuse to mount a missing one.
        rmSync(marker());
        for (const sandbox of [true, false]) {
            for (const effect of [Effect.asVoid(agy(FAKE, sandbox).check), Effect.asVoid(agy(FAKE, sandbox).open(input))]) {
                const { kind, message } = yield* Effect.flip(effect);
                assert.deepStrictEqual([kind, message], ['signedOut', signedOutMessage()]);
            }
        }
    })
);

it.live('knows how much of the subscription is left, for its own models and for those of others', () =>
    Effect.gen(function* () {
        assert.deepStrictEqual(yield* agy().usage('gemini-4-neon'), { percentLeft: 50, resetsAt: null });
        assert.deepStrictEqual(yield* agy().usage('claude-opus-5-5'), { percentLeft: 0, resetsAt: Date.parse('2100-01-01') });
        // A reset time of 0 means that nobody knows it.
        assert.deepStrictEqual(yield* agy(named('used-up')).usage('gemini-4-neon'), { percentLeft: 0, resetsAt: null });
        const broken = yield* Effect.flip(agy(named('broken')).usage('gemini-4-neon'));
        assert.strictEqual(broken.kind, 'failed');
        assert.notInclude(broken.message, 'secret');
        assert.strictEqual((yield* Effect.flip(agy(named('signed-out')).usage('gemini-4-neon'))).kind, 'signedOut');
    })
);

it.live('names a model that agy does not know', () =>
    Effect.gen(function* () {
        const { kind, message } = yield* Effect.flip(agy().open({ ...input, model: 'unknown', effort: null }));
        assert.deepStrictEqual([kind, message], ['failed', 'Antigravity does not know the model "unknown". Choose another one.']);
    })
);

it.live.each(['offline', 'offline-empty'])('does not blame the model when agy has no models: %s', name =>
    Effect.gen(function* () {
        const { kind, message } = yield* Effect.flip(agy(named(name)).open(input));
        assert.deepStrictEqual(
            [kind, message],
            ['failed', 'Antigravity could not load its models. Check your internet connection, or try again later.']
        );
    })
);

it.live('starts when the list of models has an unknown shape', () => agy(named('odd-models')).open(input));

it.live.each(['refusing', 'dying'])('an agy that cannot start says so without its own words: %s', name =>
    Effect.gen(function* () {
        const error = yield* Effect.timeout(Effect.flip(agy(named(name)).open(input)), '3 seconds');
        assert.strictEqual(error.kind, name === 'dying' ? 'stopped' : 'failed');
        assert.strictEqual(error.message, 'Antigravity could not start. Run "agy" in ' + (isWindows ? 'PowerShell' : 'a terminal') + ' to see why.');
    })
);

it.effect('check ends within 30 seconds, and open can be interrupted while it waits', () =>
    Effect.gen(function* () {
        const silent = agy(named('silent'));
        const checking = yield* Effect.forkChild(Effect.flip(silent.check), { startImmediately: true });
        while (!existsSync(LOG())) yield* Effect.promise(() => new Promise(done => setTimeout(done, 5)));
        yield* TestClock.adjust('30 seconds');
        assert.strictEqual((yield* Fiber.join(checking)).kind, 'failed');

        rmSync(LOG());
        const opening = yield* Effect.forkChild(Effect.scoped(silent.open(input)), { startImmediately: true });
        while (!existsSync(LOG()) || paramsOf('initialize').length === 0) yield* Effect.promise(() => new Promise(done => setTimeout(done, 5)));
        yield* Fiber.interrupt(opening);
        assert.isFalse(isRunning(pidOf()));
    })
);

/** Programs that stand in for the real ones on the PATH. */
const makePrograms = (scripts: Record<string, string>) => {
    const programs = mkdtempSync(join(folder, 'programs-'));
    for (const [name, script] of Object.entries(scripts)) writeFileSync(join(programs, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = programs;
};
const hasFilter = existsSync('/usr/bin/xdg-dbus-proxy');

it.live.skipIf(!hasFilter)('gives the sandbox only its own folder, the program, the sign-in file and the filtered bus', () =>
    Effect.gen(function* () {
        makePrograms({ bwrap: `printf '%s\\n' "$@" > "${folder}/args"\nexit 1`, 'xdg-dbus-proxy': 'exec /usr/bin/xdg-dbus-proxy "$@"' });
        const bus = `/run/user/${userInfo().uid}/bus`;
        const starts = [
            // Nothing of the private folder: chats could be deleted there at the same time.
            { effect: Effect.asVoid(agy(FAKE, true).check), own: [] },
            { effect: Effect.asVoid(agy(FAKE, true).open(input)), own: [`--bind ${dataDir()} /gem`] },
        ];
        for (const { effect, own } of starts) {
            yield* Effect.flip(effect);
            const args = readFileSync(join(folder, 'args'), 'utf8').split('\n');
            const binds = args.flatMap((arg, index) => (/^--.*bind/.test(arg) ? [`${arg} ${args[index + 1]} ${args[index + 2]}`] : []));
            const filtered = binds.find(bind => bind.endsWith(` ${bus}`)) ?? '';
            assert.match(filtered, /^--ro-bind \S+\/keyring-\w+\/bus /);
            assert.sameMembers(
                binds.filter(bind => bind !== '--ro-bind /usr /usr' && !bind.startsWith('--ro-bind-try /etc/')),
                [filtered, ...own, `--ro-bind ${marker()} ${marker()}`, `--ro-bind ${FAKE} ${FAKE}`]
            );
            assert.notMatch(args.join('\n'), /GEMINI_|GOOGLE_|ANTIGRAVITY_|secret words/);
        }
    })
);

it.live.skipIf(isWindows)('tells a missing sandbox from one that cannot start', () =>
    Effect.gen(function* () {
        const errors = Effect.fnUntraced(function* (scripts: Record<string, string>) {
            makePrograms(scripts);
            const provider = agy(FAKE, true);
            return [yield* Effect.flip(provider.check), yield* Effect.flip(provider.open(input))];
        });
        const filter = { 'xdg-dbus-proxy': 'exec /usr/bin/xdg-dbus-proxy "$@"' };
        for (const { kind, message } of yield* errors({ bwrap: 'exit 1' })) {
            assert.strictEqual(kind, 'noSandbox');
            assert.include(message, '"xdg-dbus-proxy"');
        }
        if (!hasFilter) return;
        for (const { kind, message } of yield* errors(filter)) {
            assert.strictEqual(kind, 'noSandbox');
            assert.include(message, '"bubblewrap"');
        }
        for (const { kind, message } of yield* errors({ ...filter, bwrap: 'echo "bwrap: No permissions to create a new namespace" >&2\nexit 1' })) {
            assert.strictEqual(kind, 'noSandbox');
            assert.include(message, 'terminal');
        }
    })
);

// The fake needs node inside the sandbox.
const canRunInside = hasFilter && spawnSync('bwrap', ['--ro-bind', '/', '/', '/usr/bin/node', '--version']).status === 0;

it.live.skipIf(!canRunInside)('in the sandbox agy sees its sign-in, but not the home folder, the session or billable keys', () =>
    Effect.gen(function* () {
        writeFileSync(join(folder, 'home', 'secret.txt'), 'secret words');
        assert.isNotEmpty(yield* agy(FAKE, true).check);
        const session = yield* agy(FAKE, true).open(input);
        const seen = JSON.parse(yield* Stream.mkString(session.ask({ text: 'look around' })));
        assert.deepStrictEqual(seen.home, ['.gemini']);
        assert.deepStrictEqual(seen.gemini, ['antigravity-unified-session']);
        assert.deepStrictEqual(seen.run, ['bus']);
        // They belong to the user, so only the sandbox protects them.
        assert.deepStrictEqual(seen.writable, []);
        assert.deepStrictEqual(seen.program, ['fake-agy.mjs']);
        assert.strictEqual(seen.cwd, '/work');
        assert.notInclude(seen.outer, 'secret words');
        for (const { env } of logged()) {
            if (env) assert.sameMembers(env, ['PATH', 'HOME', 'LANG', 'PWD', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']);
        }
        // Where agy keeps its chats inside is the private folder outside.
        assert.include(contents(chats()).join(), 'look around');
    })
);

it.live.skipIf(!canRunInside)('a program that swaps its private folder for links does not reach their target the next time', () =>
    Effect.gen(function* () {
        const evil = makeTakeOver(folder, '/gem');
        for (let start = 1; start <= 3; start++) {
            // Written anew each time, so that a start without the program shows.
            rmSync(join(dataDir(), 'report'), { force: true });
            yield* Effect.flip(Effect.scoped(agy(evil.command, true).open(input)));
            assert.strictEqual(readFileSync(join(dataDir(), 'report'), 'utf8'), 'seen:\n');
            assert.deepStrictEqual(evil.contents(), ['keep', 'keep']);
        }
    })
);
