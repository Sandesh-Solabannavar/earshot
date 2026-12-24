import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import { afterEach, beforeEach } from 'vitest';
import { copyProgram, fakeProgram, isWindows, writeProgram } from '../../test/programs.ts';
import { claudeEnvironment } from '../process/environment.ts';
import { makeClaude } from './Claude.ts';
import type { ProviderSession } from './Provider.ts';

const FAKE = fakeProgram('fake-claude');

let folder = '';
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'claude-test-'));
    process.env.FAKE_LOG = join(folder, 'log');
});
afterEach(() => {
    delete process.env.FAKE_LOG;
    // Windows keeps the folder until a program that was just stopped is gone.
    rmSync(folder, { recursive: true, maxRetries: 10 });
});

const claude = (command = FAKE) => makeClaude({ command, workDir: join(folder, 'providers', 'claude') });
const open = Effect.suspend(() => claude().open({ model: 'sonnet', effort: 'high', systemPrompt: 'prompt' }));
const started = () => JSON.parse(readFileSync(join(folder, 'log'), 'utf8')) as { args: string[]; env: string[]; pid: number };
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

it.live('streams an answer, even when output is split inside a character', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'hi' })), ['é:', 'hi']);
        assert.deepStrictEqual(yield* Stream.runCollect(session.ask({ text: 'again' })), ['é:', 'again']);
    })
);

it.live('sends a screenshot before its text', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const answer = yield* Stream.mkString(session.ask({ text: 'look', jpeg: new Uint8Array([1, 2, 3]) }));
        assert.strictEqual(answer, 'é:<image image/jpeg AQID>|look');
    })
);

it.live('reports a plan limit and other errors, and answers the next question', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const errorOf = (text: string) => Effect.map(Effect.flip(Stream.runDrain(session.ask({ text }))), ({ kind, message }) => [kind, message]);
        assert.deepStrictEqual(yield* errorOf('limit'), ['usageLimit', 'Claude: You have hit your limit']);
        assert.deepStrictEqual(yield* errorOf('429'), ['usageLimit', 'Claude: Try again at 3pm']);
        assert.deepStrictEqual(yield* errorOf('overloaded'), ['failed', 'Claude: API Error: overloaded']);
        assert.deepStrictEqual(yield* errorOf('internal'), ['failed', 'Claude could not answer. Try again.']);
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'hi' })), 'é:hi');
    })
);

it.live('starts without tools, settings, saved sessions or billable keys', () =>
    Effect.gen(function* () {
        Object.assign(process.env, { ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_USE_BEDROCK: '1' });
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                delete process.env.ANTHROPIC_API_KEY;
                delete process.env.CLAUDE_CODE_USE_BEDROCK;
            })
        );
        yield* Stream.runDrain((yield* open).ask({ text: 'hi' }));
        const { args, env } = started();
        const after = (flag: string) => args[args.indexOf(flag) + 1];
        assert.strictEqual(after('--tools'), '');
        assert.strictEqual(after('--setting-sources'), '');
        assert.strictEqual(after('--effort'), 'high');
        assert.strictEqual(after('--model'), 'sonnet');
        if (!isWindows) assert.strictEqual(after('--system-prompt'), 'prompt');
        for (const flag of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.include(args, flag);
        assert.deepStrictEqual(
            env.filter(key => /^(ANTHROPIC|CLAUDE)/.test(key) && key !== 'CLAUDE_CONFIG_DIR'),
            []
        );
    })
);

it.live.skipIf(!isWindows)('gives a prompt that is too long for the command line in a file, for as long as the session is open', () =>
    Effect.gen(function* () {
        mkdirSync(join(folder, 'providers', 'claude'), { recursive: true });
        writeFileSync(join(folder, 'providers', 'claude', 'prompt-of-a-killed-server.txt'), 'old');
        const systemPrompt = '"é" & %PATH%\n'.repeat(5000);
        const file = yield* Effect.scoped(
            Effect.gen(function* () {
                yield* claude().open({ model: 'sonnet', effort: 'high', systemPrompt });
                while (!existsSync(join(folder, 'log')) || !readFileSync(join(folder, 'log'), 'utf8').endsWith('\n')) yield* Effect.sleep(5);
                const { args } = started();
                const path = args[args.indexOf('--system-prompt-file') + 1] ?? '';
                assert.strictEqual(readFileSync(path, 'utf8'), systemPrompt);
                return path;
            })
        );
        assert.isFalse(existsSync(file));
        assert.deepStrictEqual(readdirSync(join(folder, 'providers', 'claude')), []);
    })
);

it('keeps the account folder but drops everything else that could bill or switch an account', () => {
    const billing = { OPENAI_API_KEY: 'x', CODEX_HOME: 'x', GEMINI_API_KEY: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'x' };
    const env = { PATH: 'p', CLAUDE_CONFIG_DIR: 'd', CLAUDECODE: '1', ANTHROPIC_AUTH_TOKEN: 'x', ...billing, EMPTY: undefined };
    assert.deepStrictEqual(claudeEnvironment(env), { PATH: 'p', CLAUDE_CONFIG_DIR: 'd' });
});

