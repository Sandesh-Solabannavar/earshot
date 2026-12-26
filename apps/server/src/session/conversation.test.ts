import { assert, it } from '@effect/vitest';
import type * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import type { OpenFile } from '@earshot/contracts/editorLink';
import { Log, type LogEntry } from '../log.ts';
import { type Provider, ProviderError } from '../provider/Provider.ts';
import { type ConversationEvent, makeConversation, type Question } from './conversation.ts';
import { openFilePrompt } from './prompts.ts';

const oldScreen = new Uint8Array([1]);
const newScreen = new Uint8Array([2]);
const errorOf = (kind: ProviderError['kind']) => new ProviderError({ kind, message: `message for ${kind}` });

const describeEvent = (event: ConversationEvent) => {
    if (event.type === 'text') return `${event.replaces ? 'replace' : 'text'} ${event.text}`;
    if (event.type === 'answered') return `${event.isScreen ? 'screen' : 'answered'} ${event.question} -> ${event.answer}`;
    if (event.type === 'error') return `${event.isFinal ? 'final' : 'error'} ${event.message}`;
    return event.type;
};

/** Lets every fiber run until all of them wait. */
const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

/** A conversation with a fake provider. The test says what the provider answers, and when. */
const start = Effect.fnUntraced(function* (
    options: {
        remembersInterrupted?: boolean;
        systemPrompt?: string;
        /** Runs instead of cutting the answer short. */
        interrupt?: Effect.Effect<boolean>;
        close?: Effect.Effect<void>;
        /** Runs before each opening, with its number from 1. */
        open?: (count: number) => Effect.Effect<void, ProviderError>;
        /** An unexpected exception in the answer with this number, from 1: at once, or after its first text. */
        defect?: { readonly answer: number; readonly isLate: boolean };
        hasFallback?: boolean;
        readFile?: Effect.Effect<OpenFile | undefined>;
    } = {}
) {
    const events: string[] = [];
    /** What the provider was told to do, in order. */
    const calls: string[] = [];
    const prompts: string[] = [];
    const screens: (Uint8Array | undefined)[] = [];
    /** Of the file, for each answer. */
    const versions: (string | undefined)[] = [];
    const answers: Queue.Queue<string, ProviderError | Cause.Done>[] = [];
    const latest = () => answers[answers.length - 1]!;

    const provider: Provider = {
        id: 'claude',
        name: 'Fake',
        usage: () => Effect.succeed(null),
        signInCommand: 'fake login',
        remembersInterrupted: options.remembersInterrupted ?? false,
        check: Effect.succeed([]),
        open: ({ model, systemPrompt }) =>
            Effect.gen(function* () {
                calls.push(`open ${model}`);
                yield* Effect.addFinalizer(() => Effect.map(options.close ?? Effect.void, () => void calls.push('close')));
                prompts.push(systemPrompt);
                yield* options.open?.(prompts.length) ?? Effect.void;
                return {
                    ask: input => {
                        calls.push(`ask ${input.text}`);
                        const isBroken = options.defect?.answer === answers.length + 1;
                        const broken = new Error(`could quote "${input.text}"`);
                        return Stream.unwrap(
                            Effect.map(Queue.unbounded<string, ProviderError | Cause.Done>(), answer => {
                                screens.push(input.jpeg);
                                answers.push(answer);
                                if (isBroken && !options.defect?.isLate) throw broken;
                                return isBroken
                                    ? Stream.concat(Stream.take(Stream.fromQueue(answer), 1), Stream.die(broken))
                                    : Stream.fromQueue(answer);
                            })
                        );
                    },
                    interrupt: Effect.suspend(() => {
                        calls.push('interrupt');
                        return options.interrupt ?? Effect.as(Queue.end(latest()), true);
                    }),
                };
            }),
    };

    const scope = yield* Effect.acquireRelease(Scope.make(), scope => Scope.close(scope, Exit.void));
    const conversation = yield* makeConversation({
        provider,
        model: 'model',
        effort: 'low',
        fallback: options.hasFallback ? { provider: { ...provider, id: 'codex', name: 'Other' }, model: 'other', effort: null } : undefined,
        systemPrompt: options.systemPrompt ?? 'prompt',
        ...(options.readFile && { readFile: options.readFile }),
        onEvent: event =>
            Effect.sync(() => {
                events.push(describeEvent(event));
                if (event.type === 'answered') versions.push(event.fileVersion);
            }),
    }).pipe(Scope.provide(scope));

    return {
        events,
        calls,
        prompts,
        screens,
        versions,
        answers,
        close: Scope.close(scope, Exit.void),
        ask: (text: string, more: Partial<Question> = {}) => Effect.tap(conversation.ask({ text, manual: false, ...more }), settle),
        stopAnswer: Effect.suspend(() => Effect.andThen(conversation.stopAnswer, settle)),
        say: (...texts: string[]) => Effect.forEach(texts, text => Effect.andThen(Queue.offer(latest(), text), settle)),
        end: Effect.suspend(() => Effect.andThen(Queue.end(latest()), settle)),
        fail: (kind: ProviderError['kind']) => Effect.suspend(() => Effect.andThen(Queue.fail(latest(), errorOf(kind)), settle)),
        /** Forgets what happened so far, so a test can look at the next step only. */
        clear: Effect.sync(() => {
            events.length = 0;
            calls.length = 0;
        }),
    };
});

const wait = (duration: `${number} ${'seconds' | 'millis'}`) => Effect.andThen(TestClock.adjust(duration), settle);

it.effect('streams an answer', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, prompts } = yield* start();
        assert.isTrue(yield* ask('hi'));
        yield* say('a', 'b');
        yield* end;
        assert.deepStrictEqual(events, ['answering', 'text a', 'text ab', 'answered hi -> ab', 'listening']);
        assert.deepStrictEqual(calls, ['open model', 'ask hi']);
        assert.deepStrictEqual(prompts, ['prompt']);
    })
);

