import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, NO_NOTES, type SessionEvent, type SessionState } from '@earshot/contracts';
import type { OpenFile } from '@earshot/contracts/editorLink';
import { assert, it } from '@effect/vitest';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Scheduler from 'effect/Scheduler';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { savedAnswers, savedSessions, settle, storage, until, withFolder } from '../../test/storage.ts';
import { Editors } from '../editors/Editors.ts';
import { noEditors, noSoundTest, noSummary } from '../../test/speech.ts';
import { eraseAll } from '../handlers.ts';
import { type Provider, ProviderError } from '../provider/Provider.ts';
import * as Providers from '../provider/Providers.ts';
import * as History from '../storage/History.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import type { SoundTest } from '../speech/SoundTest.ts';
import type { Summary } from './Summary.ts';
import * as Settings from '../storage/Settings.ts';
import { screenshotQuestion } from './prompts.ts';
import * as Session from './Session.ts';

const jpeg = new Uint8Array([1]);
const errorOf = (kind: ProviderError['kind']) => new ProviderError({ kind, message: `message for ${kind}` });

/** A provider whose answers the test gives piece by piece. */
function makeFake(
    options: { id?: Provider['id']; usage?: Provider['usage']; open?: Effect.Effect<void, ProviderError>; close?: Effect.Effect<void> } = {}
) {
    const asked: string[] = [];
    const prompts: string[] = [];
    const counts = { open: 0, closed: 0 };
    let answer: Queue.Queue<string, ProviderError | Cause.Done>;
    const provider: Provider = {
        id: options.id ?? 'claude',
        name: options.id ?? 'Fake',
        usage: options.usage ?? (() => Effect.succeed(null)),
        signInCommand: 'fake login',
        remembersInterrupted: false,
        check: Effect.succeed([]),
        open: ({ model, effort, systemPrompt }) =>
            Effect.gen(function* () {
                counts.open++;
                prompts.push(`${model} ${effort}: ${systemPrompt}`);
                yield* Effect.addFinalizer(() => Effect.map(options.close ?? Effect.void, () => void counts.closed++));
                yield* options.open ?? Effect.void;
                return {
                    ask: ({ text }) =>
                        Stream.unwrap(
                            Effect.map(Queue.unbounded<string, ProviderError | Cause.Done>(), queue => {
                                asked.push(text);
                                answer = queue;
                                return Stream.fromQueue(queue);
                            })
                        ),
                    interrupt: Effect.suspend(() => Effect.as(Queue.end(answer), true)),
                };
            }),
    };
    return {
        provider,
        asked,
        prompts,
        counts,
        say: (text: string) => Effect.suspend(() => Effect.andThen(Queue.offer(answer, text), settle)),
        end: Effect.suspend(() => Effect.andThen(Queue.end(answer), settle)),
        fail: (kind: ProviderError['kind']) => Effect.suspend(() => Effect.andThen(Queue.fail(answer, errorOf(kind)), settle)),
    };
}

type Services = Editors | Session.Session | Providers.Providers | SoundTest | Summary | Layer.Success<ReturnType<typeof storage>>;

const withSession = <A, E>(folder: string, provider: Provider, test: Effect.Effect<A, E, Services>, editors: Layer.Layer<Editors> = noEditors) =>
    test.pipe(
        Effect.provide(
            Session.layer.pipe(
                Layer.merge(Layer.mergeAll(noSoundTest, noSummary)),
                Layer.provideMerge(editors),
                Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([provider]))),
                Layer.provideMerge(storage(folder))
            )
        )
    );

const ask = Effect.fnUntraced(function* (text: string, more: Partial<Parameters<Session.Session['Service']['ask']>[0]> = {}) {
    yield* (yield* Session.Session).ask({ text, source: 'typed', ...more });
    yield* settle;
});

const currentState = Effect.gen(function* () {
    const first = yield* Stream.runHead((yield* Session.Session).events);
    assert.isTrue(first._tag === 'Some' && first.value.type === 'snapshot');
    return first._tag === 'Some' && first.value.type === 'snapshot' ? first.value.state : assert.fail('no snapshot');
});

/** Everything a page would get from now on, with the time. */
const follow = Effect.gen(function* () {
    const events: { readonly at: number; readonly event: SessionEvent }[] = [];
    const add = (event: SessionEvent) => Effect.map(Clock.currentTimeMillis, at => void events.push({ at, event }));
    yield* Effect.forkChild(Stream.runForEach((yield* Session.Session).events, add));
    yield* settle;
    return events;
});

/** Everything the listener would get from now on. */
const followRunning = Effect.gen(function* () {
    const configs: unknown[] = [];
    yield* Effect.forkChild(Stream.runForEach((yield* Session.Session).running, config => Effect.sync(() => void configs.push(config))));
    yield* settle;
    return configs;
});
const CONFIG = {
    audioMode: 'speaker_only',
    language: 'en-US',
    transcriptionProvider: 'local',
    useGraphicsCard: true,
    answerTo: 'everything',
    names: [],
};
const statusOf = ({ status, message, isError }: SessionState) => [status, message, isError];

/** Lets the other fibers run after every step. Effect does the same by itself after 2048 steps, at any place. */
const inSmallSteps = Effect.provideService(Scheduler.MaxOpsBeforeYield, 1);

/** Uses the files until the returned effect runs, so that a save has to wait. */
const holdFiles = Effect.gen(function* () {
    const isFree = yield* Deferred.make<void>();
    yield* Effect.forkChild((yield* JsonFiles).exclusive(Deferred.await(isFree)));
    yield* settle;
    return Deferred.succeed(isFree, undefined);
});

/** The only session that was saved. */
const readRecord = (folder: string) =>
    Effect.gen(function* () {
        const [id, ...others] = savedSessions(folder);
        assert.deepStrictEqual(others, []);
        return yield* (yield* History.History).get(id!);
    });
const isIdle = ({ status, answers, startedAt, provider, model }: SessionState) =>
    status === 'idle' && answers.length === 0 && startedAt === null && provider === null && model === null;

it.effect(
    'start twice at the same time opens one provider session',
    withFolder(folder => {
        const { provider, counts, prompts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const results = yield* Effect.all([Effect.result(session.start), Effect.result(session.start)], { concurrency: 'unbounded' });
                assert.deepStrictEqual(
                    results.map(result => (result._tag === 'Failure' ? result.failure.message : 'started')),
                    ['started', 'A session is already running']
                );
                assert.strictEqual(counts.open, 1);
                assert.include(prompts[0], 'claude-sonnet-5-6 medium: The user is in a job interview');

                const { status, message, isError, startedAt, provider: id, model } = yield* currentState;
                assert.deepStrictEqual(
                    { status, message, isError, startedAt, id, model },
                    { status: 'listening', message: 'Listening...', isError: false, startedAt: 0, id: 'claude', model: 'claude-sonnet-5-6' }
                );
                assert.strictEqual((yield* Effect.flip(session.start)).message, 'A session is already running');
                assert.strictEqual(counts.open, 1);
            })
        );
    })
);

it.effect(
    'starts while the check still runs, and the end of the check does not disturb the session',
    withFolder(folder => {
        const { provider, counts, say } = makeFake();
        const checked = Deferred.makeUnsafe<void>();
        return withSession(
            folder,
            { ...provider, check: Effect.as(Deferred.await(checked), []) },
            Effect.gen(function* () {
                const providers = yield* Providers.Providers;
                assert.strictEqual((yield* providers.list)[0]?.state, 'checking');
                yield* (yield* Session.Session).start;
                assert.strictEqual((yield* providers.list)[0]?.state, 'checking');
                yield* ask('Why?');
                yield* say('Because');

                yield* Deferred.succeed(checked, undefined);
                yield* settle;
                assert.strictEqual((yield* providers.list)[0]?.state, 'ready');
                assert.strictEqual((yield* currentState).status, 'answering');
                assert.deepStrictEqual(counts, { open: 1, closed: 0 });
            })
        );
    })
);

