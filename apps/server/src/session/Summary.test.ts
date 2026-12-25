import type { SessionRecord } from '@earshot/contracts';
import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { vi } from 'vitest';
import { settle, storage, withFolder } from '../../test/storage.ts';
import { type Provider, ProviderError } from '../provider/Provider.ts';
import * as Providers from '../provider/Providers.ts';
import * as History from '../storage/History.ts';
import * as Settings from '../storage/Settings.ts';
import { SUMMARY_REQUEST } from './prompts.ts';
import * as Summary from './Summary.ts';

const FALLBACK = { provider: 'codex', model: 'gpt-x', effort: 'low' } as const;
const call: SessionRecord = {
    ...{ sessionId: '1', createdAt: 1, lastUpdated: 9, profile: 'sales', customPrompt: 'We sell desks.' },
    conversationHistory: [
        { timestamp: 2, transcription: 'What does it cost?', ai_response: 'It depends on the size.' },
        { timestamp: 6, transcription: '[I said]: I will send a price.\n\nBy Friday?', ai_response: 'Friday works.' },
    ],
    screenAnalysisHistory: [{ timestamp: 4, prompt: 'The long prompt', response: 'A floor plan.', model: 'm' }],
};

const makeFake = (id: Provider['id'], answer: Stream.Stream<string, ProviderError>) => {
    const asked: { readonly systemPrompt: string; readonly text: string; readonly model: string }[] = [];
    const counts = { closed: 0 };
    const provider: Provider = {
        ...{ id, name: id, signInCommand: null, remembersInterrupted: true },
        usage: () => Effect.succeed(null),
        check: Effect.succeed([]),
        open: ({ systemPrompt, model }) =>
            Effect.as(
                Effect.addFinalizer(() => Effect.sync(() => void counts.closed++)),
                { ask: ({ text }) => (asked.push({ systemPrompt, text, model }), answer), interrupt: Effect.succeed(true) }
            ),
    };
    return { provider, asked, counts };
};
const failing = (kind: ProviderError['kind'], message: string) => Stream.fail(new ProviderError({ kind, message }));

const withSummary = <E>(
    providers: ReadonlyArray<Provider>,
    test: Effect.Effect<void, E, Summary.Summary | Layer.Success<ReturnType<typeof storage>>>
) =>
    withFolder(folder =>
        test.pipe(
            Effect.provide(
                Summary.layer.pipe(
                    Layer.provideMerge(Layer.effect(Providers.Providers, Providers.make(providers))),
                    Layer.provideMerge(storage(folder))
                )
            )
        )
    );
const saved = Effect.flatMap(History.History, ({ get }) => Effect.map(get('1'), ({ summary }) => summary));
const save = (change: Partial<SessionRecord> = {}) => Effect.flatMap(History.History, history => history.save({ ...call, ...change }));
const write = Effect.flatMap(Summary.Summary, summary => summary.write('1'));

const claude = makeFake('claude', Stream.make('## Summary\n', '- They want desks.'));
it.effect(
    'sends the whole call in its order with the notes for it, and saves the text with the call',
    withSummary(
        [claude.provider],
        Effect.gen(function* () {
            yield* save();
            assert.strictEqual(yield* write, '## Summary\n- They want desks.');
            assert.strictEqual(yield* saved, '## Summary\n- They want desks.');
            const [{ text, systemPrompt, model }] = claude.asked as [(typeof claude.asked)[0]];
            const parts = [
                'We sell desks.',
                'What does it cost?',
                'It depends on the size.',
                'A floor plan.',
                'I will send a price.',
                'Friday works.',
            ];
            assert.deepStrictEqual(
                parts.toSorted((a, b) => text.indexOf(a) - text.indexOf(b)),
                parts
            );
            for (const part of parts) assert.include(text, part);
            assert.notInclude(text, 'The long prompt');
            // Without a request at the end, a model took a long call for a message without a task.
            assert.isTrue(text.endsWith(`\n\n-----\n\n${SUMMARY_REQUEST}`));
            assert.include(systemPrompt, '## Follow-up email');
            assert.strictEqual(model, 'claude-sonnet-5-6');
            assert.strictEqual(claude.counts.closed, 1);
        })
    )
);