it.effect('more speech interrupts, joins the questions and replaces the unfinished answer', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, answers } = yield* start({ interrupt: Effect.as(Effect.sleep('1 seconds'), true) });
        yield* ask('slow');
        yield* say('unfinished');
        yield* ask('second');
        yield* ask('third');
        // Both have to happen before the next question is sent: the answer ends and the interrupt returns.
        yield* Effect.andThen(Queue.end(answers[0]!), settle);
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt']);
        yield* wait('1 seconds');
        yield* say('full', ' answer');
        yield* end;
        assert.deepStrictEqual(events, [
            'answering',
            'text unfinished',
            'answering',
            'replace full',
            'text full answer',
            'answered slow\nsecond\nthird -> full answer',
            'listening',
        ]);
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt', 'ask slow\nsecond\nthird']);
    })
);

it.effect('keeps an answer that ends by itself while it is interrupted', () =>
    Effect.gen(function* () {
        for (const remembersInterrupted of [false, true]) {
            const { ask, say, end, fail, events, calls, prompts } = yield* start({ remembersInterrupted, interrupt: Effect.succeed(false) });
            yield* ask('one');
            yield* say('fir');
            yield* ask('two');
            yield* say('st');
            assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt']);
            yield* end;
            yield* say('second');
            assert.deepStrictEqual(events, ['answering', 'text fir', 'text first', 'answered one -> first', 'answering', 'text second']);
            assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt', 'ask two']);
            yield* fail('stopped');
            assert.include(prompts[1], '[Interviewer]: one\n[Your answer]: first\n\nContinue');
            assert.strictEqual(calls[calls.length - 1], 'ask two');
        }
    })
);

it.effect('an answer that ends by itself without text while it is interrupted is an error', () =>
    Effect.gen(function* () {
        const { ask, end, events, calls } = yield* start({ interrupt: Effect.succeed(false) });
        yield* ask('one');
        yield* ask('two');
        yield* end;
        assert.deepStrictEqual(events, ['answering', 'error Fake gave no answer.', 'answering']);
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt', 'ask two']);
    })
);

it.effect('an answer replaces the unfinished one also when a question in between got no text', () =>
    Effect.gen(function* () {
        const { ask, say, events } = yield* start();
        yield* ask('one');
        yield* say('unfinished');
        yield* ask('two');
        yield* ask('three');
        yield* say('full');
        assert.deepStrictEqual(events, ['answering', 'text unfinished', 'answering', 'answering', 'replace full']);
    })
);

it.effect('repeats the interrupted question only for a provider that forgets it', () =>
    Effect.gen(function* () {
        for (const [remembersInterrupted, second, third] of [
            [false, 'slow\nsecond', 'slow\nsecond\nthird'],
            [true, 'second', 'third'],
        ] as const) {
            const { ask, say, end, events, calls } = yield* start({ remembersInterrupted });
            yield* ask('slow');
            yield* ask('second');
            yield* ask('third');
            yield* say('answer');
            yield* end;
            assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt', `ask ${second}`, 'interrupt', `ask ${third}`]);
            assert.deepStrictEqual(events.slice(-2), ['answered slow\nsecond\nthird -> answer', 'listening']);
        }
    })
);

it.effect('speech waits for a typed question, a typed question interrupts speech', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, clear } = yield* start();
        yield* ask('typed', { manual: true });
        yield* ask('speech');
        yield* say('answer');
        assert.deepStrictEqual(calls, ['open model', 'ask typed']);
        yield* end;
        assert.deepStrictEqual(events, ['answering', 'text answer', 'answered typed -> answer', 'answering']);
        assert.deepStrictEqual(calls, ['open model', 'ask typed', 'ask speech']);

        yield* clear;
        yield* ask('typed again', { manual: true });
        assert.deepStrictEqual(calls, ['interrupt', 'ask speech\ntyped again']);
        yield* ask('more speech');
        yield* ask('typed last', { manual: true });
        assert.deepStrictEqual(calls.slice(2), ['interrupt', 'ask speech\ntyped again\nmore speech\ntyped last']);
    })
);

it.effect('sends the screenshot with its question and marks the answer as screen', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, screens } = yield* start();
        yield* ask('look', { manual: true, jpeg: oldScreen });
        yield* say('answer');
        yield* end;
        yield* ask('hi');
        yield* say('hello');
        yield* end;
        assert.deepStrictEqual(screens, [oldScreen, undefined]);
        assert.deepStrictEqual(
            events.filter(event => event.includes('->')),
            ['screen look -> answer', 'answered hi -> hello']
        );
    })
);

it.effect('repeats an interrupted screenshot with its question, unless there is a newer one', () =>
    Effect.gen(function* () {
        for (const remembersInterrupted of [false, true]) {
            const { ask, say, end, fail, events, screens } = yield* start({ remembersInterrupted });
            yield* ask('look', { manual: true, jpeg: oldScreen });
            yield* ask('typed', { manual: true });
            assert.deepStrictEqual(screens, [oldScreen, remembersInterrupted ? undefined : oldScreen]);
            // The new process has seen neither.
            yield* fail('stopped');
            assert.strictEqual(screens[2], oldScreen);
            yield* ask('and this', { manual: true, jpeg: newScreen });
            assert.strictEqual(screens[3], newScreen);
            yield* say('answer');
            yield* end;
            assert.include(events, 'screen look\ntyped\nand this -> answer');
        }
    })
);

it.effect('sends only the newest of several waiting screenshots', () =>
    Effect.gen(function* () {
        const { ask, screens, answers, calls } = yield* start({ interrupt: Effect.succeed(true) });
        yield* ask('slow');
        yield* ask('one', { manual: true, jpeg: oldScreen });
        yield* ask('two', { manual: true, jpeg: newScreen });
        yield* ask('three', { manual: true });
        yield* Effect.andThen(Queue.end(answers[0]!), settle);
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt', 'ask slow\none\ntwo\nthree']);
        assert.deepStrictEqual(screens, [undefined, newScreen]);
    })
);

