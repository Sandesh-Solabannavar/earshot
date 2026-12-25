import {
    type Answer,
    AppError,
    type HeardLine,
    type ModelChoice,
    type SessionEvent,
    type SessionRecord,
    type SessionState,
    type Settings as AppSettings,
    type Usage,
} from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as FiberSet from 'effect/FiberSet';
import * as Latch from 'effect/Latch';
import * as Layer from 'effect/Layer';
import * as PubSub from 'effect/PubSub';
import * as Scheduler from 'effect/Scheduler';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { Editors } from '../editors/Editors.ts';
import { describeUnexpected, Log } from '../log.ts';
import { STOP_LIMIT } from '../process/lineProcess.ts';
import type { ProviderError } from '../provider/Provider.ts';
import * as Providers from '../provider/Providers.ts';
import { namesIn } from '../speech/names.ts';
import * as History from '../storage/History.ts';
import { JsonFiles } from '../storage/jsonFile.ts';
import * as Settings from '../storage/Settings.ts';
import { type ConversationEvent, makeConversation } from './conversation.ts';
import { recapPrompt, screenshotQuestion, shorterPrompt, systemPrompt } from './prompts.ts';

const MAX_OWN_WORDS = 10;
const MAX_HEARD = 30;
const I_SAID = '[I said]: ';
const SHORTER = 'Shorter: ';
const NOTHING_HEARD = 'Nothing new was heard.';
const IDLE: SessionState = {
    status: 'idle',
    message: '',
    isError: false,
    startedAt: null,
    provider: null,
    model: null,
    asked: null,
    sound: null,
    answers: [],
};
const NOT_READY: ReadonlyArray<ProviderError['kind']> = ['notInstalled', 'signedOut', 'noSandbox'];
const OUT_OF_USAGE = 'Your default model is out of usage';
const FALLBACK_ANSWERS = 'The fallback model answers.';
const MESSAGES = { idle: '', starting: '', listening: 'Listening...', answering: 'Answering...' };

/** What was asked last. The interrupted questions and what was said before stand before it, each in a line. Own words can also follow it. */
const lastQuestion = (question: string) =>
    question
        .trimEnd()
        .split('\n')
        .findLast(line => !line.startsWith(I_SAID)) ?? '';
/** For the provider together with another question. */
export const describeLines = (lines: ReadonlyArray<Line>) => lines.map(({ isOwn, text }) => `${isOwn ? I_SAID : '[Heard]: '}${text}`).join('\n');

/** "14:05", or "Jan 5, 14:05" on another day. */
function timeText(time: number, now: number) {
    const isToday = new Date(time).toDateString() === new Date(now).toDateString();
    return new Date(time).toLocaleString('en-US', {
        ...(!isToday && { month: 'short', day: 'numeric' }),
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    });
}

export interface SessionConfig extends Pick<AppSettings, 'audioMode' | 'language' | 'transcriptionProvider' | 'useGraphicsCard' | 'answerTo'> {
    /** Names from the notes that the transcription service should know. */
    readonly names: ReadonlyArray<string>;
}

export class Session extends Context.Service<
    Session,
    {
        /** Goes on when the caller goes away. Ends without an error when `stop` ends it. Refused once an erase has begun. */
        readonly start: Effect.Effect<void, AppError>;
        /** Keeps the finished answers. Returns after 2.5 s even if the provider does not stop; that goes on in the background. */
        readonly stop: Effect.Effect<void>;
        readonly ask: (question: {
            readonly text: string;
            readonly jpeg?: Uint8Array | undefined;
            /** Speech does not interrupt the answer to the others. */
            readonly source: 'typed' | 'screen' | 'speech';
        }) => Effect.Effect<void, AppError>;
        /** Keeps the text so far as the answer. Does nothing when none is on its way. */
        readonly stopAnswer: Effect.Effect<void>;
        /** What the others said and nobody answers yet. Goes to the provider with the next question, or as one with `answerHeard`. */
        readonly addHeard: (text: string) => Effect.Effect<void>;
        /** Asks what was heard since the last question. */
        readonly answerHeard: Effect.Effect<void, AppError>;
        /** Asks for a shorter version of the answer with this id. Like a recap, it does nothing while an answer is on its way. */
        readonly shorten: (id: string) => Effect.Effect<void, AppError>;
        /** Asks for the main points of the call so far. */
        readonly recap: Effect.Effect<void, AppError>;
        /** Goes to the provider with the next question. */
        readonly addOwnWords: (text: string) => Effect.Effect<void>;
        /** Saves it with the call at once, when the user wants the full text saved. Does not wait for that. */
        readonly keep: (line: HeardLine) => Effect.Effect<void>;
        /** Shows an error until the next question. The session goes on. */
        readonly report: (message: string) => Effect.Effect<void>;
        /** Whether speech is heard right now. Does nothing before the session runs. */
        readonly showSound: (isHeard: boolean) => Effect.Effect<void>;
        /** First the full state, then what changes. */
        readonly events: Stream.Stream<SessionEvent>;
        /** The settings of the open session, now and on every change. Null without one, also while it starts. */
        readonly running: Stream.Stream<SessionConfig | null>;
    }