it.effect(
    'a failed start goes back to idle with the reason',
    withFolder(folder =>
        Effect.gen(function* () {
            const failures = [
                [Effect.fail(errorOf('signedOut')), 'message for signedOut'],
                [Effect.die(new Error('a private detail')), 'Fake could not start. Try again.'],
            ] as const;
            for (const [open, reason] of failures) {
                let result: Effect.Effect<void, ProviderError> = open;
                const { provider, counts } = makeFake({ open: Effect.suspend(() => result) });
                yield* withSession(
                    folder,
                    provider,
                    Effect.gen(function* () {
                        const session = yield* Session.Session;
                        const events = yield* follow;
                        assert.strictEqual((yield* Effect.flip(session.start)).message, reason);
                        yield* settle;
                        assert.deepStrictEqual(
                            events.map(({ event }) => event.type === 'snapshot' && [event.state.status, event.state.message, event.state.isError]),
                            [
                                ['idle', '', false],
                                ['starting', 'Starting Fake...', false],
                                ['idle', reason, true],
                            ]
                        );
                        assert.isTrue(isIdle(yield* currentState));
                        assert.deepStrictEqual(counts, { open: 1, closed: 1 });
                        assert.strictEqual((yield* Effect.flip(session.ask({ text: 'hi', source: 'typed' }))).message, 'No session is running.');
                        result = Effect.void;
                        yield* session.start;
                        assert.strictEqual((yield* currentState).status, 'listening');
                    })
                );
            }
        })
    )
);

const CODEX = { provider: 'codex', model: 'gpt-x', effort: 'high' } as const;
/** Both out of usage until a time, not at all, or with a reading that goes wrong. Gives the models that were opened, and what was shown. */
const startWithFallback = (first: ReturnType<Provider['usage']>, second: ReturnType<Provider['usage']>, check = Effect.succeed([])) =>
    withFolder(folder => {
        const read: string[] = [];
        const reading = (result: typeof first) => (model: string) => Effect.suspend(() => (read.push(model), result));
        const claude = makeFake({ usage: reading(first) });
        const codex = makeFake({ id: 'codex', usage: reading(second) });
        return Effect.gen(function* () {
            yield* (yield* Settings.Settings).update({ fallbackModel: CODEX });
            yield* (yield* Providers.Providers).refresh;
            const events = yield* follow;
            const starting = yield* Effect.forkChild((yield* Session.Session).start);
            yield* until(() => read.length > 0);
            yield* TestClock.adjust('15 seconds');
            yield* Fiber.join(starting);
            yield* settle;
            const { provider, model, message } = yield* currentState;
            const messages = events.flatMap(({ event }) => (event.type === 'snapshot' ? [event.state.message] : []));
            return { read, opened: [...claude.prompts, ...codex.prompts].map(prompt => prompt.split(':')[0]), provider, model, message, messages };
        }).pipe(
            Effect.provide(
                Session.layer.pipe(
                    Layer.provide(noEditors),
                    Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([claude.provider, { ...codex.provider, check }]))),
                    Layer.provideMerge(storage(folder))
                )
            )
        );
    })();

it.effect('starts with the fallback model while the default one is out of usage, and says so until the first question', () =>
    Effect.gen(function* () {
        const started = yield* startWithFallback(
            Effect.succeed({ percentLeft: 0, resetsAt: new Date(1970, 5, 1, 14, 5).getTime() }),
            Effect.succeed(null)
        );
        const reason = 'Your default model is out of usage until Jun 1, 14:05.';
        assert.deepStrictEqual(started, {
            read: ['claude-sonnet-5-6', 'gpt-x'],
            opened: ['gpt-x high'],
            provider: 'codex',
            model: 'gpt-x',
            message: `${reason} The fallback model answers.`,
            messages: ['', 'Checking your usage...', `${reason} Starting codex...`, `${reason} The fallback model answers.`],
        });
        // Nobody knows until when.
        const { message } = yield* startWithFallback(Effect.succeed({ percentLeft: 0, resetsAt: null }), Effect.succeed(null));
        assert.strictEqual(message, 'Your default model is out of usage. The fallback model answers.');
    })
);

const usedUp = Effect.succeed({ percentLeft: 0, resetsAt: null });
const unreadable = Effect.fail(errorOf('failed'));
it.effect.each<[string, ...Parameters<typeof startWithFallback>]>([
    ['it has usage left', Effect.succeed({ percentLeft: 1, resetsAt: null }), Effect.succeed(null)],
    ['nobody knows what is left', Effect.succeed(null), Effect.succeed(null)],
    ['the fallback is out of usage too', usedUp, usedUp],
    ['the usage cannot be read', unreadable, Effect.succeed(null)],
    ['reading the usage breaks', Effect.die('a private detail'), Effect.succeed(null)],
    ['reading the usage takes too long', Effect.never, Effect.succeed(null)],
    ['the fallback turns out to be signed out', usedUp, Effect.fail(errorOf('signedOut'))],
    ['the fallback is not signed in', usedUp, Effect.succeed(null), Effect.fail(errorOf('signedOut')) as never],
])('starts with the default model when %s', ([, ...how]) =>
    Effect.gen(function* () {
        const { opened, provider, message } = yield* startWithFallback(...how);
        assert.deepStrictEqual([opened, provider, message], [['claude-sonnet-5-6 medium'], 'claude', 'Listening...']);
    })
);

it.effect(
    'switches to the fallback model when the usage runs out in a session, says so until the next question, and saves it',
    withFolder(folder => {
        const claude = makeFake();
        const codex = makeFake({ id: 'codex' });
        return Effect.gen(function* () {
            yield* (yield* Settings.Settings).update({ fallbackModel: CODEX });
            const session = yield* Session.Session;
            yield* session.start;
            yield* ask('one');
            yield* claude.say('first');
            yield* claude.end;
            yield* until(() => savedAnswers(folder).length === 1);
            assert.notProperty(yield* readRecord(folder), 'fallback');
            const { startedAt } = yield* currentState;
            const events = yield* follow;

            yield* ask('two', { jpeg, source: 'screen' });
            yield* until(() => claude.asked.length === 2);
            yield* claude.fail('usageLimit');
            yield* until(() => codex.asked.length === 1);
            yield* settle;
            const reason = 'Your default model is out of usage.';
            const messages = events.flatMap(({ event }) => (event.type === 'status' ? [event.message] : []));
            assert.include(messages, `${reason} Starting codex...`);
            const switched = yield* currentState;
            assert.deepStrictEqual(statusOf(switched), ['answering', `${reason} The fallback model answers.`, false]);
            assert.deepStrictEqual([switched.provider, switched.model, switched.startedAt], ['codex', 'gpt-x', startedAt]);
            assert.lengthOf(switched.answers, 1);
            assert.strictEqual(switched.asked?.kind, 'screen');

            yield* codex.say('second');
            yield* codex.end;
            yield* until(() => events.some(({ event }) => event.type === 'status' && event.status === 'listening'));
            assert.deepStrictEqual(statusOf(yield* currentState), ['listening', `${reason} The fallback model answers.`, false]);
            const record = yield* readRecord(folder);
            assert.deepStrictEqual([record.provider, record.model], ['claude', 'claude-sonnet-5-6']);
            assert.deepStrictEqual(record.fallback, { provider: 'codex', model: 'gpt-x' });
            assert.strictEqual(record.screenAnalysisHistory[0]?.model, 'gpt-x');

            yield* ask('three');
            assert.deepStrictEqual(statusOf(yield* currentState), ['answering', 'Answering...', false]);
            yield* codex.say('third');
            assert.strictEqual((yield* currentState).message, 'Answering...');
        }).pipe(
            Effect.provide(
                Session.layer.pipe(
                    Layer.provide(noEditors),
                    Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([claude.provider, codex.provider]))),
                    Layer.provideMerge(storage(folder))
                )
            )
        );
    })
);

it.effect(
    'says why the fallback model did not get the open file',
    withFolder(folder => {
        const claude = makeFake();
        const codex = makeFake({ id: 'codex' });
        const { editor, layer } = makeEditor(Effect.succeed(FILE));
        return Effect.gen(function* () {
            yield* (yield* Settings.Settings).update({ fallbackModel: CODEX, readOpenFile: true });
            yield* (yield* Session.Session).start;
            yield* ask('one');
            editor.result = new AppError({ message: 'Too long.' });
            yield* claude.fail('usageLimit');
            yield* until(() => codex.asked.length === 1);
            yield* settle;
            const state = yield* currentState;
            assert.deepStrictEqual(statusOf(state), ['answering', 'Too long. It answers without the file.', true]);
            assert.strictEqual(state.provider, 'codex');
        }).pipe(
            Effect.provide(
                Session.layer.pipe(
                    Layer.provide(layer),
                    Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make([claude.provider, codex.provider]))),
                    Layer.provideMerge(storage(folder))
                )
            )
        );
    })
);

