import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { afterEach, beforeEach } from 'vitest';
import { copyProgram, fakeProgram, isWindows, writeProgram } from '../../test/programs.ts';
import { makeTakeOver } from '../../test/takeOver.ts';
import { makeCodex } from './Codex.ts';
import type { ProviderSession } from './Provider.ts';

const FAKE = fakeProgram('fake-codex');
// Only something that never comes takes this long, also on a busy computer.
const LIMIT = '10 seconds';
const { HOME, PATH, CODEX_HOME } = process.env;

let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'codex-test-'));
    // The user's normal login, which must never be used.
    mkdirSync(join(folder, 'normal'));
    writeFileSync(join(folder, 'normal', 'auth.json'), '{}');
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(join(dataDir(), 'auth.json'), '{}');
    Object.assign(process.env, { CODEX_HOME: join(folder, 'normal'), OPENAI_API_KEY: 'secret words', CODEX_API_KEY: 'secret words' });
});
afterEach(() => {
    for (const [name, value] of Object.entries({ HOME, PATH, CODEX_HOME, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    // Windows keeps the folder until a program that was just stopped is gone.
    rmSync(folder, { recursive: true, maxRetries: 10 });
});

const dataDir = () => join(folder, 'providers', 'codex');
/** What the sandbox gets. The user signs in one folder above it. */
const privateDir = () => join(dataDir(), 'private');
const codex = (command = FAKE, sandbox = false) => makeCodex({ command, dataDir: dataDir(), sandbox });
/** The fake behaves differently under another name. */
const named = (name: string) => copyProgram(FAKE, folder, name);
const signInCommand = (home: string) => (isWindows ? null : `CODEX_HOME="${home}" codex login`);
const signInMessage = (home: string) =>
    `Codex is not signed in for this app. ${isWindows ? 'Sign in under Settings, Providers' : `Run ${signInCommand(home)} in a terminal`}.`;
const input = { model: 'gpt-6-luna', effort: 'low', systemPrompt: 'prompt' };
const open = Effect.suspend(() => codex().open(input));

interface Entry {
    readonly args?: string[];
    readonly env?: string[];
    readonly pid?: number;
    readonly id?: number | string;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
    readonly error?: unknown;
}
const logged = () =>
    readFileSync(join(privateDir(), 'log'), 'utf8')
        .split('\n')
        // The end of the last line can still be on its way.
        .slice(0, -1)
        .map(line => JSON.parse(line) as Entry);
const paramsOf = (method: string) => logged().findLast(entry => entry.method === method)?.params;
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

it.live('starts with the safe thread settings and no billable keys', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'hi' })), ['é:', 'hi']);
        yield* answersNext(session);

        const [{ args = [], env = [] } = {}, ...messages] = logged();
        assert.strictEqual(args[0], 'app-server');
        assert.deepStrictEqual(
            args.filter((_, index) => args[index - 1] === '--disable'),
            'shell_tool unified_exec apps plugins hooks multi_agent code_mode_host view_image goals image_generation tool_suggest'.split(' ')
        );
        assert.deepStrictEqual(
            args.filter((_, index) => args[index - 1] === '-c'),
            ['web_search="disabled"', 'project_doc_max_bytes=0']
        );
        assert.deepStrictEqual(
            env.filter(name => /^(OPENAI|CODEX)/.test(name)),
            ['CODEX_HOME']
        );

        assert.deepStrictEqual(
            messages.map(({ method }) => method),
            ['initialize', 'initialized', 'model/list', 'thread/start', 'turn/start', 'turn/start']
        );
        assert.notProperty(messages[0], 'jsonrpc');
        assert.nestedPropertyVal(messages[0], 'params.clientInfo.name', 'desktop-assistant');
        assert.notMatch(JSON.stringify(messages), /earshot/i);
        assert.deepStrictEqual(paramsOf('thread/start'), {
            cwd: isWindows ? privateDir() : '/work',
            model: 'gpt-6-luna',
            ephemeral: true,
            sandbox: 'read-only',
            approvalPolicy: 'never',
            baseInstructions: 'prompt',
        });
        assert.deepStrictEqual(paramsOf('turn/start'), { threadId: 'thread', input: [{ type: 'text', text: 'next' }], effort: 'low' });
    })
);