it.effect('restarts once with the earlier turns and repeats the question, a second stop is final', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, calls, prompts, clear } = yield* start({ remembersInterrupted: true });
        yield* ask('one');
        yield* say(' first ');
        yield* end;
        yield* ask('two');
        yield* say('second');
        yield* end;
        yield* ask('interrupted');
        yield* say('unfinished');
        yield* ask('three');
        yield* clear;

        yield* fail('stopped');
        assert.deepStrictEqual(calls, ['close', 'open model', 'ask interrupted\nthree']);
        assert.deepStrictEqual(prompts, [
            'prompt',
            `prompt

The connection was lost and is back. This was said before:

[Interviewer]: one
[Your answer]: first

[Interviewer]: two
[Your answer]: second

Continue from here.`,
        ]);
        yield* say('again');
        assert.deepStrictEqual(events, ['restarting', 'answering', 'replace again']);

        yield* clear;
        yield* fail('stopped');
        assert.deepStrictEqual(events, ['final Fake stopped again. Start a new session.']);
        assert.deepStrictEqual(calls, ['close']);
        assert.isFalse(yield* ask('hi'));
        yield* wait('60 seconds');
        assert.deepStrictEqual(calls, ['close']);
        assert.strictEqual(events.length, 1);
    })
);

it.effect('a stop between two answers also uses up the restart', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, clear } = yield* start();
        yield* ask('one');
        yield* say('first');
        yield* end;
        yield* clear;
        // The conversation notices it when it sends the next question.
        yield* ask('two');
        yield* fail('stopped');
        yield* fail('stopped');
        assert.deepStrictEqual(events, ['answering', 'restarting', 'answering', 'final Fake stopped again. Start a new session.']);
    })
);

it.effect('a restart that cannot open the provider is final', () =>
    Effect.gen(function* () {
        for (const [kind, message] of [
            ['stopped', 'Fake stopped again. Start a new session.'],
            ['failed', 'message for failed'],
            ['notInstalled', 'message for notInstalled'],
            ['signedOut', 'message for signedOut'],
            ['noSandbox', 'message for noSandbox'],
        ] as const) {
            const { ask, fail, events, calls } = yield* start({ open: count => (count === 2 ? Effect.fail(errorOf(kind)) : Effect.void) });
            yield* ask('hi');
            yield* fail('stopped');
            assert.deepStrictEqual(events, ['answering', 'restarting', `final ${message}`]);
            assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'close']);
            assert.isFalse(yield* ask('hi'));
        }
    })
);

it.effect.each([
    ['at once', false],
    ['in the answer', true],
] as const)('an unexpected exception %s counts as a stop', ([, isLate]) =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls } = yield* start({ defect: { answer: 1, isLate } });
        yield* ask('hi');
        if (isLate) yield* say('half');
        yield* say('full');
        yield* end;
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'ask hi']);
        assert.deepStrictEqual(events.slice(-3), [`${isLate ? 'replace' : 'text'} full`, 'answered hi -> full', 'listening']);
        assert.include(events, 'restarting');
    })
);

it.effect('an unexpected exception while the provider starts again is final, and nobody sees its text', () =>
    Effect.gen(function* () {
        const { ask, fail, events } = yield* start({ open: count => (count === 2 ? Effect.die(new Error('a private detail')) : Effect.void) });
        yield* ask('hi');
        yield* fail('stopped');
        assert.deepStrictEqual(events, ['answering', 'restarting', 'final Fake stopped again. Start a new session.']);
        assert.isFalse(yield* ask('hi'));
    })
);

it.effect('the end of a conversation stays one, also when something breaks on the way', () =>
    Effect.gen(function* () {
        const breaking = Effect.onInterrupt(Effect.never, () => Effect.die(new Error('a private detail')));
        const { ask, fail, close, events, calls } = yield* start({ open: count => (count === 2 ? breaking : Effect.void) });
        yield* ask('hi');
        yield* fail('stopped');
        yield* close;
        yield* settle;
        assert.deepStrictEqual(events, ['answering', 'restarting']);
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'close']);
    })
);

it.effect('questions asked during a restart are sent together with the repeated one', () =>
    Effect.gen(function* () {
        const { ask, fail, calls } = yield* start({ open: count => (count === 2 ? Effect.sleep('2 seconds') : Effect.void) });
        yield* ask('one', { manual: true });
        yield* ask('waiting');
        yield* fail('stopped');
        assert.isTrue(yield* ask('two'));
        assert.isTrue(yield* ask('three'));
        yield* wait('2 seconds');
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'close', 'open model', 'ask one\nwaiting\ntwo\nthree']);
        // The typed question is still in it, so speech keeps waiting.
        yield* ask('speech');
        assert.strictEqual(calls.length, 5);
    })
);

it.effect('a restart prompt never exceeds 120,000 bytes and keeps the newest turns', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, prompts } = yield* start();
        for (let turn = 1; turn <= 21; turn++) {
            yield* ask(`question ${turn}.`);
            yield* say(turn > 12 ? 'é'.repeat(8000) : 'short');
            yield* end;
        }
        yield* ask('next');
        yield* fail('stopped');
        const numbers = [...prompts[1]!.matchAll(/question (\d+)\./g)].map(match => Number(match[1]));
        // Nine long turns are over 144,000 bytes, although they have only 72,000 characters.
        assert.deepStrictEqual(numbers, [15, 16, 17, 18, 19, 20, 21]);
        assert.isAtMost(Buffer.byteLength(prompts[1]!), 120_000);
    })
);

it.effect('a restart prompt has at most 20 turns, and a prompt of exactly 120,000 bytes is allowed', () =>
    Effect.gen(function* () {
        const restartPrompt = Effect.fnUntraced(function* (systemPrompt: string) {
            const { ask, say, end, fail, prompts } = yield* start({ systemPrompt });
            for (let turn = 1; turn <= 21; turn++) {
                yield* ask(`question ${turn}.`);
                yield* say('short');
                yield* end;
            }
            yield* ask('next');
            yield* fail('stopped');
            return prompts[1]!;
        });
        const added = (yield* restartPrompt('')).length;
        const full = yield* restartPrompt('x'.repeat(120_000 - added));
        assert.strictEqual(full.length, 120_000);
        assert.notInclude(full, 'question 1.');
        assert.include(full, 'question 2.');
        assert.notInclude(yield* restartPrompt('x'.repeat(120_001 - added)), 'question 2.');

        const tooLong = 'x'.repeat(120_001);
        assert.strictEqual(yield* restartPrompt(tooLong), tooLong);
    })
);