it.effect('stop ends the start while it still looks at the usage', () => {
    let isReading = false;
    const { provider, counts } = makeFake({ usage: () => Effect.suspend(() => ((isReading = true), Effect.never)) });
    return withFolder(folder =>
        withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Settings.Settings).update({ fallbackModel: CODEX });
                const session = yield* Session.Session;
                const starting = yield* Effect.forkChild(session.start);
                yield* until(() => isReading);
                yield* session.stop;
                yield* Fiber.join(starting);
                assert.isTrue(isIdle(yield* currentState));
                assert.strictEqual(counts.open, 0);
            })
        )
    )();
});

it.effect('does not look at the usage without a fallback model', () => {
    const { provider, counts } = makeFake({ usage: () => Effect.die('not asked in this test') });
    return withFolder(folder =>
        withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                assert.strictEqual(counts.open, 1);
            })
        )
    )();
});

it.effect(
    'refuses to start with a custom context over the limit from an old file',
    withFolder(folder => {
        mkdirSync(folder);
        writeFileSync(join(folder, 'preferences.json'), JSON.stringify({ customPrompt: 'é'.repeat(50_001) }));
        const { provider, counts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                assert.include((yield* Effect.flip(session.start)).message, '100,000 bytes');
                assert.include((yield* currentState).message, '100,000 bytes');
                assert.strictEqual(counts.open, 0);
            })
        );
    })
);

it.effect(
    'events begin with the full state, also for a second subscriber mid-answer',
    withFolder(folder => {
        const { provider, say } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const first = yield* follow;
                yield* ask('Why?');
                yield* say('Because');
                const second = yield* follow;
                yield* TestClock.adjust('50 millis');
                yield* say(' of that');
                yield* TestClock.adjust('50 millis');
                yield* settle;

                const state = second[0]!.event;
                assert.isTrue(state.type === 'snapshot');
                if (state.type !== 'snapshot') return;
                assert.strictEqual(state.state.status, 'answering');
                const [answer] = state.state.answers;
                assert.deepStrictEqual(state.state.answers, [{ id: answer!.id, kind: 'question', question: 'Why?', text: 'Because', done: false }]);
                const last = { type: 'answer' as const, answer: { ...answer!, text: 'Because of that' }, asked: null };
                assert.deepStrictEqual(second[second.length - 1]!.event, last);
                assert.deepStrictEqual(first[first.length - 1]!.event, last);
            })
        );
    })
);

it.effect(
    'answer events come at most every 50 ms and always include the final text',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const events = yield* follow;
                yield* ask('Why?');
                for (let index = 0; index < 20; index++) {
                    yield* say(`${index} `);
                    yield* TestClock.adjust('7 millis');
                }
                yield* say('end');
                yield* end;
                yield* TestClock.adjust('50 millis');
                yield* settle;

                const answers = events.flatMap(({ at, event }) => (event.type === 'answer' ? [{ at, answer: event.answer }] : []));
                // The first words are not held back.
                assert.strictEqual(answers[0]!.answer.text, '0 ');
                assert.strictEqual(answers[0]!.at, 0);
                assert.isAtLeast(answers.length, 3);
                for (const [index, { at }] of answers.slice(1).entries()) assert.isAtLeast(at - answers[index]!.at, 50);
                const last = answers[answers.length - 1]!.answer;
                assert.isTrue(last.text.endsWith('19 end'));
                assert.isTrue(last.done);
                assert.strictEqual(new Set(answers.map(({ answer }) => answer.id)).size, 1);
            })
        );
    })
);

it.effect(
    'an answer gets About you and the notes for its own kind of call, and never those for another',
    withFolder(folder => {
        const { provider, prompts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const { update } = yield* Settings.Settings;
                yield* update({ customPrompt: 'I am a nurse.', notes: { ...NO_NOTES, interview: 'The job post', sales: 'Our prices' } });
                for (const profile of ['interview', 'sales', 'exam'] as const) {
                    yield* update({ profile });
                    yield* session.start;
                    yield* session.stop;
                }
                assert.deepStrictEqual(
                    prompts.map(prompt => ['I am a nurse.', 'The job post', 'Our prices'].filter(text => prompt.includes(text))),
                    [['I am a nurse.', 'The job post'], ['I am a nurse.', 'Our prices'], ['I am a nurse.']]
                );
            })
        );
    })
);

it.effect(
    'saves each finished answer, and an interrupted one only once',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* TestClock.adjust('5 seconds');
                const session = yield* Session.Session;
                yield* (yield* Settings.Settings).update({ profile: 'exam', customPrompt: 'I am a nurse.' });
                yield* session.start;
                yield* ask('one');
                yield* say(' first ');
                yield* end;
                yield* until(() => savedSessions(folder).length === 1);
                yield* ask('two');
                yield* say('unfinished');
                yield* TestClock.adjust('1 seconds');
                yield* ask('three');
                yield* say('second');
                yield* end;
                yield* until(() => savedAnswers(folder).length === 2);
                assert.deepStrictEqual(yield* readRecord(folder), {
                    sessionId: '5000',
                    createdAt: 5000,
                    lastUpdated: 6000,
                    profile: 'exam',
                    customPrompt: 'I am a nurse.',
                    provider: 'claude',
                    model: 'claude-sonnet-5-6',
                    conversationHistory: [
                        { timestamp: 5000, transcription: 'one', ai_response: 'first' },
                        { timestamp: 6000, transcription: 'two\nthree', ai_response: 'second' },
                    ],
                    screenAnalysisHistory: [],
                });
                yield* TestClock.adjust('50 millis');
                // The full answer took the place of the unfinished one.
                assert.deepStrictEqual(
                    (yield* currentState).answers.map(({ question, text, done }) => [question, text, done]),
                    [
                        ['one', ' first ', true],
                        ['two\nthree', 'second', true],
                    ]
                );
            })
        );
    })
);

it.effect(
    'screen answers go to screenAnalysisHistory with the model',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                yield* ask('Solve this', { jpeg, source: 'screen' });
                yield* say('42');
                assert.strictEqual((yield* currentState).answers[0]!.kind, 'screen');
                yield* end;
                yield* until(() => savedSessions(folder).length === 1);
                const { conversationHistory, screenAnalysisHistory } = yield* readRecord(folder);
                assert.deepStrictEqual(conversationHistory, []);
                assert.deepStrictEqual(screenAnalysisHistory, [{ timestamp: 0, prompt: 'Solve this', response: '42', model: 'claude-sonnet-5-6' }]);
            })
        );
    })
);

it.effect(
    'only a screenshot goes with the instruction for screenshots, as it was when the session started',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const { update } = yield* Settings.Settings;
                yield* update({ screenshotPrompt: 'Only the code' });
                yield* session.start;
                yield* update({ screenshotPrompt: 'Only in German' });
                yield* ask('What is a process?');
                yield* session.stop;
                yield* session.start;
                yield* ask('Solve this', { jpeg, source: 'screen' });
                yield* update({ screenshotPrompt: '' });
                yield* session.stop;
                yield* session.start;
                yield* ask('Solve this', { jpeg, source: 'screen' });
                assert.deepStrictEqual(asked, ['What is a process?', screenshotQuestion('Solve this', 'Only in German'), 'Solve this']);
            })
        );
    })
);

it.effect(
    'own words are added to the next question as "[I said]: …", last 10, once',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.addOwnWords('before the session');
                yield* session.start;
                for (let index = 1; index <= 11; index++) yield* session.addOwnWords(`word ${index}`);
                assert.deepStrictEqual(asked, []);
                yield* ask('Why?', { source: 'speech' });
                const own = Array.from({ length: 10 }, (_, index) => `[I said]: word ${index + 2}`).join('\n');
                assert.deepStrictEqual(asked, [`${own}\n\nWhy?`]);
                yield* ask('And?');
                assert.strictEqual(asked[1], `${own}\n\nWhy?\nAnd?`);
            })
        );
    })
);