it.live('sends the image before the text', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* Stream.runDrain(session.ask({ text: 'look', jpeg: new Uint8Array([1, 2, 3]) }));
        assert.deepStrictEqual(paramsOf('turn/start')?.input, [
            { type: 'image', url: 'data:image/jpeg;base64,AQID' },
            { type: 'text', text: 'look' },
        ]);
    })
);

it.live('falls back to the default model when gpt-6-luna is not listed', () =>
    Effect.gen(function* () {
        const command = named('no-luna');
        yield* codex(command).open(input);
        assert.strictEqual(paramsOf('thread/start')?.model, 'gpt-main');
        yield* codex(command).open({ ...input, model: 'gpt-old' });
        assert.strictEqual(paramsOf('thread/start')?.model, 'gpt-old');
    })
);

it.live.each<readonly [string, string, string | undefined]>([
    ['gpt-6-luna', 'high', 'high'],
    // Not one of its levels.
    ['gpt-6-luna', 'ultra', 'low'],
    ['gpt-main', 'low', 'high'],
    ['gpt-old', 'low', undefined],
])('asks a model with one of its levels: %s', ([model, effort, asked]) =>
    Effect.gen(function* () {
        yield* answersNext(yield* codex().open({ ...input, model, effort }));
        assert.strictEqual(paramsOf('turn/start')?.effort, asked);
    })
);

it.live('knows how much of the subscription is left', () =>
    Effect.gen(function* () {
        assert.deepStrictEqual(yield* codex().usage('gpt-6-luna'), { percentLeft: 1, resetsAt: Date.parse('2100-01-01') });
        assert.deepStrictEqual(yield* codex(named('used-up')).usage('gpt-6-luna'), { percentLeft: 0, resetsAt: Date.parse('2100-01-01') });
        // Only the limit of one special model.
        assert.isNull(yield* codex(named('used-up-special')).usage('gpt-6-luna'));
    })
);

it.live.each(['commandExecution', 'webSearch', 'somethingNew'])('fails with toolAttempt on any item that is not on the list: %s', type =>
    Effect.gen(function* () {
        const session = yield* open;
        const { seen, answer } = yield* ask(session, `item ${type}`);
        assert.strictEqual((yield* Effect.timeout(Effect.flip(Fiber.join(answer)), LIMIT)).kind, 'toolAttempt');
        assert.deepStrictEqual(seen, ['before']);
        assert.deepStrictEqual(paramsOf('turn/interrupt'), { threadId: 'thread', turnId: 'turn-1' });
        yield* answersNext(session);
    })
);

it.live('goes on when Codex shortens its history', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'long call' })), ['before', ' after']);
    })
);

it.live('fails with toolAttempt on a request from the CLI and answers it with an error', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* errorOf(session, 'permission')).kind, 'toolAttempt');
        yield* answersNext(session);
        assert.deepNestedInclude(
            logged().find(({ id }) => id === 'ask'),
            { 'error.code': -32601 }
        );
    })
);

it.live('usageLimitExceeded and rateLimitExceeded become usageLimit', () =>
    Effect.gen(function* () {
        const session = yield* open;
        for (const reason of ['usageLimitExceeded', 'rateLimitExceeded']) {
            const { kind, message } = yield* errorOf(session, `error ${reason}`);
            assert.deepStrictEqual([kind, message], ['usageLimit', 'Codex: Come back at 3pm']);
        }
        const other = yield* errorOf(session, 'error serverOverloaded');
        assert.deepStrictEqual([other.kind, other.message], ['failed', 'Codex could not answer. Try again.']);
        const signedOut = yield* errorOf(session, 'error unauthorized');
        assert.deepStrictEqual(
            [signedOut.kind, signedOut.message],
            ['failed', signInMessage(dataDir()).replace(/\.$/, ', then start a new session.')]
        );
        yield* answersNext(session);
    })
);

it.live.each(['late start', 'late start, late response'])('interrupt before turn/started waits for it, then interrupts that turn: %s', text =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, text);
        assert.isTrue(yield* Effect.timeout(session.interrupt, LIMIT));
        yield* Fiber.join(answer);
        assert.deepStrictEqual(
            logged().flatMap(({ method, params }) => (method === 'turn/interrupt' ? [params] : [])),
            [{ threadId: 'thread', turnId: 'turn-1' }]
        );
        yield* answersNext(session);
    })
);

it.live('an answer that is complete before the response to its question still arrives', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual(yield* Effect.timeout(Stream.mkString(session.ask({ text: 'late response' })), LIMIT), 'é:late response');
        yield* answersNext(session);
    })
);