it.effect('a finished answer allows another restart later', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, calls } = yield* start();
        for (const question of ['one', 'two']) {
            yield* ask(question);
            yield* fail('stopped');
            yield* say('answer');
            yield* end;
        }
        const each = (question: string) => ['answering', 'restarting', 'answering', 'text answer', `answered ${question} -> answer`, 'listening'];
        assert.deepStrictEqual(events, [...each('one'), ...each('two')]);
        assert.strictEqual(calls.filter(call => call === 'open model').length, 3);
    })
);

it.effect('the log says how long each answer took and how it ended, without its words', () =>
    Effect.gen(function* () {
        const entries: LogEntry[] = [];
        yield* Effect.gen(function* () {
            const { ask, say, end, fail, stopAnswer } = yield* start({ hasFallback: true });
            yield* ask('secret question');
            yield* wait('900 millis');
            yield* say('secret');
            yield* wait('600 millis');
            yield* say(' answer');
            yield* end;
            yield* ask('to stop', { manual: true });
            yield* stopAnswer;
            yield* ask('empty', { jpeg: newScreen });
            yield* end;
            yield* ask('too much');
            yield* fail('usageLimit');
            yield* say('Other answer');
            yield* end;
            yield* ask('hangs');
            yield* wait('30 seconds');
        }).pipe(Effect.provideService(Log, entry => void entries.push(entry)));
        const fake = { provider: 'claude', model: 'model' };
        const other = { provider: 'codex', model: 'other' };
        const answer = { event: 'answer', kind: 'question', isManual: false, firstMs: null, ms: 0 };
        assert.deepStrictEqual<unknown>(entries, [
            { ...answer, ...fake, firstMs: 900, ms: 1500, result: 'answered' },
            { ...answer, ...fake, isManual: true, result: 'cancelled' },
            { ...answer, ...fake, kind: 'screen', result: 'empty' },
            { ...answer, ...fake, result: 'usageLimit' },
            { event: 'fallback', isOk: true, ...other },
            { ...answer, ...other, firstMs: 0, result: 'answered' },
            { ...answer, ...other, ms: 30_000, result: 'silent' },
            { event: 'restart', isOk: true, ...other },
        ]);
    }).pipe(Effect.scoped)
);

it.effect('usageLimit, toolAttempt and failed are reported and the next question still works', () =>
    Effect.gen(function* () {
        for (const kind of ['usageLimit', 'toolAttempt', 'failed'] as const) {
            const { ask, say, end, fail, events, calls, clear } = yield* start();
            yield* ask('bad', { manual: true });
            yield* say('unfinished');
            yield* fail(kind);
            assert.deepStrictEqual(events, ['answering', 'text unfinished', `error message for ${kind}`]);

            yield* clear;
            assert.isTrue(yield* ask('bad again', { manual: true }));
            yield* ask('waiting');
            yield* fail(kind);
            yield* say('answer');
            yield* end;
            assert.deepStrictEqual(events, [
                'answering',
                `error message for ${kind}`,
                'answering',
                'text answer',
                'answered waiting -> answer',
                'listening',
            ]);
            assert.deepStrictEqual(calls, ['ask bad again', 'ask waiting']);
        }
    })
);

it.effect('at a usage limit the fallback goes on with the same question, once', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, calls, prompts, screens, clear } = yield* start({ hasFallback: true, remembersInterrupted: true });
        yield* ask('one');
        yield* say('first');
        yield* end;
        yield* ask('two', { manual: true, jpeg: newScreen });
        yield* say('unfinished');
        yield* clear;

        yield* fail('usageLimit');
        // The first one is closed only when the other one is there.
        assert.deepStrictEqual(calls, ['open other', 'close', 'ask two']);
        assert.include(prompts[1], '[Interviewer]: one\n[Your answer]: first');
        assert.strictEqual(screens.at(-1), newScreen);
        yield* say('second');
        yield* end;
        assert.deepStrictEqual(events, ['switching', 'answering', 'switched', 'replace second', 'screen two -> second', 'listening']);

        // From here on it is like any other provider, also when it has to start again.
        yield* clear;
        yield* ask('three');
        yield* fail('stopped');
        assert.deepStrictEqual(calls, ['ask three', 'close', 'open other', 'ask three']);
        yield* clear;
        yield* fail('usageLimit');
        assert.deepStrictEqual(events, ['error message for usageLimit']);
        assert.deepStrictEqual(calls, []);
    })
);

it.effect('questions asked while the fallback opens are sent together with the repeated one', () =>
    Effect.gen(function* () {
        const { ask, fail, calls } = yield* start({ hasFallback: true, open: count => (count === 2 ? Effect.sleep('2 seconds') : Effect.void) });
        yield* ask('one');
        yield* fail('usageLimit');
        yield* ask('two');
        yield* wait('2 seconds');
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'open other', 'close', 'ask one\ntwo']);
    })
);