it.effect(
    'what was heard is answered only when the user asks, in the order it was said',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* session.addHeard('Tell me about yourself.');
                yield* session.addOwnWords('I am a nurse.');
                yield* session.addHeard('Why this job?');
                yield* session.addOwnWords('Hm.');
                yield* settle;
                assert.deepStrictEqual(asked, []);

                yield* session.answerHeard;
                yield* settle;
                const question = 'Tell me about yourself.\n[I said]: I am a nurse.\nWhy this job?\n[I said]: Hm.';
                assert.deepStrictEqual(asked, [question]);
                // The bar shows what the others said last.
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'question', question: 'Why this job?' });
                yield* say('I like people.');
                yield* end;
                yield* until(() => savedAnswers(folder).length === 1);

                yield* session.addHeard('And money?');
                yield* session.answerHeard;
                yield* settle;
                assert.deepStrictEqual(asked.slice(1), ['And money?']);
            })
        );
    })
);

it.effect(
    'a typed question takes along what was heard, the last 30',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* session.addOwnWords('Hello.');
                for (let index = 1; index <= 31; index++) yield* session.addHeard(`word ${index}`);
                yield* ask('What does that mean?');
                const heard = Array.from({ length: 30 }, (_, index) => `[Heard]: word ${index + 2}`).join('\n');
                assert.deepStrictEqual(asked, [`[I said]: Hello.\n${heard}\n\nWhat does that mean?`]);
            })
        );
    })
);

it.effect(
    'makes an older answer shorter and gives a recap, shown and saved in a few words, and what was heard still waits for its answer',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        const finish = (count: number) =>
            Effect.andThen(
                end,
                Effect.andThen(
                    until(() => savedAnswers(folder).length === count),
                    settle
                )
            );
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* session.addOwnWords('Hello.');
                yield* ask('Why us?');
                yield* say('A very long answer.');
                yield* finish(1);
                yield* ask('And money?');
                yield* say('Another one.');
                yield* finish(2);
                yield* session.addHeard('When can you start?');

                const [first] = (yield* currentState).answers;
                yield* session.shorten(first!.id);
                yield* settle;
                assert.include(asked[2], 'A very long answer.');
                assert.notInclude(asked[2], 'When can you start?');
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'aside', question: 'Shorter: Why us?' });
                yield* say('Short.');
                yield* finish(3);
                yield* session.shorten((yield* currentState).answers[2]!.id);
                yield* settle;
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'aside', question: 'Shorter: Why us?' });
                yield* say('Shortest.');
                yield* finish(4);

                yield* session.recap;
                yield* settle;
                assert.include(asked[4], '[Heard]: When can you start?');
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'aside', question: 'Recap' });
                yield* say('- They ask for a date.');
                yield* finish(5);

                yield* session.answerHeard;
                yield* settle;
                assert.strictEqual(asked[5], 'When can you start?');
                assert.deepStrictEqual(
                    (yield* readRecord(folder)).conversationHistory.map(({ transcription }) => transcription),
                    ['[I said]: Hello.\n\nWhy us?', 'And money?', 'Shorter: Why us?', 'Shorter: Why us?', 'Recap']
                );
            })
        );
    })
);

it.effect(
    'a recap that is asked for while the call ends changes nothing, wherever the end cuts into it',
    withFolder(folder => {
        const { provider } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                for (let steps = 0; steps < 30; steps++) {
                    yield* session.start;
                    yield* session.addHeard('Why?');
                    const asking = yield* Effect.forkChild(inSmallSteps(Effect.exit(session.recap)));
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    yield* session.stop;
                    const exit = yield* Fiber.join(asking);
                    assert.isTrue(exit._tag === 'Success' || !Cause.hasDies(exit.cause), `after ${steps} steps`);
                    yield* settle;
                    assert.isTrue(isIdle(yield* currentState), `after ${steps} steps`);
                }
            })
        );
    })
);

it.effect(
    'only the name of an answer that was made shorter is not added again',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('Shorter: is that better?');
                yield* say('Yes.');
                yield* end;
                yield* until(() => savedAnswers(folder).length === 1);
                yield* settle;
                yield* session.shorten((yield* currentState).answers[0]!.id);
                yield* settle;
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'aside', question: 'Shorter: Shorter: is that better?' });
            })
        );
    })
);

it.effect(
    'an answer to a screenshot can be made shorter',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('The long prompt', { source: 'screen', jpeg: new Uint8Array([1]) });
                yield* say('Use a map.');
                yield* end;
                yield* until(() => savedAnswers(folder).length === 1);
                yield* settle;
                yield* session.shorten((yield* currentState).answers[0]!.id);
                yield* settle;
                assert.include(asked[1], 'Use a map.');
                assert.deepStrictEqual((yield* currentState).asked, { kind: 'aside', question: 'Shorter: Screenshot' });
            })
        );
    })
);

it.effect(
    'a recap or a shorter answer is asked for once, never cuts into an answer, and needs something to work with',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                assert.strictEqual((yield* Effect.flip(session.recap)).message, 'No session is running.');
                yield* session.start;
                yield* session.recap;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Nothing new was heard.', false]);
                yield* session.shorten('unknown');
                yield* settle;
                assert.deepStrictEqual(asked, []);

                yield* session.addOwnWords('Hm.');
                yield* session.report('The key is wrong.');
                // The keys can be held, and the second press comes before anything has happened.
                yield* inSmallSteps(Effect.all([session.recap, session.recap], { concurrency: 'unbounded' }));
                assert.deepStrictEqual(statusOf(yield* currentState), ['answering', 'Answering...', false]);
                yield* settle;
                yield* say('- You said hm.');
                yield* session.recap;
                yield* session.shorten((yield* currentState).answers[0]!.id);
                yield* settle;
                assert.strictEqual(asked.length, 1);
                yield* end;
                yield* until(() => savedAnswers(folder).length === 1);
                yield* settle;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Listening...', false]);
            })
        );
    })
);

it.effect(
    'says when nothing new was heard, until something is',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                // They alone hold no question. They stay for the next one.
                yield* session.addOwnWords('Hm.');
                yield* session.answerHeard;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Nothing new was heard.', false]);
                yield* session.addHeard('Why?');
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Listening...', false]);
                yield* session.answerHeard;
                yield* settle;
                assert.deepStrictEqual(asked, ['[I said]: Hm.\nWhy?']);

                // Not while the answer is on its way.
                yield* session.answerHeard;
                assert.deepStrictEqual(statusOf(yield* currentState), ['answering', 'Answering...', false]);
                yield* session.stop;
                yield* session.start;
                // An error can be the reason, so it stays.
                yield* session.report('The key is wrong.');
                yield* session.answerHeard;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'The key is wrong.', true]);
            })
        );
    })
);

it.effect(
    'shows what is being answered until the first words of the answer',
    withFolder(folder => {
        const { provider, say, end, fail } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const events = yield* follow;
                const asked = Effect.map(currentState, state => state.asked);
                assert.isNull(yield* asked);

                yield* session.addOwnWords('Hello');
                yield* ask('Why?', { source: 'speech' });
                assert.deepStrictEqual(yield* asked, { kind: 'question', question: 'Why?' });
                const { event } = events.at(-1)!;
                assert.deepStrictEqual(event.type === 'status' && event.asked, { kind: 'question', question: 'Why?' });
                yield* say('Because');
                assert.isNull(yield* asked);

                // It interrupts the answer and is joined to the question before. Only the new one is shown.
                yield* ask('And when?', { source: 'speech' });
                assert.deepStrictEqual(yield* asked, { kind: 'question', question: 'And when?' });
                yield* say('Today');
                assert.isNull(yield* asked);
                yield* end;
                // The next question waits until the answer is saved.
                yield* until(() => events.some(({ event }) => event.type === 'status' && event.status === 'listening'));
                assert.isNull(yield* asked);

                yield* ask('Solve this', { jpeg, source: 'screen' });
                assert.strictEqual((yield* asked)?.kind, 'screen');
                yield* fail('failed');
                assert.isNull(yield* asked);
            })
        );
    })
);

it.effect(
    'the end of an answer that is told late does not take the next question away',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                const events = yield* follow;
                yield* ask('one');
                yield* say('first');
                yield* ask('two', { source: 'speech' });
                yield* end;
                yield* until(() => events.some(({ event }) => event.type === 'status' && event.asked?.question === 'two'));
                yield* TestClock.adjust('50 millis');
                yield* settle;
                const { event } = events.at(-1)!;
                assert.isTrue(event.type === 'answer' && event.answer.done && event.asked?.question === 'two');
            })
        );
    })
);

