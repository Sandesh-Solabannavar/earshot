import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Result from 'effect/Result';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import { type Provider, ProviderError, type ProviderSession } from '../provider/Provider.ts';

const TEXT_LIMIT_MS = 30_000;
const OPEN_LIMIT = '30 seconds';
const INTERRUPT_LIMIT = '3 seconds';
// Adapters end their process within about 2 s.
const CLOSE_LIMIT = '5 seconds';
const MAX_TURNS = 20;
// Claude gets the prompt as one argument, and Linux allows 128 KiB for one.
const MAX_PROMPT_BYTES = 120_000;

export interface Question {
    readonly text: string;
    readonly jpeg?: Uint8Array | undefined;
    /** Typed, or a screenshot. Speech does not interrupt its answer. */
    readonly manual: boolean;
}

export type ConversationEvent =
    /** What the next text answers, with the interrupted questions before it. */
    | { readonly type: 'answering'; readonly question: string; readonly isScreen: boolean }
    | { readonly type: 'listening' }
    | { readonly type: 'restarting' }
    /** `text` is the full text so far. `replaces` is true once, when it takes the place of an unfinished answer. */
    | { readonly type: 'text'; readonly text: string; readonly replaces: boolean }
    | { readonly type: 'answered'; readonly question: string; readonly answer: string; readonly isScreen: boolean }
    /** Unless it is final, the conversation goes on listening. */
    | { readonly type: 'error'; readonly message: string; readonly isFinal: boolean };

/** One request to the provider and its answer. */
interface Turn {
    /** Everything it answers, with the interrupted questions before it. */
    readonly question: string;
    readonly jpeg: Uint8Array | undefined;
    readonly manual: boolean;
    /** An unfinished answer is on the screen. */
    readonly replaces: boolean;
    answer: string;
    /** When the time for more text is over. 0 before the first text. */
    textDeadline: number;
    isInterrupting: boolean;
    error: ProviderError | undefined;
}

type Message =
    | { readonly type: 'question'; readonly question: Question }
    | { readonly type: 'text'; readonly turn: Turn; readonly text: string }
    | { readonly type: 'ended'; readonly turn: Turn }
    | { readonly type: 'failed'; readonly turn: Turn; readonly error: ProviderError }
    /** The interrupt has returned and the answer has ended. */
    | { readonly type: 'interrupted'; readonly turn: Turn; readonly wasCutShort: boolean };

interface FinishedTurn {
    readonly question: string;
    readonly answer: string;
}

const restartPrompt = (systemPrompt: string, turns: ReadonlyArray<FinishedTurn>) => {
    const lines = turns.map(turn => `[Interviewer]: ${turn.question.trim()}\n[Your answer]: ${turn.answer.trim()}`);
    for (let first = 0; first < lines.length; first++) {
        const conversation = lines.slice(first).join('\n\n');
        const prompt = `${systemPrompt}\n\nThe connection was lost and is back. This was said before:\n\n${conversation}\n\nContinue from here.`;
        if (Buffer.byteLength(prompt) <= MAX_PROMPT_BYTES) return prompt;
    }
    return systemPrompt;
};