it.effect('when the fallback cannot open, the conversation goes on without it', () =>
    Effect.gen(function* () {
        const before = 'error Your default model is out of usage, and the fallback model could not take over:';
        for (const [opening, reason] of [
            [Effect.fail(errorOf('signedOut')), 'message for signedOut'],
            // What a process wrote before it stopped could contain a question.
            [Effect.fail(errorOf('stopped')), 'Other could not start.'],
            [Effect.die(new Error('a private detail')), 'Other could not start.'],
            [Effect.never, 'Other could not start.'],
        ] as const) {
            const { ask, say, end, fail, events, calls, clear } = yield* start({
                hasFallback: true,
                open: count => (count === 2 ? opening : Effect.void),
            });
            yield* ask('one');
            yield* fail('usageLimit');
            yield* ask('two');
            if (opening === Effect.never) yield* wait('30 seconds');
            assert.deepStrictEqual(events, ['answering', 'switching', `${before} ${reason}`, 'answering']);
            assert.deepStrictEqual(calls, ['open model', 'ask one', 'open other', 'close', 'ask two']);
            yield* say('answer');
            yield* end;
            // It is not tried again.
            yield* clear;
            yield* ask('three');
            yield* fail('usageLimit');
            assert.deepStrictEqual(events, ['answering', 'error message for usageLimit']);
        }
    })
);

it.effect('closing the scope while the fallback opens leaves no provider session open', () =>
    Effect.gen(function* () {
        const { ask, fail, close, calls } = yield* start({ hasFallback: true, open: count => (count === 2 ? Effect.never : Effect.void) });
        yield* ask('one');
        yield* fail('usageLimit');
        yield* close;
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'open other', 'close', 'close']);
    })
);

it.effect('an answer that fails while it is interrupted is reported and not repeated', () =>
    Effect.gen(function* () {
        const { ask, fail, events, calls } = yield* start({ interrupt: Effect.as(Effect.sleep('1 seconds'), true) });
        yield* ask('bad');
        yield* ask('next');
        yield* fail('toolAttempt');
        assert.deepStrictEqual(calls, ['open model', 'ask bad', 'interrupt']);
        yield* wait('1 seconds');
        assert.deepStrictEqual(events, ['answering', 'error message for toolAttempt', 'answering']);
        assert.deepStrictEqual(calls, ['open model', 'ask bad', 'interrupt', 'ask next']);
    })
);

it.effect('an interrupt that has not finished after 3 s restarts the provider', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, answers } = yield* start({ remembersInterrupted: true, interrupt: Effect.never });
        yield* ask('slow');
        yield* say('unfinished');
        yield* wait('10 seconds');
        yield* ask('second');
        yield* wait('2999 millis');
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt']);
        yield* wait('1 millis');
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt', 'close', 'open model', 'ask slow\nsecond']);

        yield* Queue.offer(answers[0]!, ' late');
        yield* Queue.end(answers[0]!);
        yield* say('full');
        yield* end;
        assert.deepStrictEqual(events, [
            'answering',
            'text unfinished',
            'restarting',
            'answering',
            'replace full',
            'answered slow\nsecond -> full',
            'listening',
        ]);
    })
);

it.effect('an interrupt that returns while the answer goes on is limited to 3 s as well', () =>
    Effect.gen(function* () {
        const { ask, say, calls } = yield* start({ interrupt: Effect.succeed(true) });
        yield* ask('slow');
        yield* ask('second');
        yield* wait('2 seconds');
        yield* say('still talking');
        assert.strictEqual(calls.length, 3);
        yield* wait('1 seconds');
        assert.deepStrictEqual(calls.slice(3), ['close', 'open model', 'ask slow\nsecond']);
    })
);

it.effect('the 3 s of a finished interrupt do not touch the next answer', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls } = yield* start();
        yield* ask('slow');
        yield* ask('second');
        yield* wait('10 seconds');
        yield* say('answer');
        yield* end;
        assert.deepStrictEqual(calls, ['open model', 'ask slow', 'interrupt', 'ask slow\nsecond']);
        assert.deepStrictEqual(events, ['answering', 'answering', 'text answer', 'answered slow\nsecond -> answer', 'listening']);
    })
);

it.effect('30 s without any new text restarts the provider', () =>
    Effect.gen(function* () {
        const { ask, say, events, calls, answers } = yield* start();
        yield* wait('60 seconds');
        yield* ask('hi');
        yield* wait('29999 millis');
        yield* say('unfinished');
        yield* wait('29999 millis');
        assert.deepStrictEqual(events, ['answering', 'text unfinished']);
        yield* wait('1 millis');
        yield* Queue.offer(answers[0]!, ' late');
        yield* settle;
        assert.deepStrictEqual(events, ['answering', 'text unfinished', 'restarting', 'answering']);
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'ask hi']);

        yield* wait('30 seconds');
        assert.deepStrictEqual(events.slice(4), ['final Fake stopped answering. Check your internet connection, then start a new session.']);
        assert.deepStrictEqual(calls.slice(5), ['close']);
    })
);

it.effect('a session that does not close holds up the restart for 5 s only', () =>
    Effect.gen(function* () {
        const closed = yield* Deferred.make<void>();
        const { ask, fail, calls } = yield* start({ close: Deferred.await(closed) });
        yield* ask('hi');
        yield* fail('stopped');
        yield* wait('4999 millis');
        assert.deepStrictEqual(calls, ['open model', 'ask hi']);
        yield* wait('1 millis');
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'open model', 'ask hi']);
        yield* Deferred.succeed(closed, undefined);
    })
);

it.effect('an answer without text is an error, not an answer', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls } = yield* start();
        yield* ask('hi');
        yield* end;
        yield* ask('hello');
        yield* say(' \n');
        yield* end;
        assert.deepStrictEqual(events, ['answering', 'error Fake gave no answer.', 'answering', 'text  \n', 'error Fake gave no answer.']);
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'ask hello']);
    })
);

it.effect('a provider that cannot be opened fails the conversation', () =>
    Effect.gen(function* () {
        const error = yield* Effect.flip(start({ open: () => Effect.fail(errorOf('signedOut')) }));
        assert.strictEqual(error.kind, 'signedOut');
    })
);