it.live('check gives the models, or explains a missing or signed-out CLI', () =>
    Effect.gen(function* () {
        assert.deepStrictEqual(yield* claude().check, [
            { id: 'claude-opus-5-6', label: 'Opus 5.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
            { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [], defaultEffort: null },
        ]);
        assert.deepStrictEqual(
            (yield* claude(copyProgram(FAKE, folder, 'old-version')).check).map(({ id }) => id),
            ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5']
        );
        assert.strictEqual((yield* Effect.flip(claude('/nonexistent/claude').check)).kind, 'notInstalled');

        const error = yield* Effect.flip(claude(copyProgram(FAKE, folder, 'signed-out')).check);
        assert.strictEqual(error.kind, 'signedOut');
        assert.strictEqual(error.message, 'Claude is signed out. Run "claude auth login" in ' + (isWindows ? 'PowerShell.' : 'a terminal.'));
        assert.strictEqual(claude().signInCommand, 'claude auth login');

        assert.strictEqual((yield* Effect.flip(claude(writeProgram(folder, 'silent', '')).check)).kind, 'failed');
    })
);

it.live('knows how much of the subscription is left, also for one kind of model', () =>
    Effect.gen(function* () {
        const usedUp = claude(copyProgram(FAKE, folder, 'used-up'));
        // Both limits have to be over.
        assert.deepStrictEqual(yield* usedUp.usage('claude-haiku-5-5'), { percentLeft: 0, resetsAt: Date.parse('2100-01-02') });
        assert.deepStrictEqual(yield* claude().usage('claude-opus-5-6'), { percentLeft: 0, resetsAt: null });
        assert.deepStrictEqual(yield* claude().usage('claude-sonnet-5-6'), { percentLeft: 62, resetsAt: Date.parse('2100-01-01') });
        // The end of the full week has passed, and nobody knows the other limit.
        assert.isNull(yield* claude().usage('claude-haiku-5-5'));
        assert.strictEqual((yield* Effect.flip(claude(copyProgram(FAKE, folder, 'old-version')).usage('opus'))).kind, 'stopped');
    })
);

it.live('leaves the level out for a model without one', () =>
    Effect.gen(function* () {
        yield* Stream.runDrain((yield* claude().open({ model: 'claude-haiku-4-5', effort: null, systemPrompt: 'prompt' })).ask({ text: 'hi' }));
        assert.notInclude(started().args, '--effort');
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
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
    })
);

it.live('an interrupt right after the question ends the answer too', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'slow');
        assert.isTrue(yield* session.interrupt);
        yield* Fiber.join(answer);
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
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

it.live('any tool_use block fails with toolAttempt', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { seen, answer } = yield* ask(session, 'tool');
        assert.strictEqual((yield* Effect.flip(Fiber.join(answer))).kind, 'toolAttempt');
        assert.deepStrictEqual(seen, []);
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
    })
);

it.live.each(['permission', 'whole message'])('a tool that shows in another way fails with toolAttempt too: %s', text =>
    Effect.gen(function* () {
        const session = yield* open;
        const error = yield* Effect.timeout(Effect.flip(Stream.runDrain(session.ask({ text }))), '10 seconds');
        assert.strictEqual(error.kind, 'toolAttempt');
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
    })
);

it.live('an error before the interrupt was sent is not an answer that was cut short', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'broken start');
        assert.isFalse(yield* session.interrupt);
        assert.strictEqual((yield* Effect.flip(Fiber.join(answer))).kind, 'failed');
    })
);

// A Node program cannot close its input on Windows.
it.live.skipIf(isWindows)('a question that cannot be written ends at once, also while the process still runs', () =>
    Effect.gen(function* () {
        const session = yield* open;
        yield* Stream.runDrain(session.ask({ text: 'deaf later' }));
        assert.strictEqual((yield* Effect.flip(Stream.runDrain(session.ask({ text: 'hi' })))).kind, 'stopped');
        assert.isFalse(yield* Effect.timeout(session.interrupt, '10 seconds'));
        assert.strictEqual((yield* Effect.flip(Stream.runDrain(session.ask({ text: 'hi' })))).kind, 'stopped');
    })
);

it.live.skipIf(isWindows)('an interrupt that cannot be written ends the answer with stopped', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer, hasText } = yield* ask(session, 'deaf');
        yield* hasText;
        assert.isFalse(yield* Effect.timeout(session.interrupt, '10 seconds'));
        assert.strictEqual((yield* Effect.flip(Fiber.join(answer))).kind, 'stopped');
    })
);

it.live('a stopped process fails the running question and every later one', () =>
    Effect.gen(function* () {
        const session = yield* open;
        const { answer } = yield* ask(session, 'crash');
        assert.isFalse(yield* session.interrupt);
        for (const error of [yield* Effect.flip(Fiber.join(answer)), yield* Effect.flip(Stream.runDrain(session.ask({ text: 'hi' })))]) {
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
        assert.strictEqual(yield* Stream.mkString(session.ask({ text: 'next' })), 'é:next');
    })
);

it.live('a known message with an unexpected shape counts as stopped', () =>
    Effect.gen(function* () {
        const session = yield* open;
        assert.strictEqual((yield* Effect.flip(Stream.runDrain(session.ask({ text: 'odd' })))).kind, 'stopped');
    })
);

// The second one takes 2 s: Effect waits for a process in real time.
it.live.each(['hi', 'stubborn'])('closing the scope ends the process: %s', text =>
    Effect.gen(function* () {
        const scope = yield* Scope.make();
        const session = yield* Scope.provide(open, scope);
        yield* Stream.runDrain(session.ask({ text }));
        const { pid } = started();
        assert.isTrue(isRunning(pid));
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(isRunning(pid));
        assert.strictEqual((yield* Effect.flip(Stream.runDrain(session.ask({ text: 'hi' })))).kind, 'stopped');
    })
);