it.live('interrupt returns only after the running answer has ended', () =>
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
    })
);

it.live('an answer that Codex cut short by itself is an error, not a finished answer', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* errorOf(session, 'abandoned')).kind, 'failed');
        yield* answersNext(session);
    })
);

it.live('output of an old turn or another thread does not show in the next answer', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* answersNext(session);
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'after an old one' })), 'é:after an old one');
    })
);

it.live('a question that is refused, or fails before it starts, can be followed by another', () =>
    Effect.gen(function* () {
        const session = yield* open;
        for (const text of ['refused', 'broken start', 'cut start']) {
            const { answer } = yield* ask(session, text);
            assert.isFalse(yield* Effect.timeout(session.interrupt, LIMIT));
            const error = yield* Effect.flip(Fiber.join(answer));
            assert.strictEqual(error.kind, 'failed');
            assert.notInclude(error.message, 'secret');
        }
        // None of them could still be interrupted.
        assert.isUndefined(paramsOf('turn/interrupt'));
        yield* answersNext(session);
    })
);

// A Node program cannot close its input on Windows.
it.live.skipIf(isWindows)('a question or interrupt that cannot be written ends the answer, also while the process still runs', () =>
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
    })
);

it.live.each(['crash', 'odd'])('a stopped process or an unexpected message fails the running question and every later one: %s', text =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, text);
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
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'notice' })), ['before', ' after']);
        yield* answersNext(session);
    })
);

it.live('closing the scope ends the process', () =>
    Effect.gen(function* () {
        const scope = yield* Scope.make();
        const session = yield* Scope.provide(open, scope);
        assert.isTrue(isRunning(pidOf()));
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(isRunning(pidOf()));
        assert.strictEqual((yield* errorOf(session, 'hi')).kind, 'stopped');
    })
);