it.effect('a provider that has not opened after 30 s fails the conversation and is closed', () =>
    Effect.gen(function* () {
        const calls: string[] = [];
        const provider: Provider = {
            id: 'claude',
            name: 'Fake',
            usage: () => Effect.succeed(null),
            signInCommand: 'fake login',
            remembersInterrupted: false,
            check: Effect.succeed([]),
            open: () =>
                Effect.andThen(
                    Effect.addFinalizer(() => Effect.sync(() => calls.push('close'))),
                    Effect.never
                ),
        };
        const starting = yield* makeConversation({ provider, model: 'model', effort: null, systemPrompt: 'prompt', onEvent: () => Effect.void }).pipe(
            Effect.flip,
            Effect.forkChild
        );
        yield* wait('29999 millis');
        assert.deepStrictEqual(calls, []);
        yield* wait('1 millis');
        // The scope of the test is still open.
        assert.deepStrictEqual(calls, ['close']);
        const error = yield* Fiber.join(starting);
        assert.strictEqual(error.kind, 'stopped');
        assert.strictEqual(error.message, 'Fake did not start within 30 seconds. Try again.');
    })
);

it.effect('a restart that has not opened after 30 s is final', () =>
    Effect.gen(function* () {
        const { ask, fail, events, calls } = yield* start({ open: count => (count === 2 ? Effect.never : Effect.void) });
        yield* ask('hi');
        yield* fail('stopped');
        yield* wait('29999 millis');
        assert.deepStrictEqual(events, ['answering', 'restarting']);
        yield* wait('1 millis');
        assert.deepStrictEqual(events, [
            'answering',
            'restarting',
            'final Fake stopped answering. Check your internet connection, then start a new session.',
        ]);
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'close']);
        assert.isFalse(yield* ask('more'));
    })
);

it.effect('closing the scope closes the provider session', () =>
    Effect.gen(function* () {
        const { ask, close, events, calls } = yield* start();
        yield* ask('hi');
        yield* close;
        yield* settle;
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close']);
        assert.isFalse(yield* ask('more'));
        yield* wait('60 seconds');
        assert.deepStrictEqual(events, ['answering']);
        assert.strictEqual(calls.length, 3);
    })
);

it.effect('nothing can be asked while the provider session is still closing', () =>
    Effect.gen(function* () {
        const { ask, close, calls } = yield* start({ close: Effect.sleep('2 seconds') });
        const closing = yield* Effect.forkChild(close);
        yield* settle;
        assert.isFalse(yield* ask('hi'));
        yield* wait('2 seconds');
        yield* Fiber.join(closing);
        assert.deepStrictEqual(calls, ['open model', 'close']);
    })
);

it.effect('closing the scope during a restart leaves no provider session open', () =>
    Effect.gen(function* () {
        const { ask, fail, close, events, calls } = yield* start({
            open: count => (count === 2 ? Effect.sleep('1 seconds') : Effect.void),
            close: Effect.sleep('2 seconds'),
        });
        yield* ask('hi');
        yield* fail('stopped');
        yield* wait('2 seconds');
        const closing = yield* Effect.forkChild(close);
        yield* wait('1 seconds');
        yield* wait('1 seconds');
        yield* Fiber.join(closing);
        assert.deepStrictEqual(calls, ['open model', 'ask hi', 'close', 'open model', 'close']);
        assert.deepStrictEqual(events, ['answering', 'restarting']);
    })
);

it.effect('a stopped answer keeps its text, and the next question is a new one', () =>
    Effect.gen(function* () {
        for (const remembersInterrupted of [false, true]) {
            const { ask, say, end, events, calls, stopAnswer } = yield* start({ remembersInterrupted });
            // Nothing to stop.
            yield* stopAnswer;
            yield* ask('one');
            yield* say('fir');
            yield* stopAnswer;
            assert.deepStrictEqual(events, ['answering', 'text fir', 'answered one -> fir', 'listening']);
            yield* ask('two');
            yield* say('second');
            yield* end;
            assert.deepStrictEqual(events.slice(4), ['answering', 'text second', 'answered two -> second', 'listening']);
            yield* ask('three');
            // A provider that forgets it hears of it once.
            const before = 'This was said before:\n\n[Interviewer]: one\n[Your answer]: fir\n\nNow answer this:\n\n';
            assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt', `ask ${remembersInterrupted ? '' : before}two`, 'ask three']);
        }
    })
);

it.effect('a question that is stopped before its first text leaves nothing', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, stopAnswer } = yield* start();
        yield* ask('one');
        yield* stopAnswer;
        assert.deepStrictEqual(events, ['answering', 'listening']);
        yield* ask('two');
        yield* say('second');
        yield* end;
        assert.deepStrictEqual(events.slice(2), ['answering', 'text second', 'answered two -> second', 'listening']);
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt', 'ask two']);
    })
);

it.effect('a stop keeps the unfinished answer that is still shown from the question before', () =>
    Effect.gen(function* () {
        const { ask, say, events, stopAnswer } = yield* start();
        yield* ask('one');
        yield* say('unfinished');
        yield* ask('two');
        yield* stopAnswer;
        assert.deepStrictEqual(events, ['answering', 'text unfinished', 'answering', 'answered one\ntwo -> unfinished', 'listening']);
    })
);

it.effect('a question that waits is answered after a stop, on its own', () =>
    Effect.gen(function* () {
        const { ask, say, events, calls, stopAnswer } = yield* start({
            remembersInterrupted: true,
            interrupt: Effect.as(Effect.sleep('1 seconds'), true),
        });
        yield* ask('typed', { manual: true });
        yield* say('text');
        yield* ask('speech');
        yield* stopAnswer;
        // A second click changes nothing.
        yield* stopAnswer;
        assert.deepStrictEqual(calls, ['open model', 'ask typed', 'interrupt']);
        yield* wait('3 seconds');
        assert.deepStrictEqual(calls, ['open model', 'ask typed', 'interrupt', 'close', 'open model', 'ask speech']);
        assert.deepStrictEqual(events, ['answering', 'text text', 'answered typed -> text', 'restarting', 'answering']);
    })
);