it.effect(
    'tells whether something is heard, only when that changes',
    withFolder(folder =>
        withSession(
            folder,
            makeFake().provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.showSound(true);
                assert.isNull((yield* currentState).sound);
                yield* session.start;
                const events = yield* follow;
                for (const isHeard of [false, true, true, false, false]) yield* session.showSound(isHeard);
                yield* settle;
                assert.deepStrictEqual(
                    events.flatMap(({ event }) => (event.type === 'sound' ? [event.sound] : [])),
                    [true, false]
                );
                assert.isFalse((yield* currentState).sound);
                yield* session.stop;
                yield* session.start;
                assert.isNull((yield* currentState).sound);
            })
        )
    )
);

it.effect(
    'speech does not interrupt a typed answer',
    withFolder(folder => {
        const { provider, asked, end, say } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                yield* ask('typed');
                yield* say('answer');
                yield* ask('spoken', { source: 'speech' });
                assert.deepStrictEqual(asked, ['typed']);
                yield* end;
                yield* until(() => asked.length === 2);
                assert.deepStrictEqual(asked, ['typed', 'spoken']);
            })
        );
    })
);

it.effect(
    'stop during start leaves nothing running',
    withFolder(folder => {
        const { provider, counts } = makeFake({ open: Effect.never });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const starting = yield* Effect.forkChild(session.start);
                yield* until(() => counts.open === 1);
                assert.strictEqual((yield* currentState).message, 'Starting Fake...');
                yield* session.stop;
                yield* Fiber.join(starting);
                assert.deepStrictEqual(counts, { open: 1, closed: 1 });
                yield* TestClock.adjust('1 minute');
                yield* settle;
                assert.strictEqual(counts.open, 1);
                const state = yield* currentState;
                assert.isTrue(isIdle(state));
                assert.strictEqual(state.message, '');
            })
        );
    })
);

it.effect(
    'goes on starting when the page that asked for it goes away',
    withFolder(folder =>
        Effect.gen(function* () {
            const isOpen = yield* Deferred.make<void>();
            const { provider, counts } = makeFake({ open: Deferred.await(isOpen) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const starting = yield* Effect.forkChild((yield* Session.Session).start);
                    yield* until(() => counts.open === 1);
                    yield* Fiber.interrupt(starting);
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* settle;
                    assert.strictEqual((yield* currentState).status, 'listening');
                    assert.strictEqual(counts.closed, 0);
                })
            );
        })
    )
);

it.effect(
    'stop keeps the finished answers and drops an unfinished one',
    withFolder(folder => {
        const { provider, say, end, counts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const isFree = yield* Deferred.make<void>();
                // Something else uses the files, so the save of the answer has to wait.
                yield* Effect.forkChild((yield* JsonFiles).exclusive(Deferred.await(isFree)));
                yield* settle;
                yield* ask('one');
                yield* say('finished');
                yield* end;
                const stopping = yield* Effect.forkChild(session.stop);
                yield* settle;
                assert.isTrue(isIdle(yield* currentState));
                assert.deepStrictEqual(savedSessions(folder), []);
                yield* Deferred.succeed(isFree, undefined);
                yield* Fiber.join(stopping);
                assert.strictEqual(counts.closed, 1);
                assert.deepStrictEqual(
                    (yield* readRecord(folder)).conversationHistory.map(turn => turn.ai_response),
                    ['finished']
                );

                yield* TestClock.adjust('1 seconds');
                yield* session.start;
                yield* ask('two');
                yield* say('unfinished');
                yield* session.stop;
                assert.lengthOf(savedSessions(folder), 1);
            })
        );
    })
);

it.effect(
    'saves everything that is heard only while the setting is on, also without an answer, and waits for it at the end',
    withFolder(folder => {
        const { provider } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const settings = yield* Settings.Settings;
                const line = { timestamp: 7000, isOwn: false, text: 'Hello there.' };
                yield* session.keep(line);
                yield* session.start;
                // From the next call on.
                yield* settings.update({ fullText: true });
                yield* session.keep(line);
                yield* session.stop;
                assert.deepStrictEqual(savedSessions(folder), []);

                yield* TestClock.adjust('5 seconds');
                yield* session.start;
                const release = yield* holdFiles;
                yield* session.keep(line);
                yield* session.keep({ ...line, timestamp: 6000, isOwn: true });
                const stopping = yield* Effect.forkChild(session.stop);
                yield* settle;
                assert.deepStrictEqual(savedSessions(folder), []);
                yield* release;
                yield* Fiber.join(stopping);
                const { fullText, createdAt, lastUpdated, conversationHistory } = yield* readRecord(folder);
                assert.deepStrictEqual(fullText, [{ ...line, timestamp: 6000, isOwn: true }, line]);
                assert.deepStrictEqual([createdAt, lastUpdated, conversationHistory.length], [5000, 7000, 0]);
            })
        );
    })
);

it.effect(
    'sentences that cannot be saved are told again when a question has hidden it, and are saved with the next one',
    withFolder(folder => {
        const { provider } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* (yield* Settings.Settings).update({ fullText: true });
                yield* session.start;
                const path = join(folder, 'sessions.sqlite');
                mkdirSync(path);
                const events = yield* follow;
                yield* session.keep({ timestamp: 1, isOwn: false, text: 'One.' });
                const errors = () => events.filter(({ event }) => event.type === 'status' && event.isError).length;
                yield* until(() => errors() === 1);
                yield* ask('Why?');
                assert.isFalse((yield* currentState).isError);
                yield* session.keep({ timestamp: 2, isOwn: false, text: 'Two.' });
                yield* until(() => errors() === 2);
                rmSync(path, { recursive: true });
                yield* session.keep({ timestamp: 3, isOwn: false, text: 'Three.' });
                yield* session.stop;
                assert.deepStrictEqual(
                    (yield* readRecord(folder)).fullText?.map(({ text }) => text),
                    ['One.', 'Two.', 'Three.']
                );
            })
        );
    })
);

it.effect(
    'a final error ends the session and shows the reason',
    withFolder(folder => {
        const { provider, fail, counts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const running: unknown[] = [];
                yield* Effect.forkChild(Stream.runForEach(session.running, config => Effect.sync(() => void running.push(config))));
                yield* session.start;
                yield* settle;
                yield* ask('one');
                yield* fail('signedOut');
                const state = yield* currentState;
                assert.isTrue(isIdle(state));
                assert.deepStrictEqual([state.message, state.isError], ['message for signedOut', true]);
                assert.strictEqual(counts.closed, 1);
                assert.deepStrictEqual(running, [null, CONFIG, null]);
                yield* session.start;
                assert.strictEqual(counts.open, 2);
            })
        );
    })
);

it.effect(
    'another error is shown until the next question, and the session goes on',
    withFolder(folder => {
        const { provider, say, fail, end } = makeFake();
        const status = Effect.map(currentState, ({ status, message, isError }) => [status, message, isError]);
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('one');
                assert.deepStrictEqual(yield* status, ['answering', 'Answering...', false]);
                yield* say('half');
                yield* fail('usageLimit');
                assert.deepStrictEqual(yield* status, ['listening', 'message for usageLimit', true]);
                yield* ask('two');
                assert.deepStrictEqual(yield* status, ['answering', 'Answering...', false]);
                yield* session.report('No sound');
                assert.deepStrictEqual(yield* status, ['answering', 'No sound', true]);
                yield* say('full');
                yield* end;
                yield* until(() => savedSessions(folder).length === 1);
                yield* settle;
                // Without this rule the end of the answer would hide it at once.
                assert.deepStrictEqual(yield* status, ['listening', 'No sound', true]);
                assert.deepStrictEqual(
                    (yield* currentState).answers.map(({ text, done }) => [text, done]),
                    [
                        ['half', true],
                        ['full', true],
                    ]
                );
                yield* ask('three');
                yield* fail('stopped');
                assert.deepStrictEqual(yield* status, ['answering', 'Fake stopped. Starting it again...', false]);
            })
        );
    })
);