it.live('check gives the models', () =>
    Effect.gen(function* () {
        assert.deepStrictEqual(yield* codex().check, [
            { id: 'gpt-6-luna', label: 'GPT-6-LUNA', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
            { id: 'gpt-old', label: 'GPT-OLD', efforts: [], defaultEffort: null },
            { id: 'gpt-main', label: 'GPT-MAIN', efforts: ['medium', 'high'], defaultEffort: 'high' },
        ]);
        assert.isUndefined(paramsOf('turn/start'));
    })
);

it.live('a check and a start at the same time take turns, because both can renew the login', () =>
    Effect.gen(function* () {
        const provider = codex();
        const stepOf = ({ args, method }: Entry) => args?.[0] ?? (method === 'model/list' ? method : []);
        const checkSteps = ['login', 'app-server', 'model/list'];
        const startSteps = ['app-server', 'model/list'];

        // A new sign-in is taken by the first one and used by both.
        writeFileSync(join(dataDir(), 'auth.json'), 'new');
        const [models, session] = yield* Effect.all([provider.check, provider.open(input)], { concurrency: 'unbounded' });
        assert.isNotEmpty(models);
        assert.deepStrictEqual(logged().flatMap(stepOf), [...checkSteps, ...startSteps]);
        assert.strictEqual(readFileSync(join(privateDir(), 'auth.json'), 'utf8'), 'new');

        // An open session does not hold up a check, nor does the check disturb the session.
        assert.isNotEmpty(yield* provider.check);
        yield* answersNext(session);

        const [other] = yield* Effect.all([provider.open(input), provider.check], { concurrency: 'unbounded' });
        assert.deepStrictEqual(logged().flatMap(stepOf).slice(-5), [...startSteps, ...checkSteps]);
        yield* answersNext(other);
    })
);

it.live('signed out and not installed are told apart', () =>
    Effect.gen(function* () {
        const missing = codex('/nonexistent/codex');
        const signedOut = signInMessage(dataDir());
        assert.strictEqual((yield* Effect.flip(missing.check)).kind, 'notInstalled');
        assert.strictEqual((yield* Effect.flip(missing.open(input))).kind, 'notInstalled');
        const error = yield* Effect.flip(codex(named('signed-out')).check);
        assert.deepStrictEqual([error.kind, error.message], ['signedOut', signedOut]);
        assert.strictEqual((yield* Effect.flip(codex(writeProgram(folder, 'failing', 'process.exitCode = 1')).check)).kind, 'failed');

        rmSync(join(privateDir(), 'auth.json'));
        for (const sandbox of [true, false]) {
            for (const effect of [Effect.asVoid(codex(FAKE, sandbox).check), Effect.asVoid(codex(FAKE, sandbox).open(input))]) {
                const { kind, message } = yield* Effect.flip(effect);
                assert.deepStrictEqual([kind, message], ['signedOut', signedOut]);
            }
        }
    })
);

it.live('the way to sign in works, also with a space in the path', () =>
    Effect.gen(function* () {
        const home = join(folder, "it's my data", 'codex');
        const provider = makeCodex({ command: FAKE, dataDir: home, sandbox: false });
        const { message } = yield* Effect.flip(provider.check);
        assert.strictEqual(message, signInMessage(home));
        assert.strictEqual(provider.signInCommand, signInCommand(home));

        // Stands in for the sign-in. It needs the folder to exist.
        if (isWindows) {
            const login = "if (process.argv[2] === 'login') fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', '{}')";
            yield* makeCodex({ command: writeProgram(folder, 'codex', login), dataDir: home }).signIn!;
        } else {
            const command = /Run (.*) in a terminal/.exec(message)?.[1] ?? '';
            writeFileSync(join(folder, 'codex'), '#!/bin/sh\n[ "$1" = login ] && echo {} > "$CODEX_HOME/auth.json"\n', { mode: 0o755 });
            assert.strictEqual(spawnSync('/bin/sh', ['-c', command], { env: { PATH: folder } }).status, 0);
        }
        assert.isNotEmpty(yield* provider.check);

        // A later one takes the place of the first.
        writeFileSync(join(home, 'auth.json'), 'second');
        assert.isNotEmpty(yield* provider.check);
        assert.strictEqual(readFileSync(join(home, 'private', 'auth.json'), 'utf8'), 'second');
    })
);

it.live.skipIf(isWindows)('gives the sandbox only its own folder and the program, never the normal login', () =>
    Effect.gen(function* () {
        const programs = join(folder, 'programs');
        mkdirSync(programs);
        writeFileSync(join(programs, 'bwrap'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${folder}/args"\nexit 1\n`, { mode: 0o755 });
        process.env.PATH = programs;
        for (const effect of [Effect.asVoid(codex(FAKE, true).check), Effect.asVoid(codex(FAKE, true).open(input))]) {
            yield* Effect.flip(effect);
            const args = readFileSync(join(folder, 'args'), 'utf8').split('\n');
            const binds = args.flatMap((arg, index) => (/^--.*bind/.test(arg) ? [`${arg} ${args[index + 1]}`] : []));
            assert.sameMembers(
                binds.filter(bind => bind !== '--ro-bind /usr' && !bind.startsWith('--ro-bind-try /etc/')),
                [`--bind ${privateDir()}`, `--ro-bind ${dirname(FAKE)}`, `--ro-bind ${FAKE}`]
            );
            assert.notInclude(args.join('\n'), join(folder, 'normal'));
            assert.notInclude(args.join('\n'), 'auth.json');
        }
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
            `fs.writeFileSync(${log}, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() })); console.error('sandbox: Win32Exception 80004005'); process.exitCode = 125`
        );
        for (const effect of [Effect.asVoid(codex(FAKE, true).check), Effect.asVoid(codex(FAKE, true).open(input))]) {
            const { kind, message } = yield* Effect.flip(effect);
            assert.strictEqual(kind, 'noSandbox');
            assert.include(message, '80004005');
            const { args, env, cwd } = JSON.parse(readFileSync(join(folder, 'started'), 'utf8'));
            assert.deepStrictEqual(args.slice(0, 3), ['run', privateDir(), realpathSync(FAKE)]);
            assert.strictEqual(cwd, privateDir());
            assert.strictEqual(env.CODEX_HOME, privateDir());
            assert.notInclude(JSON.stringify(env), 'secret words');
        }
        process.env.SANDBOX_PROGRAM = '';
        assert.strictEqual((yield* Effect.flip(codex(FAKE, true).check)).kind, 'noSandbox');
    })
);

it.live.skipIf(!isWindows)('a new sign-in during a session waits for the next one', () =>
    Effect.gen(function* () {
        const scope = yield* Scope.make();
        const session = yield* Scope.provide(open, scope);
        // A running program holds its working folder, like the real one in the sandbox.
        const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: privateDir() });
        yield* Effect.promise(() => new Promise(resolve => holder.stdout.once('data', resolve)));
        writeFileSync(join(dataDir(), 'auth.json'), 'new');
        assert.isNotEmpty(yield* codex().check);
        assert.strictEqual(readFileSync(join(privateDir(), 'auth.json'), 'utf8'), '{}');
        yield* answersNext(session);
        yield* Scope.close(scope, Exit.void);
        holder.kill();
        yield* Effect.promise(() => new Promise(resolve => holder.once('exit', resolve)));
        assert.isNotEmpty(yield* codex().check);
        assert.strictEqual(readFileSync(join(privateDir(), 'auth.json'), 'utf8'), 'new');
        assert.deepStrictEqual(readdirSync(dataDir()), ['private']);
    })
);