it.effect('a stopped answer that fails shows no error, and is asked neither again nor from the fallback', () =>
    Effect.gen(function* () {
        for (const kind of ['usageLimit', 'failed', 'toolAttempt'] as const) {
            const { ask, say, fail, events, calls, stopAnswer } = yield* start({ hasFallback: true, interrupt: Effect.succeed(false) });
            yield* ask('one');
            yield* say('text');
            yield* stopAnswer;
            yield* fail(kind);
            assert.deepStrictEqual(events, ['answering', 'text text', 'answered one -> text', 'listening']);
            assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt']);
        }
        const { ask, fail, events, stopAnswer } = yield* start({ interrupt: Effect.succeed(false) });
        yield* ask('one');
        yield* stopAnswer;
        yield* fail('signedOut');
        assert.deepStrictEqual(events, ['answering', 'final message for signedOut']);
    })
);

it.effect('a stop while the provider starts again ends the question, and the new process gets to know the text', () =>
    Effect.gen(function* () {
        const { ask, say, fail, events, calls, stopAnswer } = yield* start({
            open: count => (count === 2 ? Effect.sleep('2 seconds') : Effect.void),
        });
        yield* ask('one');
        yield* say('text');
        yield* fail('stopped');
        yield* stopAnswer;
        yield* wait('2 seconds');
        assert.deepStrictEqual(events, ['answering', 'text text', 'restarting', 'answered one -> text', 'listening']);
        yield* ask('two');
        assert.include(calls.at(-1), '[Interviewer]: one\n[Your answer]: text');
    })
);

it.effect('a stop while the fallback opens ends only the question that was asked before it', () =>
    Effect.gen(function* () {
        for (const works of [true, false]) {
            const { ask, say, fail, events, calls, stopAnswer } = yield* start({
                hasFallback: true,
                open: count => (count === 1 ? Effect.void : Effect.andThen(Effect.sleep('2 seconds'), works ? Effect.void : errorOf('signedOut'))),
            });
            yield* ask('one');
            yield* say('part');
            yield* fail('usageLimit');
            yield* ask('two');
            yield* stopAnswer;
            yield* wait('2 seconds');
            assert.deepStrictEqual(events, [
                'answering',
                'text part',
                'switching',
                'answered one -> part',
                'answering',
                ...(works ? ['switched'] : []),
            ]);
            assert.include(calls.at(-1), 'two');
            yield* say('second');
            assert.strictEqual(events.at(-1), 'text second');
        }
    })
);

it.effect('a provider hears of a stopped answer only until it knows it', () =>
    Effect.gen(function* () {
        const before = 'This was said before:\n\n[Interviewer]: one\n[Your answer]: part\n\nNow answer this:\n\n';
        const remembers = yield* start({
            remembersInterrupted: true,
            open: count => (count === 2 ? Effect.sleep('2 seconds') : Effect.void),
        });
        yield* remembers.ask('one');
        yield* remembers.say('part');
        yield* remembers.fail('stopped');
        yield* remembers.stopAnswer;
        yield* wait('2 seconds');
        yield* remembers.clear;
        yield* remembers.ask('two');
        yield* remembers.ask('three');
        yield* remembers.stopAnswer;
        yield* remembers.ask('four');
        assert.deepStrictEqual(remembers.calls, [`ask ${before}two`, 'interrupt', 'ask three', 'interrupt', 'ask four']);
    })
);

it.effect('a stopped answer that had ended by itself is known, with what went before it', () =>
    Effect.gen(function* () {
        let isCut = true;
        const { ask, say, end, calls, stopAnswer } = yield* start({ interrupt: Effect.sync(() => isCut) });
        yield* ask('one');
        yield* say('part');
        yield* stopAnswer;
        yield* end;
        isCut = false;
        yield* ask('two');
        yield* say('whole');
        yield* stopAnswer;
        yield* end;
        yield* ask('three');
        assert.include(calls.at(-3), '[Your answer]: part');
        assert.strictEqual(calls.at(-1), 'ask three');
    })
);

it.effect('a stop while a new question already interrupts keeps the two apart', () =>
    Effect.gen(function* () {
        const { ask, say, end, events, calls, stopAnswer } = yield* start({
            remembersInterrupted: true,
            interrupt: Effect.as(Effect.sleep('1 seconds'), true),
        });
        yield* ask('one');
        yield* say('part');
        yield* ask('two');
        yield* stopAnswer;
        yield* end;
        yield* wait('1 seconds');
        assert.deepStrictEqual(events, ['answering', 'text part', 'answered one -> part', 'answering']);
        assert.deepStrictEqual(calls, ['open model', 'ask one', 'interrupt', 'ask two']);
    })
);

it.effect('blanks do not take the place of an unfinished answer', () =>
    Effect.gen(function* () {
        const { ask, say, events, stopAnswer } = yield* start();
        yield* ask('one');
        yield* say('unfinished');
        yield* ask('two');
        yield* say('\n');
        yield* ask('three');
        yield* stopAnswer;
        assert.deepStrictEqual(events.slice(-2), ['answered one\ntwo\nthree -> unfinished', 'listening']);
    })
);

it.effect('a question can be shown in other words, and is sent again in its own', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, calls, prompts, clear } = yield* start();
        yield* ask('The long prompt', { aside: 'Recap', manual: true });
        yield* say('- A');
        yield* clear;
        yield* fail('stopped');
        assert.deepStrictEqual(calls, ['close', 'open model', 'ask The long prompt']);
        yield* say('- B');
        yield* end;
        assert.include(events, 'answered Recap -> - B');
        yield* fail('stopped');
        yield* ask('next');
        yield* fail('stopped');
        assert.include(prompts.at(-1), '[Interviewer]: Recap\n[Your answer]: - B');
        assert.notInclude(prompts.at(-1), 'The long prompt');
    })
);