>()('earshot/session/Session') {}

/** Effect can let other fibers run after any step. Not in here, so this is only for what never waits. */
export const atomic = Effect.provideService(Scheduler.PreventSchedulerYield, true);

interface Line {
    readonly isOwn: boolean;
    readonly text: string;
}

/** Drops the oldest line of the same kind when there are too many. */
const addLine = (lines: ReadonlyArray<Line>, line: Line) => {
    const same = lines.filter(({ isOwn }) => isOwn === line.isOwn);
    const dropped = same.length < (line.isOwn ? MAX_OWN_WORDS : MAX_HEARD) ? undefined : same[0];
    return [...lines.filter(old => old !== dropped), line];
};

/** The one session that is open or being opened. */
interface Current {
    /** Closing it ends the opening, the conversation and the provider. */
    readonly scope: Scope.Closeable;
    /** How the start ended. */
    readonly started: Deferred.Deferred<void, AppError>;
    conversation: Effect.Success<ReturnType<typeof makeConversation>> | undefined;
    /** Undefined when the full text is not saved. */
    keep: Session['Service']['keep'] | undefined;
    /** What the user wrote for screenshots, as it was at the start. */
    screenshotPrompt: string;
    /** Not sent yet, in the order it was said. */
    lines: ReadonlyArray<Line>;
    /** What is being answered now. */
    question: Pick<Answer, 'question' | 'kind'>;
    /** The id of the answer that still grows. */
    answerId: string | undefined;
    answerCount: number;
    /** Stands in place of the usual message until the next question. Empty without one. */
    note: string;
    hasReportedSave: boolean;
}