/** Answers questions through one provider. One fiber handles all messages in order, so questions and answers cannot race. */
export const makeConversation = Effect.fn('Conversation.make')(function* (options: {
    readonly provider: Provider;
    readonly model: string;
    readonly effort: string | null;
    readonly systemPrompt: string;
    readonly onEvent: (event: ConversationEvent) => Effect.Effect<void>;
}) {
    const { provider, model, effort, systemPrompt, onEvent } = options;
    const messages = yield* Queue.unbounded<Message>();
    // Made before the fiber below, so that closing the conversation ends the fiber first and it cannot restart anything.
    const sessions = yield* Effect.flatMap(Effect.scope, Scope.fork);

    let scope = yield* Scope.fork(sessions);
    /** An unexpected exception. It could quote a question, so it is dropped. */
    const catchUnexpected = (message: string) => Effect.catchDefect(() => new ProviderError({ kind: 'stopped', message }));
    const noStart = new ProviderError({ kind: 'stopped', message: `${provider.name} did not start within 30 seconds. Try again.` });
    const noAnswer = new ProviderError({
        kind: 'stopped',
        message: `${provider.name} stopped answering. Check your internet connection, then start a new session.`,
    });
    const open = (prompt: string) =>
        Effect.suspend(() => provider.open({ model, effort, systemPrompt: prompt })).pipe(
            catchUnexpected(`${provider.name} could not start. Try again.`),
            Scope.provide(scope),
            Effect.timeoutOrElse({ duration: OPEN_LIMIT, orElse: () => Effect.fail(noStart) })
        );
    let session = yield* open(systemPrompt).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
    let active: Turn | undefined;
    let answering: Fiber.Fiber<unknown> | undefined;
    let waiting: ReadonlyArray<Question> = [];
    let finished: ReadonlyArray<FinishedTurn> = [];
    let hasRestarted = false;

    const stopped = (turn: Turn) => Queue.offer(messages, { type: 'failed', turn, error: noAnswer });

    // The untraced functions below run for every question or piece of text.
    const watchText = Effect.fnUntraced(function* (turn: Turn) {
        let left = TEXT_LIMIT_MS;
        while (left > 0) {
            yield* Effect.sleep(left);
            left = turn.textDeadline - (yield* Clock.currentTimeMillis);
        }
        yield* stopped(turn);
    });

    const run = Effect.fnUntraced(function* (turn: Turn, input: Parameters<ProviderSession['ask']>[0]) {
        yield* Effect.forkChild(watchText(turn));
        yield* Stream.suspend(() => session.ask(input)).pipe(
            Stream.runForEach(text =>
                Effect.gen(function* () {
                    turn.textDeadline = (yield* Clock.currentTimeMillis) + TEXT_LIMIT_MS;
                    yield* Queue.offer(messages, { type: 'text', turn, text });
                })
            ),
            catchUnexpected(`${provider.name} stopped.`),
            Effect.matchEffect({
                onSuccess: () => Queue.offer(messages, { type: 'ended', turn }),
                onFailure: error => Queue.offer(messages, { type: 'failed', turn, error }),
            })
        );
    });

    /** Sends what is waiting. It continues `unfinished`, which is sent again if the provider does not know it. */
    const send = Effect.fnUntraced(function* (unfinished?: Turn, isUnknown = false) {
        const questions = waiting;
        if (questions.length === 0 && !unfinished) return;
        waiting = [];
        const texts = questions.map(question => question.text);
        const jpeg = questions.findLast(question => question.jpeg)?.jpeg;
        const turn: Turn = {
            question: (unfinished ? [unfinished.question, ...texts] : texts).join('\n'),
            jpeg: jpeg ?? unfinished?.jpeg,
            manual: Boolean(unfinished?.manual) || questions.some(question => question.manual),
            replaces: Boolean(unfinished && (unfinished.answer || unfinished.replaces)),
            answer: '',
            textDeadline: 0,
            isInterrupting: false,
            error: undefined,
        };
        active = turn;
        yield* onEvent({ type: 'answering', question: turn.question, isScreen: turn.jpeg !== undefined });
        const input = isUnknown ? { text: turn.question, jpeg: turn.jpeg } : { text: texts.join('\n'), jpeg };
        // Started at once, so that the provider gets the question before an interrupt.
        answering = yield* Effect.forkIn(run(turn, input), scope, { startImmediately: true });
    });

    const interrupt = Effect.fnUntraced(function* (turn: Turn) {
        turn.isInterrupting = true;
        yield* Effect.forkIn(Effect.andThen(Effect.sleep(INTERRUPT_LIMIT), stopped(turn)), scope);
        const ended = answering ? Fiber.await(answering) : Effect.void;
        yield* session.interrupt.pipe(
            Effect.tap(ended),
            Effect.flatMap(wasCutShort => Queue.offer(messages, { type: 'interrupted', turn, wasCutShort })),
            Effect.forkIn(scope)
        );
    });

    const stop = Effect.fn('Conversation.stop')(function* (error: ProviderError) {
        yield* Queue.shutdown(messages);
        const isSilent = error === noAnswer || error === noStart;
        // What a process wrote before it stopped is not made for the user and could contain a question.
        const stoppedAgain = isSilent ? noAnswer.message : `${provider.name} stopped again. Start a new session.`;
        const message = error.kind === 'stopped' ? stoppedAgain : error.message;
        yield* onEvent({ type: 'error', message, isFinal: true });
        yield* Scope.close(scope, Exit.void);
    });

    const restart = Effect.fn('Conversation.restart')(function* (turn: Turn) {
        hasRestarted = true;
        yield* onEvent({ type: 'restarting' });
        const closing = yield* Effect.forkIn(Scope.close(scope, Exit.void), sessions, { startImmediately: true });
        yield* Effect.timeoutOption(Fiber.await(closing), CLOSE_LIMIT);

        scope = yield* Scope.fork(sessions);
        const opened = yield* Effect.result(open(restartPrompt(systemPrompt, finished)));
        if (Result.isFailure(opened)) return yield* stop(opened.failure);
        session = opened.success;
        // Everything else in the queue came from the old session.
        const missed = yield* Queue.clear(messages);
        waiting = [...waiting, ...missed.flatMap(message => (message.type === 'question' ? [message.question] : []))];
        yield* send(turn, true);
    });

    const finish = Effect.fnUntraced(function* (turn: Turn, error?: ProviderError, wasCutShort = false) {
        active = undefined;
        if (error) {
            if (error.kind === 'stopped' && !hasRestarted) return yield* restart(turn);
            if (error.kind !== 'usageLimit' && error.kind !== 'toolAttempt' && error.kind !== 'failed') return yield* stop(error);
            yield* onEvent({ type: 'error', message: error.message, isFinal: false });
            return yield* send();
        }
        if (wasCutShort) return yield* send(turn, !provider.remembersInterrupted);
        if (!turn.answer.trim()) {
            yield* onEvent({ type: 'error', message: `${provider.name} gave no answer.`, isFinal: false });
            return yield* send();
        }
        hasRestarted = false;
        finished = [...finished, { question: turn.question, answer: turn.answer }].slice(-MAX_TURNS);
        yield* onEvent({ type: 'answered', question: turn.question, answer: turn.answer, isScreen: turn.jpeg !== undefined });
        if (waiting.length === 0) return yield* onEvent({ type: 'listening' });
        yield* send();
    });

    const handle = Effect.fnUntraced(function* (message: Message) {
        if (message.type === 'question') {
            waiting = [...waiting, message.question];
            if (!active) return yield* send();
            if (!active.isInterrupting && (message.question.manual || !active.manual)) yield* interrupt(active);
            return;
        }
        const { turn } = message;
        // A limit can run out after its turn is over.
        if (turn !== active) return;
        if (message.type === 'text') {
            const replaces = turn.replaces && turn.answer === '';
            turn.answer += message.text;
            return yield* onEvent({ type: 'text', text: turn.answer, replaces });
        }
        if (message.type === 'interrupted') return yield* finish(turn, turn.error, message.wasCutShort);
        const error = message.type === 'failed' ? message.error : undefined;
        // The next question has to wait for the interrupt, or that would hit its answer.
        if (turn.isInterrupting && error?.kind !== 'stopped') turn.error = error;
        else yield* finish(turn, error);
    });

    // Shutting the queue down ends this fiber and makes `ask` return false.
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(messages), handle)));
    yield* Effect.addFinalizer(() => Queue.shutdown(messages));

    return { ask: (question: Question) => Queue.offer(messages, { type: 'question', question }) };
});