it.effect('a recap gives way to a typed question and keeps its text, and speech waits for its end', () =>
    Effect.gen(function* () {
        for (const remembersInterrupted of [false, true]) {
            const { ask, say, end, events, calls, clear } = yield* start({ remembersInterrupted });
            yield* ask('The long prompt', { aside: 'Recap', manual: true });
            yield* say('- A');
            yield* clear;
            yield* ask('typed', { manual: true });
            assert.deepStrictEqual(events, ['answered Recap -> - A', 'answering']);
            const known = 'This was said before:\n\n[Interviewer]: Recap\n[Your answer]: - A\n\nNow answer this:\n\n';
            assert.deepStrictEqual(calls, ['interrupt', `ask ${remembersInterrupted ? '' : known}typed`]);
            yield* say('B');
            yield* end;

            yield* ask('The long prompt', { aside: 'Recap', manual: true });
            yield* clear;
            yield* ask('spoken');
            assert.deepStrictEqual(calls, []);
            yield* say('- C');
            yield* end;
            assert.deepStrictEqual(calls, ['ask spoken']);
        }
    })
);

it.effect('a recap never cuts into an answer, and is not mixed with a question after a restart', () =>
    Effect.gen(function* () {
        const { ask, say, end, fail, events, calls, clear } = yield* start();
        yield* ask('spoken');
        yield* clear;
        yield* ask('The long prompt', { aside: 'Recap', manual: true });
        yield* say('A');
        yield* end;
        assert.deepStrictEqual([calls, events], [[], ['text A', 'answered spoken -> A', 'listening']]);

        yield* ask('The long prompt', { aside: 'Recap', manual: true });
        yield* ask('next');
        yield* clear;
        yield* fail('stopped');
        assert.deepStrictEqual(calls, ['close', 'open model', 'ask next']);
    })
);

/** An editor in which the test opens files. */
function makeEditor() {
    const editor: { file: OpenFile | undefined; reads: number } = { file: undefined, reads: 0 };
    const readFile = Effect.sync(() => (editor.reads++, editor.file));
    return { editor, readFile };
}
const FIRST = { name: 'demo.ts', text: 'first', version: '1' };
const SECOND = { name: 'demo.ts', text: 'second', version: '2' };

it.effect('the open file goes with a question, whole only when it is new, and is never a part of what is shown and saved', () =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        const { ask, say, end, events, calls, versions } = yield* start({ readFile });
        const answer = Effect.andThen(say('A'), end);
        yield* ask('none');
        yield* answer;
        editor.file = FIRST;
        yield* ask('new');
        yield* answer;
        yield* ask('same');
        yield* answer;
        editor.file = SECOND;
        yield* ask('changed');
        yield* answer;
        editor.file = undefined;
        yield* ask('closed');
        yield* answer;
        assert.deepStrictEqual(calls.slice(1), [
            'ask none',
            `ask ${openFilePrompt(FIRST, false)}\n\nnew`,
            `ask ${openFilePrompt(FIRST, true)}\n\nsame`,
            `ask ${openFilePrompt(SECOND, false)}\n\nchanged`,
            'ask closed',
        ]);
        assert.deepStrictEqual(versions, [undefined, '1', '1', '2', undefined]);
        assert.deepStrictEqual(
            events.filter(event => event.startsWith('answered')),
            ['none', 'new', 'same', 'changed', 'closed'].map(question => `answered ${question} -> A`)
        );

        // A recap has nothing to do with it.
        yield* ask('The long prompt', { aside: 'Recap', manual: true });
        assert.strictEqual(calls.at(-1), 'ask The long prompt');
        assert.strictEqual(editor.reads, 5);
    })
);

it.effect.each([true, false])('after an interrupt the file goes along again only when the session forgot it: %s', remembersInterrupted =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        editor.file = FIRST;
        const { ask, say, end, calls, versions } = yield* start({ remembersInterrupted, readFile });
        yield* ask('one');
        yield* say('A');
        yield* ask('two');
        const question = remembersInterrupted ? 'two' : 'one\ntwo';
        assert.strictEqual(calls.at(-1), `ask ${openFilePrompt(FIRST, remembersInterrupted)}\n\n${question}`);
        yield* say('B');
        yield* end;
        assert.deepStrictEqual(versions, ['1']);
    })
);

it.effect('a session that takes over gets the whole file', () =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        editor.file = FIRST;
        const { ask, say, end, fail, calls } = yield* start({ readFile });
        yield* ask('one');
        yield* say('A');
        yield* end;
        yield* ask('two');
        yield* fail('stopped');
        assert.strictEqual(calls.at(-1), `ask ${openFilePrompt(FIRST, false)}\n\ntwo`);
    })
);

it.effect('a stopped answer cannot change the file: not the one it is about, and not the one that was opened since', () =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        editor.file = FIRST;
        const { ask, say, stopAnswer, events, versions } = yield* start({ readFile });
        yield* ask('one');
        yield* say('part');
        yield* stopAnswer;
        assert.deepStrictEqual(versions, [undefined]);

        yield* ask('two');
        yield* say('part of the first file');
        editor.file = SECOND;
        yield* ask('three');
        yield* stopAnswer;
        assert.include(events, 'answered two\nthree -> part of the first file');
        assert.deepStrictEqual(versions, [undefined, undefined]);
    })
);

it.effect('an answer whose block is ended by code in the file cannot change it', () =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        editor.file = { ...FIRST, name: 'README.md' };
        const { ask, say, end, versions } = yield* start({ readFile });
        for (const fence of ['```', '````']) {
            yield* ask('one');
            yield* say(`${fence}md new-version\nfirst\n${fence}`);
            yield* end;
        }
        assert.deepStrictEqual(versions, [undefined, '1']);
    })
);

it.effect('the fallback gets the whole file', () =>
    Effect.gen(function* () {
        const { editor, readFile } = makeEditor();
        editor.file = FIRST;
        const { ask, say, end, fail, calls, versions } = yield* start({ hasFallback: true, readFile });
        yield* ask('one');
        yield* say('A');
        yield* end;
        yield* ask('two');
        yield* fail('usageLimit');
        assert.include(calls, 'open other');
        assert.strictEqual(
            calls.findLast(call => call.startsWith('ask')),
            `ask ${openFilePrompt(FIRST, false)}\n\ntwo`
        );
        yield* say('B');
        yield* end;
        assert.deepStrictEqual(versions, ['1', '1']);
    })
);