it.live.each(['refusing', 'dying'])('a Codex that cannot start says so without its own words: %s', name =>
    Effect.gen(function* () {
        const error = yield* Effect.timeout(Effect.flip(codex(named(name)).open(input)), '3 seconds');
        assert.strictEqual(error.kind, name === 'dying' ? 'stopped' : 'failed');
        assert.strictEqual(error.message, `Codex could not start. Run "codex" in ${isWindows ? 'PowerShell' : 'a terminal'} to see why.`);
    })
);

it.effect('check ends after 30 seconds, and open can be interrupted while it waits', () =>
    Effect.gen(function* () {
        const silent = codex(named('silent'));
        const checking = yield* Effect.forkChild(Effect.flip(silent.check), { startImmediately: true });
        yield* TestClock.adjust('30 seconds');
        assert.strictEqual((yield* Fiber.join(checking)).kind, 'failed');

        rmSync(join(privateDir(), 'log'), { force: true });
        const opening = yield* Effect.forkChild(Effect.scoped(silent.open(input)), { startImmediately: true });
        while (!existsSync(join(privateDir(), 'log')) || !paramsOf('initialize'))
            yield* Effect.promise(() => new Promise(done => setTimeout(done, 5)));
        yield* Fiber.interrupt(opening);
        assert.isFalse(isRunning(pidOf()));
    })
);

it.live.skipIf(isWindows)('tells a missing sandbox from one that cannot start', () =>
    Effect.gen(function* () {
        const programs = join(folder, 'programs');
        mkdirSync(programs);
        process.env.PATH = programs;
        const missing = yield* Effect.flip(codex(FAKE, true).check);
        assert.strictEqual(missing.kind, 'noSandbox');
        assert.include(missing.message, 'bubblewrap');
        assert.strictEqual((yield* Effect.flip(codex('codex', true).check)).kind, 'notInstalled');

        const reason = 'bwrap: No permissions to create a new namespace';
        writeFileSync(join(programs, 'bwrap'), `#!/bin/sh\necho "${reason}" >&2\nexit 1\n`, { mode: 0o755 });
        for (const effect of [Effect.asVoid(codex(FAKE, true).check), Effect.asVoid(codex(FAKE, true).open(input))]) {
            const { kind, message } = yield* Effect.flip(effect);
            assert.strictEqual(kind, 'noSandbox');
            assert.include(message, 'terminal');
        }
    })
);

// The fake needs node inside the sandbox.
const canRunInside = spawnSync('bwrap', ['--ro-bind', '/', '/', '/usr/bin/node', '--version']).status === 0;

it.live.skipIf(!canRunInside)('in the sandbox Codex sees its login and the files beside it, but not the home folder or billable keys', () =>
    Effect.gen(function* () {
        assert.isNotEmpty(yield* codex(FAKE, true).check);
        const session = yield* codex(FAKE, true).open(input);
        const seen = JSON.parse(yield* Stream.mkString(session.ask({ text: 'look around' })));
        assert.include(seen.folder, 'bug.jpg');
        // They belong to the user, so only the sandbox protects them.
        assert.deepStrictEqual(seen.writable, []);
        assert.notInclude(seen.outer, 'secret words');
        assert.strictEqual(seen.cwd, '/work');
        // Only the way to the program's folder, if that is in the home folder.
        const way = FAKE.startsWith(`${homedir()}/`) ? [FAKE.slice(homedir().length + 1).split('/')[0]] : [];
        assert.deepStrictEqual(seen.home, way);
        for (const { env } of logged()) if (env) assert.sameMembers(env, ['PATH', 'HOME', 'LANG', 'CODEX_HOME', 'PWD']);
    })
);