it.effect(
    'says that the provider is starting again until its first words, however fast it opens',
    withFolder(folder => {
        const { provider, say, end, fail } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                yield* ask('one');
                yield* say('half');
                const events = yield* follow;
                // The same message again changes nothing on the screen.
                const messages = () =>
                    events
                        .flatMap(({ event }) => (event.type === 'status' ? [event.message] : []))
                        .filter((message, index, all) => message !== all[index - 1]);
                yield* fail('stopped');
                assert.deepStrictEqual(messages(), ['Fake stopped. Starting it again...']);
                yield* say('fu');
                yield* say('ll');
                yield* end;
                yield* until(() => savedSessions(folder).length === 1);
                yield* settle;
                assert.deepStrictEqual(messages(), ['Fake stopped. Starting it again...', 'Answering...', 'Listening...']);
            })
        );
    })
);

it.effect(
    'a failed save is shown once and the session goes on',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        // In the way of the database.
        mkdirSync(join(folder, 'sessions.sqlite'), { recursive: true });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Session.Session).start;
                const events = yield* follow;
                const errors = () => events.flatMap(({ event }) => (event.type === 'status' && event.isError ? [event.message] : []));
                for (const [index, question] of ['one', 'two', 'three'].entries()) {
                    yield* ask(question);
                    yield* say('answer');
                    yield* end;
                    yield* until(() => {
                        const statuses = events.flatMap(({ event }) => (event.type === 'status' ? [event.status] : []));
                        return statuses.filter((status, at) => status === 'listening' && statuses[at - 1] !== 'listening').length === index + 1;
                    });
                }
                assert.isAtLeast(errors().length, 1);
                assert.strictEqual(new Set(errors()).size, 1);
                assert.include(errors()[0], 'Could not open');
                const { status, isError } = yield* currentState;
                assert.deepStrictEqual([status, isError], ['listening', false]);
            })
        );
    })
);

it.effect(
    'the end of the server ends the session',
    withFolder(folder => {
        const { provider, counts } = makeFake();
        return Effect.gen(function* () {
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    yield* (yield* Session.Session).start;
                    assert.strictEqual(counts.closed, 0);
                })
            );
            assert.deepStrictEqual(counts, { open: 1, closed: 1 });
        });
    })
);

it.effect(
    'erasing stops the session first, and nothing of it is written afterwards',
    withFolder(folder =>
        Effect.gen(function* () {
            // This provider does not stop.
            const isGone = yield* Deferred.make<void>();
            const { provider, say, end } = makeFake({ close: Deferred.await(isGone) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    yield* (yield* Providers.Providers).refresh;
                    yield* (yield* Session.Session).start;
                    yield* ask('one');
                    yield* say('saved');
                    yield* end;
                    yield* until(() => savedSessions(folder).length === 1);

                    const isFree = yield* Deferred.make<void>();
                    yield* Effect.forkChild((yield* JsonFiles).exclusive(Deferred.await(isFree)));
                    yield* settle;
                    yield* ask('two');
                    yield* say('still on its way to the disk');
                    yield* end;
                    const erasing = yield* Effect.forkChild(eraseAll);
                    yield* settle;
                    yield* TestClock.adjust('2500 millis');
                    yield* Deferred.succeed(isFree, undefined);
                    yield* Fiber.join(erasing);
                    assert.deepStrictEqual(readdirSync(folder), []);
                    assert.isTrue(isIdle(yield* currentState));

                    yield* Deferred.succeed(isGone, undefined);
                    yield* settle;
                    yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 50)));
                    assert.deepStrictEqual(readdirSync(folder), []);
                })
            );
        })
    )
);

it.effect(
    'an answer that ends after the erase is not saved',
    withFolder(folder =>
        Effect.gen(function* () {
            const isGone = yield* Deferred.make<void>();
            const { provider, say, end } = makeFake({ close: Deferred.await(isGone) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    yield* (yield* Session.Session).start;
                    yield* ask('one');
                    yield* say('half');
                    const erasing = yield* Effect.forkChild(eraseAll);
                    yield* settle;
                    yield* TestClock.adjust('2500 millis');
                    yield* Fiber.join(erasing);
                    yield* end;
                    yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 50)));
                    assert.deepStrictEqual(readdirSync(folder), []);
                    yield* Deferred.succeed(isGone, undefined);
                })
            );
        })
    )
);

it.effect(
    'a provider that opens while its session is being stopped does not bring it back',
    withFolder(folder =>
        Effect.gen(function* () {
            const isOpen = yield* Deferred.make<void>();
            const isGone = yield* Deferred.make<void>();
            const { provider, counts } = makeFake({ open: Deferred.await(isOpen), close: Deferred.await(isGone) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    const configs = yield* followRunning;
                    const starting = yield* Effect.forkChild(session.start);
                    yield* until(() => counts.open === 1);
                    const events = yield* follow;
                    const stopping = yield* Effect.forkChild(session.stop);
                    yield* settle;
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* settle;
                    assert.deepStrictEqual(
                        events.map(({ event }) => event.type === 'snapshot' && event.state.status),
                        ['starting', 'idle']
                    );
                    assert.isTrue(isIdle(yield* currentState));
                    assert.deepStrictEqual(configs, [null, null]);
                    yield* Deferred.succeed(isGone, undefined);
                    yield* Fiber.join(stopping);
                    yield* Fiber.join(starting);
                    assert.strictEqual(counts.closed, 1);
                }).pipe(Effect.ensuring(Deferred.succeed(isGone, undefined)))
            );
        })
    )
);

it.effect(
    'a stop at any step of the end of the start leaves no session',
    withFolder(folder => {
        let isOpen = Deferred.makeUnsafe<void>();
        const { provider, counts } = makeFake({ open: Effect.suspend(() => Deferred.await(isOpen)) });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const configs = yield* followRunning;
                for (let steps = 0; steps < 60; steps++) {
                    isOpen = Deferred.makeUnsafe();
                    const starting = yield* Effect.forkChild(inSmallSteps(session.start));
                    yield* until(() => counts.open === steps + 1);
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    yield* inSmallSteps(session.stop);
                    yield* Fiber.join(starting);
                    yield* settle;
                    assert.isTrue(isIdle(yield* currentState), `state after ${steps} steps`);
                    assert.isNull(configs[configs.length - 1], `running after ${steps} steps`);
                }
                // The last ones came after the start.
                assert.isAbove(configs.filter(Boolean).length, 0);
                assert.strictEqual(counts.closed, 60);
            })
        );
    })
);

it.effect(
    'at any step of the end of the start a question is refused until the session shows that it listens',
    withFolder(folder => {
        let isOpen = Deferred.makeUnsafe<void>();
        const { provider, counts, asked } = makeFake({ open: Effect.suspend(() => Deferred.await(isOpen)) });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                for (let steps = 0; steps < 60; steps++) {
                    isOpen = Deferred.makeUnsafe();
                    const starting = yield* Effect.forkChild(inSmallSteps(session.start));
                    yield* until(() => counts.open === steps + 1);
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    const before = asked.length;
                    const { status } = yield* currentState;
                    yield* Effect.ignore(session.ask({ text: 'Why?', source: 'typed' }));
                    yield* Fiber.join(starting);
                    yield* settle;
                    assert.strictEqual(asked.length - before, status === 'listening' ? 1 : 0, `${status} after ${steps} steps`);
                    yield* session.stop;
                }
                // The first ones came before the end of the start, the last ones after it.
                assert.isAbove(asked.length, 0);
                assert.isBelow(asked.length, 60);
            })
        );
    })
);

it.effect(
    'a provider that opens after its session was stopped does not change the next session',
    withFolder(folder =>
        Effect.gen(function* () {
            const [first, second, isGone] = [yield* Deferred.make<void>(), yield* Deferred.make<void>(), yield* Deferred.make<void>()];
            let isOpen = first;
            const { provider, counts } = makeFake({ open: Effect.suspend(() => Deferred.await(isOpen)), close: Deferred.await(isGone) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    const configs = yield* followRunning;
                    yield* Effect.forkChild(session.start);
                    yield* until(() => counts.open === 1);
                    yield* Effect.forkChild(session.stop);
                    yield* settle;
                    isOpen = second;
                    const starting = yield* Effect.forkChild(session.start);
                    yield* until(() => counts.open === 2);

                    yield* Deferred.succeed(first, undefined);
                    yield* settle;
                    assert.deepStrictEqual(statusOf(yield* currentState), ['starting', 'Starting Fake...', false]);
                    assert.deepStrictEqual(configs, [null, null]);

                    yield* Deferred.succeed(second, undefined);
                    yield* Fiber.join(starting);
                    yield* settle;
                    assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Listening...', false]);
                    assert.deepStrictEqual(configs, [null, null, CONFIG]);
                }).pipe(Effect.ensuring(Deferred.succeed(isGone, undefined)))
            );
        })
    )
);

