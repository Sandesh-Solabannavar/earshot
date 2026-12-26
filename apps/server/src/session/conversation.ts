import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Result from 'effect/Result';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import type { OpenFile } from '@earshot/contracts/editorLink';
import { describeUnexpected, Log } from '../log.ts';
import { type Provider, ProviderError, type ProviderSession } from '../provider/Provider.ts';
import { canHoldFile, openFilePrompt } from './prompts.ts';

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
    /** Only for a request about the call itself, such as a recap: what the user sees in place of the text. It never cuts into an answer, and gives way to a question of the user. */
    readonly aside?: string | undefined;
    readonly jpeg?: Uint8Array | undefined;
    /** Typed, or a screenshot. Speech does not interrupt its answer. */
    readonly manual: boolean;
}

export type ConversationEvent =
    /** What the next text answers, with the interrupted questions before it. */
    | { readonly type: 'answering'; readonly question: string; readonly isScreen: boolean; readonly isAside: boolean }
    | { readonly type: 'listening' }
    /** `isAnswering` is false when the question was stopped, and only the process has to come back. */
    | { readonly type: 'restarting'; readonly isAnswering: boolean }
    /** The usage has run out, and the fallback opens. An error says when it could not. */
    | { readonly type: 'switching' }
    /** The fallback has the question now. It answers until the end. */
    | { readonly type: 'switched' }
    /** `text` is the full text so far. `replaces` is true once, when it takes the place of an unfinished answer. */
    | { readonly type: 'text'; readonly text: string; readonly replaces: boolean }
    | {
          readonly type: 'answered';
          readonly question: string;
          readonly answer: string;
          readonly isScreen: boolean;
          /** Of the open file that went with the question. Never for a stopped answer: a part of the file must not take its place. */
          readonly fileVersion: string | undefined;
      }
    /** Unless it is final, the conversation goes on listening. */
    | { readonly type: 'error'; readonly message: string; readonly isFinal: boolean };

export interface Answerer {
    readonly provider: Provider;
    readonly model: string;
    readonly effort: string | null;
}

/** One request to the provider and its answer. */
interface Turn {
    /** Everything it answers, with the interrupted questions before it. */
    readonly text: string;
    /** The same, as the user sees it. */
    readonly question: string;
    readonly jpeg: Uint8Array | undefined;
    readonly manual: boolean;
    readonly isAside: boolean;
    /** What was open in the editor when it was sent. */
    file: OpenFile | undefined;
    /** The unfinished answer that is on the screen, or empty. */
    readonly before: string;
    answer: string;
    /** When the time for more text is over. 0 before the first text. */
    textDeadline: number;
    readonly startedAt: number;
    /** When its first text came. */
    firstTextAt: number | undefined;
    isInterrupting: boolean;
    /** The user wants no more of it. What is there counts as the answer. */
    isStopped: boolean;
    error: ProviderError | undefined;
}

type Message =
    | { readonly type: 'question'; readonly question: Question }
    | { readonly type: 'stop' }
    | { readonly type: 'text'; readonly turn: Turn; readonly text: string }
    | { readonly type: 'ended'; readonly turn: Turn }
    | { readonly type: 'failed'; readonly turn: Turn; readonly error: ProviderError }
    /** The interrupt has returned and the answer has ended. */
    | { readonly type: 'interrupted'; readonly turn: Turn; readonly wasCutShort: boolean };

interface FinishedTurn {
    readonly question: string;
    readonly answer: string;
}

/** What of its answer is on the screen. */
const textOf = ({ answer, before }: Turn) => (answer.trim() ? answer : before);
const describeTurn = ({ question, answer }: FinishedTurn) => `[Interviewer]: ${question.trim()}\n[Your answer]: ${answer.trim()}`;

const restartPrompt = (systemPrompt: string, turns: ReadonlyArray<FinishedTurn>) => {
    const lines = turns.map(describeTurn);
    for (let first = 0; first < lines.length; first++) {
        const conversation = lines.slice(first).join('\n\n');
        const prompt = `${systemPrompt}\n\nThe connection was lost and is back. This was said before:\n\n${conversation}\n\nContinue from here.`;
        if (Buffer.byteLength(prompt) <= MAX_PROMPT_BYTES) return prompt;
    }
    return systemPrompt;
};