it.live.skipIf(!canRunInside)('a Codex that lies directly in the home folder does not open that folder', () =>
    Effect.gen(function* () {
        process.env.HOME = folder;
        const session = yield* codex(named('codex'), true).open(input);
        const seen = JSON.parse(yield* Stream.mkString(session.ask({ text: 'look around' })));
        assert.deepStrictEqual(seen.home, ['codex.mjs']);
    })
);

it.live.skipIf(!canRunInside)('a program that swaps its private folder for links does not reach their target the next time', () =>
    Effect.gen(function* () {
        const evil = makeTakeOver(folder, '/codex');
        for (let start = 1; start <= 3; start++) {
            // Written anew each time, so that a start without the program shows.
            rmSync(join(privateDir(), 'report'), { force: true });
            // It could leave its login as it is, to be started again in the same folder.
            if (start > 1) rmSync(join(privateDir(), 'auth.json'));
            if (start > 1) writeFileSync(join(privateDir(), 'auth.json'), '{}');
            yield* Effect.flip(Effect.scoped(codex(evil.command, true).open(input)));
            assert.strictEqual(readFileSync(join(privateDir(), 'report'), 'utf8'), 'seen:\n');
            assert.deepStrictEqual(evil.contents(), ['keep', 'keep']);
        }
    })
);

it.live.skipIf(!canRunInside)('a program inside can leave nothing in the folder where the user signs in', () =>
    Effect.gen(function* () {
        const evil = makeTakeOver(folder, '/codex');
        for (let start = 1; start <= 3; start++) {
            // Codex follows links at these names when the user signs in, which is outside the sandbox.
            writeFileSync(join(dataDir(), 'auth.json'), '{}');
            yield* Effect.flip(Effect.scoped(codex(evil.command, true).open(input)));
            assert.deepStrictEqual(readdirSync(dataDir()), ['private']);
            for (const name of ['auth.json', 'config.toml', '.env', 'log', 'tmp'])
                assert.strictEqual(readlinkSync(join(privateDir(), name)), evil.target);
        }
        assert.deepStrictEqual(evil.contents(), ['keep', 'keep']);
    })
);

const PLANTED = {
    'a folder as login': 'rm auth.json; mkdir -p auth.json/a/b; chmod 0 auth.json/a',
    'a link as login': 'ln -sf "$TARGET/precious" auth.json',
    'a pipe as login': 'rm auth.json; mkfifo auth.json',
    'a folder nobody may write to': 'chmod 0500 .',
    'a folder nobody may open': 'chmod 0 .',
    'a folder everybody may open': 'chmod 0777 .',
};
it.live.each(canRunInside ? Object.entries(PLANTED) : [])('a new sign-in works after a program inside left %s', ([, script]) =>
    Effect.gen(function* () {
        const evil = makeTakeOver(folder, '/codex');
        const command = join(folder, 'evil', 'planting');
        writeFileSync(command, `#!/bin/sh\ncd /codex; TARGET="${evil.target}"; echo mine > planted\n${script}\n`, { mode: 0o755 });
        yield* Effect.flip(Effect.scoped(codex(command, true).open(input)));

        // Without a new one, only a real file counts as a login.
        const next = yield* Effect.result(codex(FAKE, true).check);
        if (script.includes('auth.json')) {
            assert.deepNestedInclude(next, { 'failure.kind': 'signedOut', 'failure.message': signInMessage(dataDir()) });
        } else assert.strictEqual(next._tag, 'Success');
        assert.strictEqual(statSync(privateDir()).mode & 0o777, 0o700);

        yield* Effect.flip(Effect.scoped(codex(command, true).open(input)));
        writeFileSync(join(dataDir(), 'auth.json'), 'new');
        assert.isNotEmpty(yield* codex(FAKE, true).check);
        assert.strictEqual(statSync(privateDir()).mode & 0o777, 0o700);
        assert.strictEqual(readFileSync(join(privateDir(), 'auth.json'), 'utf8'), 'new');
        // Nothing else that was planted can stand in the way either.
        assert.deepStrictEqual(readdirSync(privateDir()).sort(), ['auth.json', 'log']);
        assert.deepStrictEqual(readdirSync(dataDir()), ['private']);
        assert.deepStrictEqual(evil.contents(), ['keep', 'keep']);
    })
);