it.effect(
    'an error reported during the start does not make the open session look broken',
    withFolder(folder =>
        Effect.gen(function* () {
            const isOpen = yield* Deferred.make<void>();
            const { provider, counts } = makeFake({ open: Deferred.await(isOpen) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    const starting = yield* Effect.forkChild(session.start);
                    yield* until(() => counts.open === 1);
                    yield* session.report('No sound');
                    assert.deepStrictEqual(statusOf(yield* currentState), ['starting', 'No sound', true]);
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* Fiber.join(starting);
                    const state = yield* currentState;
                    assert.deepStrictEqual(statusOf(state), ['listening', 'Listening...', false]);
                    assert.deepStrictEqual([state.provider, state.model, state.startedAt], ['claude', 'claude-sonnet-5-6', 0]);
                })
            );
        })
    )
);

it.effect.each([
    // The next save would write everything again, but there is none.
    ['is shown, also when one was shown before', undefined, 'Could not open'],
    ['does not hide an error that is already there', 'No sound', 'No sound'],
] as const)('a save that fails after its session was stopped %s', ([, reported, expected]) =>
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        // In the way of the database.
        mkdirSync(join(folder, 'sessions.sqlite'), { recursive: true });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const events = yield* follow;
                yield* ask('one');
                yield* say('answer');
                yield* end;
                yield* until(() => events.some(({ event }) => event.type === 'status' && event.isError));
                yield* settle;
                const release = yield* holdFiles;
                yield* ask('two');
                yield* say('answer');
                yield* end;
                const stopping = yield* Effect.forkChild(session.stop);
                yield* settle;
                assert.deepStrictEqual(statusOf(yield* currentState), ['idle', '', false]);
                if (reported) yield* session.report(reported);
                yield* release;
                // The save is over when this returns.
                yield* Fiber.join(stopping);
                const { status, message, isError } = yield* currentState;
                assert.strictEqual(status, 'idle');
                assert.include(message, expected);
                assert.isTrue(isError);
            })
        );
    })()
);

it.effect(
    'a save that fails after its session was stopped shows nothing in the next session',
    withFolder(folder => {
        const { provider, say, end } = makeFake();
        // In the way of the database.
        mkdirSync(join(folder, 'sessions.sqlite'), { recursive: true });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                const release = yield* holdFiles;
                yield* ask('one');
                yield* say('answer');
                yield* end;
                const stopping = yield* Effect.forkChild(session.stop);
                yield* settle;
                const events = yield* follow;
                // It needs the files too, so it goes on right after the save has failed.
                const starting = yield* Effect.forkChild(session.start);
                yield* settle;
                yield* release;
                yield* Fiber.join(stopping);
                yield* Fiber.join(starting);
                yield* settle;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Listening...', false]);
                assert.deepStrictEqual(
                    events.map(({ event }) => event.type === 'snapshot' && event.state.status),
                    ['idle', 'starting', 'listening']
                );
            })
        );
    })
);

it.effect(
    'stop and erase also wait for an earlier session that is still closing',
    withFolder(folder =>
        Effect.gen(function* () {
            const isGone = yield* Deferred.make<void>();
            // The first one writes a file at the very end. The second one closes at once.
            let close = Effect.andThen(
                Deferred.await(isGone),
                Effect.sync(() => writeFileSync(join(folder, 'late'), ''))
            );
            const { provider, counts } = makeFake({ close: Effect.suspend(() => close) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    yield* (yield* Settings.Settings).update({ profile: 'exam' });
                    yield* session.start;
                    yield* Effect.forkChild(session.stop);
                    yield* settle;
                    close = Effect.void;
                    yield* session.start;
                    const stopping = yield* Effect.forkChild(session.stop);
                    const erasing = yield* Effect.forkChild(eraseAll);
                    yield* settle;
                    assert.deepStrictEqual(counts, { open: 2, closed: 1 });
                    assert.isUndefined(stopping.pollUnsafe());
                    yield* Deferred.succeed(isGone, undefined);
                    yield* Fiber.join(stopping);
                    yield* Fiber.join(erasing);
                    assert.strictEqual(counts.closed, 2);
                    assert.deepStrictEqual(readdirSync(folder), []);
                }).pipe(Effect.ensuring(Deferred.succeed(isGone, undefined)))
            );
        })
    )
);

it.effect(
    'nothing older than the first state comes after it',
    withFolder(folder =>
        withSession(
            folder,
            makeFake().provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.report('0');
                const seen: number[] = [];
                const add = (event: SessionEvent) =>
                    Effect.sync(
                        () =>
                            void (
                                event.type !== 'answer' &&
                                event.type !== 'sound' &&
                                seen.push(Number(event.type === 'snapshot' ? event.state.message : event.message))
                            )
                    );
                yield* Effect.forkChild(inSmallSteps(Stream.runForEach(session.events, add)));
                for (let index = 1; index <= 200; index++) {
                    yield* session.report(index.toString());
                    yield* Effect.yieldNow;
                }
                yield* Effect.repeat(settle, { times: 20 });
                // It subscribed in the middle and got every later one once.
                assert.isBelow(seen[0]!, 200);
                assert.deepStrictEqual(
                    seen,
                    Array.from({ length: 201 - seen[0]! }, (_, index) => seen[0]! + index)
                );
            })
        )
    )
);

it.effect(
    'own words that come while a question is sent go with the next one, and each only once',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                // A step later each time, so that one of them hits every place.
                const words = Array.from({ length: 40 }, (_, steps) => `word-${steps}.`);
                for (const [steps, word] of words.entries()) {
                    yield* Effect.forkChild(inSmallSteps(session.ask({ text: 'Why?', source: 'typed' })));
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    yield* session.addOwnWords(word);
                    yield* settle;
                }
                yield* ask('And?');
                // It repeats the interrupted ones.
                const last = asked[asked.length - 1]!;
                assert.deepStrictEqual(last.match(/word-\d+\./g), words);
            })
        );
    })
);

it.effect(
    'two questions at the same time send the own words only once',
    withFolder(folder => {
        const { provider, asked } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* session.addOwnWords('hello');
                const question = (text: string) => inSmallSteps(session.ask({ text, source: 'typed' }));
                yield* Effect.all([question('one'), question('two')], { concurrency: 'unbounded' });
                yield* settle;
                assert.strictEqual(asked[asked.length - 1], '[I said]: hello\n\none\ntwo');
            })
        );
    })
);

it.effect(
    'own words said while the session starts are kept, also when a question comes too early',
    withFolder(folder =>
        Effect.gen(function* () {
            const isOpen = yield* Deferred.make<void>();
            const { provider, counts, asked } = makeFake({ open: Deferred.await(isOpen) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    const starting = yield* Effect.forkChild(session.start);
                    yield* until(() => counts.open === 1);
                    yield* session.addOwnWords('hello');
                    assert.strictEqual((yield* Effect.flip(session.ask({ text: 'one', source: 'typed' }))).message, 'No session is running.');
                    yield* Deferred.succeed(isOpen, undefined);
                    yield* Fiber.join(starting);
                    yield* ask('two');
                    assert.deepStrictEqual(asked, ['[I said]: hello\n\ntwo']);
                })
            );
        })
    )
);

it.effect(
    'a question does not hide the reason why the session ends at the same time',
    withFolder(folder => {
        const { provider, fail } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                for (let steps = 0; steps < 40; steps++) {
                    yield* session.start;
                    yield* ask('one');
                    // A step later each time, so that one of them hits every place.
                    const asking = yield* Effect.forkChild(Effect.result(inSmallSteps(session.ask({ text: 'two', source: 'speech' }))));
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    yield* fail('signedOut');
                    yield* Fiber.join(asking);
                    yield* settle;
                    assert.deepStrictEqual(statusOf(yield* currentState), ['idle', 'message for signedOut', true], `after ${steps} steps`);
                }
            })
        );
    })
);