/** The session can be asked again after these. */
const canGoOn = ({ kind }: ProviderError) => kind === 'usageLimit' || kind === 'toolAttempt' || kind === 'failed';

/** For the log. */
const nameOf = ({ provider, model }: Answerer) => ({ provider: provider.id, model });

const noStart = ({ name }: Provider) => `${name} did not start within 30 seconds. Try again.`;
const noAnswer = ({ name }: Provider) => `${name} stopped answering. Check your internet connection, then start a new session.`;

/** Answers questions through one provider, and through the fallback once the usage of that one has run out. One fiber handles all messages in order, so questions and answers cannot race. */
export const makeConversation = Effect.fn('Conversation.make')(function* (
    options: Answerer & {
        readonly fallback?: Answerer | undefined;
        readonly systemPrompt: string;
        /** What is open in the editor, when the AI may read it. */
        readonly readFile?: Effect.Effect<OpenFile | undefined>;
        readonly onEvent: (event: ConversationEvent) => Effect.Effect<void>;
    }
) {
    const { systemPrompt, readFile = Effect.succeed(undefined), onEvent } = options;
    const log = yield* Log;
    let answerer: Answerer = options;
    /** Undefined without one, and after it was tried. */
    let fallback = options.fallback;
    const messages = yield* Queue.unbounded<Message>();
    // Made before the fiber below, so that closing the conversation ends the fiber first and it cannot restart anything.
    const sessions = yield* Effect.flatMap(Effect.scope, Scope.fork);

    let scope = yield* Scope.fork(sessions);
    /** An unexpected exception. It could quote a question, so its words are dropped. */
    const catchUnexpected = (message: string) =>
        Effect.catchDefect(defect => {
            log(describeUnexpected('ai', defect));
            return new ProviderError({ kind: 'stopped', message });
        });
    const open = ({ provider, model, effort }: Answerer, prompt: string, scope: Scope.Scope) =>
        Effect.suspend(() => provider.open({ model, effort, systemPrompt: prompt })).pipe(
            catchUnexpected(`${provider.name} could not start. Try again.`),
            Scope.provide(scope),
            Effect.timeoutOrElse({
                duration: OPEN_LIMIT,
                orElse: () => Effect.fail(new ProviderError({ kind: 'stopped', message: noStart(provider) })),
            })
        );
    let session = yield* open(answerer, systemPrompt, scope).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
    let active: Turn | undefined;
    let answering: Fiber.Fiber<unknown> | undefined;
    let waiting: ReadonlyArray<Question> = [];
    let finished: ReadonlyArray<FinishedTurn> = [];
    /** Stopped answers that the session does not know. They go with the next question. */
    let forgotten: ReadonlyArray<FinishedTurn> = [];
    /** The version of the file that the session knows. */
    let knownFile: string | undefined;
    let hasRestarted = false;

    const stopped = (turn: Turn) =>
        Queue.offer(messages, { type: 'failed', turn, error: new ProviderError({ kind: 'stopped', message: noAnswer(answerer.provider) }) });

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
            catchUnexpected(`${answerer.provider.name} stopped.`),
            Effect.matchEffect({
                onSuccess: () => Queue.offer(messages, { type: 'ended', turn }),
                onFailure: error => Queue.offer(messages, { type: 'failed', turn, error }),
            })
        );
    });

    /** Sends what is waiting. It continues `unfinished`, which is sent again if the provider does not know it. */
    const send = Effect.fnUntraced(function* (unfinished?: Turn, isUnknown = false) {
        // An aside is only sent alone.
        const real = waiting.filter(({ aside }) => aside === undefined);
        const questions = unfinished || real.length > 0 ? real : waiting;
        if (questions.length === 0 && !unfinished) return;
        waiting = [];
        const texts = questions.map(question => question.text);
        const jpeg = questions.findLast(question => question.jpeg)?.jpeg;
        const shown = questions.map(({ text, aside = text }) => aside);
        const turn: Turn = {
            text: (unfinished ? [unfinished.text, ...texts] : texts).join('\n'),
            question: (unfinished ? [unfinished.question, ...shown] : shown).join('\n'),
            jpeg: jpeg ?? unfinished?.jpeg,
            manual: Boolean(unfinished?.manual) || questions.some(question => question.manual),
            isAside: unfinished?.isAside ?? real.length === 0,
            file: undefined,
            before: unfinished ? textOf(unfinished) : '',
            answer: '',
            textDeadline: 0,
            startedAt: yield* Clock.currentTimeMillis,
            firstTextAt: undefined,
            isInterrupting: false,
            isStopped: false,
            error: undefined,
        };
        active = turn;
        yield* onEvent({ type: 'answering', question: turn.question, isScreen: turn.jpeg !== undefined, isAside: turn.isAside });
        // Only now, so that it is the one the user sees. It never goes into the question, which is saved with the call.
        turn.file = turn.isAside ? undefined : yield* readFile;
        const file = turn.file ? `${openFilePrompt(turn.file, turn.file.version === knownFile)}\n\n` : '';
        const known = forgotten.length === 0 ? '' : `This was said before:\n\n${forgotten.map(describeTurn).join('\n\n')}\n\nNow answer this:\n\n`;
        const input = isUnknown ? { text: file + known + turn.text, jpeg: turn.jpeg } : { text: file + known + texts.join('\n'), jpeg };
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
        const { provider } = answerer;
        const isSilent = error.message === noAnswer(provider) || error.message === noStart(provider);
        // What a process wrote before it stopped is not made for the user and could contain a question.
        const stoppedAgain = isSilent ? noAnswer(provider) : `${provider.name} stopped again. Start a new session.`;
        const message = error.kind === 'stopped' ? stoppedAgain : error.message;
        yield* onEvent({ type: 'error', message, isFinal: true });
        yield* Scope.close(scope, Exit.void);
    });

    const keep = (turn: Turn, answer: string, fileVersion?: string) => {
        finished = [...finished, { question: turn.question, answer }].slice(-MAX_TURNS);
        return onEvent({ type: 'answered', question: turn.question, answer, isScreen: turn.jpeg !== undefined, fileVersion });
    };
    const keepStopped = (turn: Turn, isForgotten: boolean) => {
        const answer = textOf(turn);
        if (!answer.trim()) return Effect.void;
        if (isForgotten) forgotten = [...forgotten, { question: turn.question, answer }].slice(-MAX_TURNS);
        return keep(turn, answer);
    };
    const goOn = Effect.suspend(() => (waiting.length === 0 ? onEvent({ type: 'listening' }) : send()));

    /** Takes what came while nobody read the messages. True when the user has stopped the answer. */
    const catchUp = Effect.map(Queue.clear(messages), missed => {
        waiting = [...waiting, ...missed.flatMap(message => (message.type === 'question' ? [message.question] : []))];
        return missed.some(({ type }) => type === 'stop');
    });

    /** Goes on in another session, which does not know the turn. Without one it only listens. */
    const resume = Effect.fnUntraced(function* (opened: ProviderSession, turn: Turn | undefined) {
        session = opened;
        forgotten = [];
        knownFile = undefined;
        // Everything else in the queue came from the old session.
        const isStopped = yield* catchUp;
        if (!turn) return yield* goOn;
        if (!isStopped && !(turn.isAside && waiting.length > 0)) return yield* send(turn, true);
        yield* keepStopped(turn, true);
        yield* goOn;
    });

    const restart = Effect.fn('Conversation.restart')(function* (turn?: Turn) {
        hasRestarted = true;
        yield* onEvent({ type: 'restarting', isAnswering: turn !== undefined });
        const closing = yield* Effect.forkIn(Scope.close(scope, Exit.void), sessions, { startImmediately: true });
        yield* Effect.timeoutOption(Fiber.await(closing), CLOSE_LIMIT);

        scope = yield* Scope.fork(sessions);
        const opened = yield* Effect.result(open(answerer, restartPrompt(systemPrompt, finished), scope));
        log({ event: 'restart', isOk: Result.isSuccess(opened), ...nameOf(answerer) });
        if (Result.isFailure(opened)) return yield* stop(opened.failure);
        yield* resume(opened.success, turn);
    });

    const switchTo = Effect.fn('Conversation.switchTo')(function* (next: Answerer, turn: Turn) {
        fallback = undefined;
        yield* onEvent({ type: 'switching' });
        const nextScope = yield* Scope.fork(sessions);
        const opened = yield* Effect.result(open(next, restartPrompt(systemPrompt, finished), nextScope));
        log({ event: 'fallback', isOk: Result.isSuccess(opened), ...nameOf(next) });
        const unused = Result.isFailure(opened) ? nextScope : scope;
        yield* Effect.forkIn(Scope.close(unused, Exit.void), sessions, { startImmediately: true });
        if (Result.isFailure(opened)) {
            if (yield* catchUp) {
                yield* keepStopped(turn, false);
                return yield* goOn;
            }
            const { kind, message } = opened.failure;
            // The words of a process are not made for the user here either.
            const reason = kind === 'stopped' ? `${next.provider.name} could not start.` : message;
            const failure = `Your default model is out of usage, and the fallback model could not take over: ${reason}`;
            yield* onEvent({ type: 'error', message: failure, isFinal: false });
            return yield* send();
        }
        scope = nextScope;
        answerer = next;
        hasRestarted = false;
        yield* resume(opened.success, turn);
        yield* onEvent({ type: 'switched' });
    });

    const logAnswer = (turn: Turn, error: ProviderError | undefined, wasCutShort: boolean, now: number) => {
        const isSilent = error?.message === noAnswer(answerer.provider);
        const withoutError = turn.isStopped ? 'cancelled' : wasCutShort ? 'interrupted' : turn.answer.trim() ? 'answered' : 'empty';
        log({
            event: 'answer',
            kind: turn.jpeg ? 'screen' : turn.isAside ? 'aside' : 'question',
            isManual: turn.manual,
            firstMs: turn.firstTextAt === undefined ? null : turn.firstTextAt - turn.startedAt,
            ms: now - turn.startedAt,
            result: isSilent ? 'silent' : (error?.kind ?? withoutError),
            ...nameOf(answerer),
        });
    };

    const finish = Effect.fnUntraced(function* (turn: Turn, error?: ProviderError, wasCutShort = false) {
        logAnswer(turn, error, wasCutShort, yield* Clock.currentTimeMillis);
        active = undefined;
        // The provider knows this turn, and with it what was said before.
        if (!error && (!wasCutShort || answerer.provider.remembersInterrupted)) {
            forgotten = [];
            knownFile = turn.file?.version ?? knownFile;
        }
        if (turn.isStopped) {
            yield* keepStopped(turn, wasCutShort && !answerer.provider.remembersInterrupted);
            if (error?.kind === 'stopped') return yield* restart();
            // Nobody waits for this answer any more, so nobody needs to know why it failed.
            if (!error || canGoOn(error)) return yield* goOn;
            return yield* stop(error);
        }
        if (error) {
            if (error.kind === 'stopped' && !hasRestarted) return yield* restart(turn);
            if (error.kind === 'usageLimit' && fallback) return yield* switchTo(fallback, turn);
            if (!canGoOn(error)) return yield* stop(error);
            yield* onEvent({ type: 'error', message: error.message, isFinal: false });
            return yield* send();
        }
        if (wasCutShort) return yield* send(turn, !answerer.provider.remembersInterrupted);
        if (!turn.answer.trim()) {
            yield* onEvent({ type: 'error', message: `${answerer.provider.name} gave no answer.`, isFinal: false });
            return yield* send();
        }
        hasRestarted = false;
        yield* keep(turn, turn.answer, turn.file && canHoldFile(turn.answer, turn.file) ? turn.file.version : undefined);
        yield* goOn;
    });

    const handle = Effect.fnUntraced(function* (message: Message) {
        if (message.type === 'question') {
            if (active && message.question.aside !== undefined) return;
            waiting = [...waiting, message.question];
            if (!active) return yield* send();
            if (active.isAside && message.question.manual) active.isStopped = true;
            if (!active.isInterrupting && (message.question.manual || !active.manual)) yield* interrupt(active);
            return;
        }
        if (message.type === 'stop') {
            if (!active) return;
            active.isStopped = true;
            if (!active.isInterrupting) yield* interrupt(active);
            return;
        }
        const { turn } = message;
        // A limit can run out after its turn is over.
        if (turn !== active) return;
        if (message.type === 'text') {
            const replaces = turn.before !== '' && turn.answer === '';
            turn.firstTextAt ??= yield* Clock.currentTimeMillis;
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

    return {
        ask: (question: Question) => Queue.offer(messages, { type: 'question', question }),
        /** Ends the answer that is on its way and keeps its text. Does nothing without one. */
        stopAnswer: Queue.offer(messages, { type: 'stop' }),
    };
});