const withText = makeFake('claude', Stream.make('- All of it.'));
it.effect(
    'sends the full text too when there is one, also of a call without an answer',
    withSummary(
        [withText.provider],
        Effect.gen(function* () {
            const fullText = [
                { timestamp: 2, isOwn: false, text: 'We need forty desks.' },
                { timestamp: 3, isOwn: true, text: 'By when?' },
            ];
            yield* save({ conversationHistory: [], screenAnalysisHistory: [], fullText });
            yield* write;
            yield* save({ fullText });
            yield* write;
            const [alone, both] = withText.asked.map(({ text }) => text);
            assert.include(alone, '[Heard]: We need forty desks.\n[I said]: By when?');
            assert.notInclude(alone, 'suggested');
            assert.include(both, '[Heard]: We need forty desks.\n[I said]: By when?');
            assert.include(both, 'It depends on the size.');
        })
    )
);

const forExam = makeFake('claude', Stream.make('- Biology.'));
it.effect(
    'an exam gets no next steps and no email',
    withSummary(
        [forExam.provider],
        Effect.gen(function* () {
            yield* save({ profile: 'exam' });
            yield* write;
            assert.include(forExam.asked[0]!.systemPrompt, '## Summary');
            assert.notMatch(forExam.asked[0]!.systemPrompt, /## (Next|Follow)/);
        })
    )
);

const usedUp = makeFake('claude', failing('usageLimit', 'Claude has no usage left.'));
const other = makeFake('codex', Stream.make('- From the fallback.'));
it.effect(
    'the fallback model writes it when the usage of the default one has run out, but only if there is one',
    withSummary(
        [usedUp.provider, other.provider],
        Effect.gen(function* () {
            yield* save();
            assert.strictEqual((yield* Effect.flip(write)).message, 'Claude has no usage left.');
            assert.lengthOf(other.asked, 0);
            yield* (yield* Settings.Settings).update({ fallbackModel: FALLBACK });
            assert.strictEqual(yield* write, '- From the fallback.');
            assert.deepStrictEqual(
                other.asked.map(({ model }) => model),
                ['gpt-x']
            );
        })
    )
);

it.effect.each([
    ['a sign-in that is gone', failing('signedOut', 'Claude is signed out.'), 'Claude is signed out.'],
    // What a process wrote can hold a part of the call.
    ['a process that stopped', failing('stopped', 'What does it cost?'), 'claude stopped. Try again.'],
    ['an unexpected exception', Stream.die(new Error('What does it cost?')), 'claude stopped. Try again.'],
    ['an empty text', Stream.make(' \n'), 'claude wrote nothing. Try again.'],
] as const)('after %s it says why, and the old summary stays', ([, answer, message]) =>
    withSummary(
        [makeFake('claude', answer).provider, makeFake('codex', Stream.make('- Wrong.')).provider],
        Effect.gen(function* () {
            yield* save();
            yield* (yield* Settings.Settings).update({ fallbackModel: FALLBACK });
            yield* (yield* History.History).saveSummary('1', '- Old.');
            assert.strictEqual((yield* Effect.flip(write)).message, message);
            assert.strictEqual(yield* saved, '- Old.');
        })
    )()
);

const silent = makeFake('claude', Stream.never);
it.effect(
    'it ends when nobody waits for it any more, when an erase stops it, and after 3 minutes',
    withSummary(
        [silent.provider],
        Effect.gen(function* () {
            const { stop } = yield* Summary.Summary;
            yield* save();
            const start = Effect.forkChild(Effect.exit(write));
            const isAsked = (count: number) =>
                Effect.promise(() => vi.waitUntil(() => silent.asked.length === count, { interval: 5, timeout: 3000 }));

            const left = yield* start;
            yield* isAsked(1);
            yield* Fiber.interrupt(left);
            assert.strictEqual(silent.counts.closed, 1);

            const erased = yield* start;
            yield* isAsked(2);
            yield* stop;
            assert.strictEqual(silent.counts.closed, 2);
            assert.isTrue((yield* Fiber.join(erased))._tag === 'Failure');

            const slow = yield* Effect.forkChild(Effect.flip(write));
            yield* isAsked(3);
            yield* TestClock.adjust('3 minutes');
            assert.include((yield* Fiber.join(slow)).message, 'took too long');
            yield* settle;
            assert.strictEqual(silent.counts.closed, 3);
            assert.isUndefined(yield* saved);
        })
    )
);