it.effect(
    'the first words of a new session are not held back by the last ones of the session before',
    withFolder(folder => {
        const { provider, say } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('one');
                yield* say('a');
                yield* TestClock.adjust('10 millis');
                yield* say('b');
                yield* session.stop;
                yield* session.start;
                const events = yield* follow;
                yield* ask('two');
                yield* TestClock.adjust('50 millis');
                yield* say('c');
                yield* TestClock.adjust('100 millis');
                assert.deepStrictEqual(
                    events.flatMap(({ at, event }) => (event.type === 'answer' ? [[at, event.answer.text]] : [])),
                    [[60, 'c']]
                );
            })
        );
    })
);

it.effect(
    'two stops at the same time both wait for the provider and close it once',
    withFolder(folder =>
        Effect.gen(function* () {
            const isGone = yield* Deferred.make<void>();
            const { provider, counts } = makeFake({ close: Deferred.await(isGone) });
            yield* withSession(
                folder,
                provider,
                Effect.gen(function* () {
                    const session = yield* Session.Session;
                    yield* session.start;
                    const stops = [yield* Effect.forkChild(session.stop), yield* Effect.forkChild(session.stop)];
                    yield* settle;
                    assert.deepStrictEqual(
                        stops.map(stop => stop.pollUnsafe()),
                        [undefined, undefined]
                    );
                    yield* Deferred.succeed(isGone, undefined);
                    yield* Fiber.joinAll(stops);
                    assert.deepStrictEqual(counts, { open: 1, closed: 1 });
                }).pipe(Effect.ensuring(Deferred.succeed(isGone, undefined)))
            );
        })
    )
);

it.effect(
    'a stop while another one is at any step returns only when the provider is closed',
    withFolder(folder => {
        const { provider, counts } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                for (let steps = 0; steps < 40; steps++) {
                    yield* session.start;
                    const other = yield* Effect.forkChild(inSmallSteps(session.stop));
                    yield* Effect.repeat(Effect.yieldNow, { times: steps });
                    yield* session.stop;
                    assert.strictEqual(counts.closed, steps + 1, `after ${steps} steps`);
                    yield* Fiber.join(other);
                }
            })
        );
    })
);

it.effect(
    'erasing during a start ends it, and nothing is written',
    withFolder(folder => {
        const { provider, counts } = makeFake({ open: Effect.never });
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                const configs = yield* followRunning;
                yield* (yield* Settings.Settings).update({ profile: 'exam' });
                const starting = yield* Effect.forkChild(session.start);
                yield* until(() => counts.open === 1);
                yield* eraseAll;
                yield* Fiber.join(starting);
                assert.deepStrictEqual(counts, { open: 1, closed: 1 });
                assert.isTrue(isIdle(yield* currentState));
                assert.deepStrictEqual(configs, [null, null]);
                assert.deepStrictEqual(readdirSync(folder), []);
            })
        );
    })
);

it.effect(
    'a stopped answer is done and saved, and one without text leaves nothing',
    withFolder(folder => {
        const { provider, say } = makeFake();
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                // Without a session it does nothing.
                yield* session.stopAnswer;
                yield* session.start;
                yield* ask('one');
                // Blanks are no answer.
                yield* say('\n');
                yield* TestClock.adjust('50 millis');
                yield* session.stopAnswer;
                yield* settle;
                const nothing = yield* currentState;
                assert.deepStrictEqual([nothing.status, nothing.message, nothing.asked, nothing.answers], ['listening', 'Listening...', null, []]);
                yield* ask('two');
                yield* say('so far');
                yield* session.stopAnswer;
                yield* until(() => savedAnswers(folder).length === 1);
                yield* settle;
                const { status, answers } = yield* currentState;
                assert.deepStrictEqual(
                    [status, ...answers.map(({ question, text, done }) => [question, text, done])],
                    ['listening', ['two', 'so far', true]]
                );
                assert.deepStrictEqual(
                    (yield* readRecord(folder)).conversationHistory.map(({ transcription, ai_response }) => [transcription, ai_response]),
                    [['two', 'so far']]
                );
            })
        );
    })
);

it.effect(
    'a provider that does not react to the stop starts again, and nothing looks as if it were answering',
    withFolder(folder => {
        const isOpen = Deferred.makeUnsafe<void>();
        let opens = 0;
        const { provider } = makeFake({ open: Effect.suspend(() => (++opens === 1 ? Effect.void : Deferred.await(isOpen))) });
        const stuck: Provider = { ...provider, open: input => Effect.map(provider.open(input), opened => ({ ...opened, interrupt: Effect.never })) };
        return withSession(
            folder,
            stuck,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('one');
                yield* session.stopAnswer;
                yield* settle;
                yield* TestClock.adjust('3 seconds');
                yield* settle;
                const restarting = yield* currentState;
                assert.deepStrictEqual(
                    [restarting.status, restarting.message, restarting.asked],
                    ['listening', 'Fake stopped. Starting it again...', null]
                );
                yield* Deferred.succeed(isOpen, undefined);
                yield* settle;
                assert.deepStrictEqual(statusOf(yield* currentState), ['listening', 'Listening...', false]);
            })
        );
    })
);

const FILE: OpenFile = { name: 'demo.ts', text: 'const a = 1;', version: '1' };
/** The result of reading can change, and each reading is counted. */
function makeEditor(result: Effect.Effect<OpenFile | undefined, AppError>) {
    const editor = { result, reads: 0 };
    const read = Effect.suspend(() => (editor.reads++, editor.result));
    return {
        editor,
        layer: Layer.effect(
            Editors,
            Effect.map(Editors, editors => ({ ...editors, read }))
        ).pipe(Layer.provide(noEditors)),
    };
}

it.effect(
    'the open file goes to the AI only when the user allows it, and is not saved with the call',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        const { editor, layer } = makeEditor(Effect.succeed(FILE));
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                const session = yield* Session.Session;
                yield* session.start;
                yield* ask('one');
                yield* say('A');
                yield* end;
                assert.deepStrictEqual(asked, ['one']);
                assert.strictEqual(editor.reads, 0);
                assert.notProperty((yield* currentState).answers[0], 'fileVersion');
                yield* session.stop;
                // Or the next call would have the same id.
                yield* TestClock.adjust('1 second');

                yield* (yield* Settings.Settings).update({ readOpenFile: true });
                yield* session.start;
                yield* ask('two');
                yield* say('B');
                assert.notProperty((yield* currentState).answers[0], 'fileVersion');
                yield* end;
                assert.include(asked[1], 'const a = 1;');
                assert.deepInclude((yield* currentState).answers[0], { question: 'two', text: 'B', fileVersion: '1' });
                yield* session.stop;
                yield* until(() => savedAnswers(folder).length === 2);
                const saved = yield* Effect.forEach(savedSessions(folder), id => Effect.flatMap(History.History, history => history.get(id)));
                assert.notInclude(JSON.stringify(saved), 'const a');
            }),
            layer
        );
    })
);

it.effect(
    'answers without the open file when it cannot be read, and says why once, and again after it could be read',
    withFolder(folder => {
        const { provider, asked, say, end } = makeFake();
        const tooLong = new AppError({ message: 'Too long.' });
        const { editor, layer } = makeEditor(tooLong);
        return withSession(
            folder,
            provider,
            Effect.gen(function* () {
                yield* (yield* Settings.Settings).update({ readOpenFile: true });
                yield* (yield* Session.Session).start;
                yield* ask('one');
                assert.deepStrictEqual(statusOf(yield* currentState), ['answering', 'Too long. It answers without the file.', true]);
                yield* say('A');
                yield* end;
                assert.isTrue((yield* currentState).isError);
                /** The next question is only sent once the answer before it is saved. */
                const askNext = Effect.fnUntraced(function* (count: number) {
                    yield* until(() => savedAnswers(folder).length === count - 1);
                    yield* ask(`${count}`);
                    yield* until(() => asked.length === count);
                    const status = statusOf(yield* currentState);
                    yield* say('A');
                    yield* end;
                    return status;
                });
                assert.deepStrictEqual(yield* askNext(2), ['answering', 'Answering...', false]);
                assert.deepStrictEqual(asked, ['one', '2']);
                editor.result = Effect.succeed(FILE);
                yield* askNext(3);
                editor.result = tooLong;
                assert.deepStrictEqual(yield* askNext(4), ['answering', 'Too long. It answers without the file.', true]);
            }),
            layer
        );
    })
);