const make = Effect.gen(function* () {
    const settings = yield* Settings.Settings;
    const history = yield* History.History;
    const providers = yield* Providers.Providers;
    const editors = yield* Editors;
    const { refusal } = yield* JsonFiles;
    const log = yield* Log;

    // Changed without a pause between the check and the change, so that two calls cannot both start one.
    let current: Current | undefined;
    /** Sessions that have ended and still close their provider. */
    const closing = yield* FiberSet.make<void>();
    let state = IDLE;
    const published = yield* PubSub.unbounded<SessionEvent>();
    const running = yield* SubscriptionRef.make<SessionConfig | null>(null);
    /** Answers with text that was not published yet. */
    const changed = new Map<string, Answer>();
    const hasChanged = yield* Latch.make();

    const publish = (event: SessionEvent) => void PubSub.publishUnsafe(published, event);
    const showState = (next: SessionState) => {
        state = next;
        changed.clear();
        Latch.closeUnsafe(hasChanged);
        publish({ type: 'snapshot', state });
    };
    const showStatus = (status: SessionState['status'], message: string, isError = false) => {
        state = { ...state, status, message, isError };
        publish({ type: 'status', status, message, isError, asked: state.asked });
    };
    /** An error stays until the next question. What comes right after it would hide it at once. */
    const showProgress = (status: SessionState['status']) =>
        showStatus(status, state.isError ? state.message : current?.note || MESSAGES[status], state.isError);
    const showAnswer = (answer: Answer) => {
        const isKnown = state.answers.some(({ id }) => id === answer.id);
        state = {
            ...state,
            asked: null,
            answers: isKnown ? state.answers.map(old => (old.id === answer.id ? answer : old)) : [...state.answers, answer],
        };
        changed.set(answer.id, answer);
        Latch.openUnsafe(hasChanged);
    };

    // Text can come in hundreds of pieces a second. The first one goes out at once.
    yield* hasChanged.await.pipe(
        Effect.andThen(
            Effect.sync(() => {
                Latch.closeUnsafe(hasChanged);
                for (const answer of changed.values()) publish({ type: 'answer', answer, asked: state.asked });
                changed.clear();
            })
        ),
        Effect.andThen(Effect.sleep('50 millis')),
        Effect.forever,
        Effect.forkScoped
    );

    /** Nothing when the call had not begun. */
    const logEnd = (isError: boolean) =>
        Effect.map(Clock.currentTimeMillis, now => {
            if (state.startedAt !== null) log({ event: 'callEnd', ms: now - state.startedAt, answers: state.answers.length, isError });
        });

    /** Ends the session at once for everybody else. The provider is closed in the background. */
    const end = Effect.fn('Session.end')(
        function* (session: Current, reason?: AppError) {
            if (current !== session) return;
            current = undefined;
            yield* logEnd(reason !== undefined);
            showState({ ...IDLE, message: reason?.message ?? '', isError: reason !== undefined });
            yield* FiberSet.run(closing, Scope.close(session.scope, Exit.void), { startImmediately: true });
            yield* SubscriptionRef.set(running, null);
            yield* reason ? Deferred.fail(session.started, reason) : Deferred.succeed(session.started, undefined);
        },
        Effect.uninterruptible,
        atomic
    );

    /**
     * The limit that is used up. When this cannot be found out, the model counts as usable: a start must not fail because of it.
     * `notReady` is the result for a provider that could not start at all.
     */
    const outOfUsage = ({ provider, model }: ModelChoice, notReady: Usage | null) =>
        Effect.suspend(() => providers.get(provider).usage(model)).pipe(
            Effect.timeout('15 seconds'),
            Effect.map(usage => (usage?.percentLeft === 0 ? usage : null)),
            Effect.catch(error => Effect.succeed('kind' in error && NOT_READY.includes(error.kind) ? notReady : null)),
            Effect.catchDefect(() => Effect.succeed(null))
        );

    /** The fallback, when the default model is out of usage and the fallback is not. `reason` is for the user then. */
    const choose = Effect.fn('Session.choose')(function* (chosen: ModelChoice, fallback: ModelChoice | null) {
        const asChosen = { choice: chosen, reason: undefined };
        if (!fallback) return asChosen;
        showState({ ...IDLE, status: 'starting', message: 'Checking your usage...', provider: chosen.provider, model: chosen.model });
        const limit = yield* outOfUsage(chosen, null);
        if (!limit) return asChosen;
        const state = (yield* providers.list).find(({ id }) => id === fallback.provider)?.state;
        if ((state !== 'ready' && state !== 'checking') || (yield* outOfUsage(fallback, { percentLeft: 0, resetsAt: null }))) return asChosen;
        const until = limit.resetsAt === null ? '' : ` until ${timeText(limit.resetsAt, yield* Clock.currentTimeMillis)}`;
        return { choice: fallback, reason: `${OUT_OF_USAGE}${until}.` };
    });

    const open = Effect.fn('Session.open')(function* (session: Current) {
        const begun = yield* Clock.currentTimeMillis;
        const saved = yield* settings.get;
        const { defaultModel, fallbackModel, profile, hearNames, fullText, answerTo, audioMode, language, transcriptionProvider, useGraphicsCard } =
            saved;
        let fileProblem = '';
        const readFile = editors.read.pipe(
            Effect.tap(() => Effect.sync(() => void (fileProblem = ''))),
            Effect.catch(({ message }) =>
                Effect.sync(() => {
                    // Told once, not with every question.
                    if (current === session && message !== fileProblem) showStatus(state.status, `${message} It answers without the file.`, true);
                    fileProblem = message;
                    return undefined;
                })
            )
        );
        const context = Settings.contextOf(saved, profile);
        session.screenshotPrompt = saved.screenshotPrompt;
        yield* Settings.checkPromptSize(context);
        const { choice, reason } = yield* choose(defaultModel, fallbackModel);
        const { provider: id, model, effort } = choice;
        const provider = providers.get(id);
        const fallback = choice === defaultModel && fallbackModel ? { ...fallbackModel, provider: providers.get(fallbackModel.provider) } : undefined;
        /** What answers now. */
        let answerer = { provider, model };
        const createdAt = yield* Clock.currentTimeMillis;
        let record: SessionRecord = {
            sessionId: createdAt.toString(),
            createdAt,
            lastUpdated: createdAt,
            profile,
            customPrompt: context || null,
            provider: id,
            model,
            conversationHistory: [],
            screenAnalysisHistory: [],
        };
        const starting = `Starting ${provider.name}...`;
        showState({ ...IDLE, status: 'starting', message: reason ? `${reason} ${starting}` : starting, provider: id, model });

        const write = Effect.suspend(() => history.save(record)).pipe(
            Effect.andThen(Effect.sync(() => void (session.hasReportedSave = false))),
            Effect.catch(({ message }) =>
                Effect.sync(() => {
                    // The next save writes everything again, so one message is enough. After the end there is no next one, but the
                    // reason why the session ended is more important. Another session has nothing to do with it.
                    const mustTell = current ? current === session && !session.hasReportedSave : !state.isError;
                    if (mustTell) showStatus(state.status, message, true);
                    session.hasReportedSave = true;
                })
            )
        );
        const save = Effect.fn('Session.save')(function* (question: string, answer: string, isScreen: boolean) {
            const timestamp = yield* Clock.currentTimeMillis;
            const response = answer.trim();
            record = isScreen
                ? {
                      ...record,
                      screenAnalysisHistory: [...record.screenAnalysisHistory, { timestamp, prompt: question, response, model: answerer.model }],
                  }
                : {
                      ...record,
                      conversationHistory: [...record.conversationHistory, { timestamp, transcription: question.trim(), ai_response: response }],
                  };
            record = { ...record, lastUpdated: timestamp };
            yield* write;
            // `stop` waits for it, so that a finished answer is kept and an erase comes after it.
        }, Effect.uninterruptible);
        /** The end of the session waits for it too. */
        const keep: Session['Service']['keep'] = line =>
            Effect.suspend(() => {
                // A question hides the message, and then each further sentence would be lost unseen.
                if (!state.isError) session.hasReportedSave = false;
                record = { ...record, lastUpdated: Math.max(record.lastUpdated, line.timestamp), fullText: [...(record.fullText ?? []), line] };
                return Effect.forkIn(Effect.uninterruptible(write), session.scope, { startImmediately: true });
            }).pipe(Effect.asVoid);

        const showText = (text: string | undefined, done: boolean, fileVersion?: string) => {
            const old = state.answers.find(answer => answer.id === session.answerId);
            if (!old && text === undefined) return;
            session.answerId = old?.id ?? `${record.sessionId}-${++session.answerCount}`;
            showAnswer({
                id: session.answerId,
                ...(text === undefined ? old! : { ...session.question, text }),
                done,
                ...(fileVersion && { fileVersion }),
            });
            if (done) session.answerId = undefined;
        };

        // Untraced, because it runs for every piece of text.
        const handle = Effect.fnUntraced(function* (event: ConversationEvent) {
            switch (event.type) {
                case 'answering':
                    session.question = { question: event.question, kind: event.isScreen ? 'screen' : event.isAside ? 'aside' : 'question' };
                    state = { ...state, asked: { ...session.question, question: lastQuestion(event.question) } };
                    const hadNote = session.note !== '';
                    session.note = '';
                    // A provider that opens at once would hide the message below before anybody can read it.
                    return state.status === 'answering' && !hadNote
                        ? showStatus('answering', state.message, state.isError)
                        : showProgress('answering');
                case 'listening':
                    // It was stopped before its first words.
                    state = { ...state, asked: null };
                    return showProgress('listening');
                case 'restarting':
                    session.note = '';
                    if (!event.isAnswering) state = { ...state, asked: null };
                    return showStatus(event.isAnswering ? 'answering' : 'listening', `${answerer.provider.name} stopped. Starting it again...`);
                case 'switching':
                    return showStatus('answering', `${OUT_OF_USAGE}. Starting ${fallback!.provider.name}...`);
                case 'switched':
                    answerer = fallback!;
                    record = { ...record, fallback: { provider: answerer.provider.id, model: answerer.model } };
                    session.note = `${OUT_OF_USAGE}. ${FALLBACK_ANSWERS}`;
                    // The fallback may have had to go without the open file.
                    return showState({
                        ...state,
                        message: state.isError ? state.message : session.note,
                        provider: answerer.provider.id,
                        model: answerer.model,
                    });
                case 'text':
                    if (!state.isError && state.message !== (session.note || MESSAGES.answering)) showProgress('answering');
                    // A new text after an interrupted answer takes its place. Blanks alone are no answer yet.
                    if (event.text.trim()) showText(event.text, false);
                    return;
                case 'answered':
                    showText(event.answer, true, event.fileVersion);
                    return yield* save(event.question, event.answer, event.isScreen);
                case 'error':
                    if (event.isFinal) return yield* end(session, new AppError({ message: event.message }));
                    state = { ...state, asked: null };
                    showText(undefined, true);
                    return showStatus('listening', event.message, true);
            }
        });

        const conversation = yield* makeConversation({
            provider,
            model,
            effort,
            fallback,
            systemPrompt: systemPrompt(profile, context, answerTo),
            ...(saved.readOpenFile && { readFile }),
            onEvent: handle,
        }).pipe(
            Scope.provide(session.scope),
            Effect.mapError(({ kind, message }) => {
                log({ event: 'startFailed', reason: kind, provider: id, model });
                return new AppError({ message });
            }),
            // An unexpected exception. It could quote the prompt, so its words are dropped.
            Effect.catchDefect(defect => {
                log(describeUnexpected('start', defect));
                return new AppError({ message: `${provider.name} could not start. Try again.` });
            })
        );
        const startedAt = yield* Clock.currentTimeMillis;
        yield* Effect.gen(function* () {
            // A provider that is slow to close can still finish opening after its session has ended.
            if (current !== session) return;
            // Not before, or the new state would hide the answer to a question that came in between.
            session.conversation = conversation;
            if (fullText) session.keep = keep;
            // It stays until the first question.
            const message = reason ? `${reason} ${FALLBACK_ANSWERS}` : MESSAGES.listening;
            showState({ ...IDLE, status: 'listening', message, startedAt, provider: id, model });
            const isFallback = reason !== undefined;
            const ms = startedAt - begun;
            log({ event: 'callStart', provider: id, model, effort, isFallback, transcriptionProvider, language, audioMode, answerTo, ms });
            const names = hearNames ? namesIn(context) : [];
            yield* SubscriptionRef.set(running, { audioMode, language, transcriptionProvider, useGraphicsCard, answerTo, names });
            yield* Deferred.succeed(session.started, undefined);
        }).pipe(Effect.uninterruptible, atomic);
    });

    const start = Effect.suspend(() => {
        const refused = refusal();
        if (refused) return Effect.fail(refused);
        if (current) return Effect.fail(new AppError({ message: 'A session is already running' }));
        const session: Current = {
            scope: Scope.makeUnsafe(),
            started: Deferred.makeUnsafe(),
            conversation: undefined,
            keep: undefined,
            screenshotPrompt: '',
            lines: [],
            question: { question: '', kind: 'question' },
            answerId: undefined,
            answerCount: 0,
            note: '',
            hasReportedSave: false,
        };
        current = session;
        return open(session).pipe(
            Effect.catch(error => end(session, error)),
            Effect.forkIn(session.scope),
            Effect.andThen(Effect.interruptible(Deferred.await(session.started)))
        );
    }).pipe(Effect.uninterruptible);

    const stop = Effect.suspend(() => (current ? end(current) : Effect.void)).pipe(
        // Also for those that were ended before and are still closing.
        Effect.andThen(Effect.timeoutOption(FiberSet.awaitEmpty(closing), STOP_LIMIT)),
        Effect.asVoid,
        Effect.withSpan('Session.stop')
    );
    // The server scope closes this one too, and there without a limit.
    yield* Effect.addFinalizer(() =>
        Effect.suspend(() => (current ? Effect.andThen(logEnd(false), Scope.close(current.scope, Exit.void)) : Effect.void))
    );

    const noSession = new AppError({ message: 'No session is running.' });
    const ask: Session['Service']['ask'] = Effect.fn('Session.ask')(function* (question) {
        // Words said while it starts are kept.
        if (!current?.conversation) return yield* noSession;
        const { jpeg, source } = question;
        const { conversation, lines, screenshotPrompt } = current;
        const text = source === 'screen' ? screenshotQuestion(question.text, screenshotPrompt) : question.text;
        // Both before the question is sent. Afterwards there can be new words, a new error or no session any more.
        current.lines = [];
        if (state.isError) showStatus(state.status, MESSAGES[state.status]);
        const before = describeLines(lines);
        if (!(yield* conversation.ask({ text: before ? `${before}\n\n${text}` : text, jpeg, manual: source !== 'speech' }))) return yield* noSession;
    });

    /** Asks about the call itself. What was said since the last question stays for the next one. */
    const askAside = (describe: (session: Current) => { readonly aside: string; readonly text: string } | undefined) =>
        // Atomic: the call can end at any time, and a second press must find the status of the first one.
        Effect.gen(function* () {
            if (!current?.conversation) return yield* noSession;
            const request = state.status === 'listening' ? describe(current) : undefined;
            if (!request) return;
            if (!(yield* current.conversation.ask({ ...request, manual: true }))) return yield* noSession;
            showStatus('answering', MESSAGES.answering);
        }).pipe(atomic);

    return Session.of({
        start,
        stop,
        ask,
        stopAnswer: Effect.suspend(() => current?.conversation?.stopAnswer ?? Effect.void).pipe(Effect.asVoid),
        addHeard: text =>
            Effect.sync(() => {
                if (current) current.lines = addLine(current.lines, { isOwn: false, text });
                if (state.message === NOTHING_HEARD) showProgress(state.status);
            }),
        answerHeard: Effect.suspend(() => {
            const lines = current?.lines ?? [];
            if (current && lines.some(({ isOwn }) => !isOwn)) {
                current.lines = [];
                return ask({ text: lines.map(({ isOwn, text }) => (isOwn ? I_SAID : '') + text).join('\n'), source: 'typed' });
            }
            // An error can be the reason why nothing was heard, so it stays.
            if (state.status === 'listening' && !state.isError) showStatus('listening', NOTHING_HEARD);
            return Effect.void;
        }),
        shorten: id =>
            askAside(() => {
                const answer = state.answers.find(answer => answer.id === id);
                if (!answer) return;
                const isShorter = answer.kind === 'aside' && answer.question.startsWith(SHORTER);
                const question = answer.kind === 'screen' ? 'Screenshot' : lastQuestion(answer.question);
                return { aside: isShorter ? question : SHORTER + question, text: shorterPrompt(answer.text) };
            }),
        recap: askAside(({ lines }) => {
            if (lines.length > 0 || state.answers.length > 0) return { aside: 'Recap', text: recapPrompt(describeLines(lines)) };
            // An error can be the reason why nothing was heard, so it stays.
            if (!state.isError) showStatus('listening', NOTHING_HEARD);
            return;
        }),
        addOwnWords: text =>
            Effect.sync(() => {
                if (current) current.lines = addLine(current.lines, { isOwn: true, text });
            }),
        showSound: isHeard =>
            Effect.sync(() => {
                if (!current?.conversation || isHeard === Boolean(state.sound)) return;
                state = { ...state, sound: isHeard };
                publish({ type: 'sound', sound: isHeard });
            }),
        keep: line => Effect.suspend(() => current?.keep?.(line) ?? Effect.void),
        report: message => Effect.sync(() => showStatus(state.status, message, true)),
        events: PubSub.subscribe(published).pipe(
            Effect.map(subscription => Stream.concat(Stream.succeed({ type: 'snapshot' as const, state }), Stream.fromSubscription(subscription))),
            // Or something older than the state could come after it.
            atomic,
            Stream.unwrap
        ),
        running: SubscriptionRef.changes(running),
    });
});

export const layer = Layer.effect(Session, make);
