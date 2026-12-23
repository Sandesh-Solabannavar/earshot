import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';
import packageJson from '../../package.json' with { type: 'json' };
import { deleteFolder } from '../process/deleteFolder.ts';
import { runCommand, startLineProcess } from '../process/lineProcess.ts';
import { takeNewSignIn } from '../process/privateFolder.ts';
import { findProgram, sandboxed, sandboxFailure } from '../process/sandbox.ts';
import { windowsSandboxed } from '../process/windowsSandbox.ts';
import { windowsSignIn } from '../process/windowsSignIn.ts';
import { makeJsonRpc } from './jsonRpc.ts';
import { describeModel, IN_SETTINGS, type Provider, ProviderError, type ProviderSession, TERMINAL, usedUp } from './Provider.ts';

// Codex keeps a few tools even so, and does not always report their use. The sandbox is the real protection.
const DISABLED = [
    'shell_tool',
    'unified_exec',
    'apps',
    'plugins',
    'hooks',
    'multi_agent',
    'code_mode_host',
    'view_image',
    'goals',
    'image_generation',
    'tool_suggest',
];
const SERVER_ARGS = [
    'app-server',
    ...DISABLED.flatMap(feature => ['--disable', feature]),
    ...['-c', 'web_search="disabled"'],
    ...['-c', 'project_doc_max_bytes=0'],
];

const isWindows = process.platform === 'win32';

/** Everything else, also what a later Codex adds, counts as a tool. Codex compacts its history in a long call. */
const SAFE_ITEMS = ['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'];

const parseModels = Schema.decodeUnknownEffect(
    Schema.Struct({
        data: Schema.Array(
            Schema.Struct({
                id: Schema.String,
                displayName: Schema.String,
                isDefault: Schema.Boolean,
                supportedReasoningEfforts: Schema.optional(Schema.Array(Schema.Struct({ reasoningEffort: Schema.String }))),
                defaultReasoningEffort: Schema.optional(Schema.NullOr(Schema.String)),
            })
        ),
    })
);
const Limit = Schema.optional(
    // In seconds.
    Schema.NullOr(Schema.Struct({ usedPercent: Schema.Finite, resetsAt: Schema.optional(Schema.NullOr(Schema.Finite)) }))
);
const Limits = Schema.Struct({ limitId: Schema.optional(Schema.NullOr(Schema.String)), primary: Limit, secondary: Limit });
const parseLimits = Schema.decodeUnknownEffect(
    Schema.Struct({
        rateLimits: Limits,
        rateLimitsByLimitId: Schema.optional(Schema.NullOr(Schema.Struct({ codex: Schema.optional(Schema.NullOr(Limits)) }))),
    })
);
const parseThread = Schema.decodeUnknownEffect(Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) }));
const parseStarted = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String, turn: Schema.Struct({ id: Schema.String }) }));
const parseItem = Schema.decodeUnknownEffect(
    Schema.Struct({ threadId: Schema.String, turnId: Schema.String, item: Schema.Struct({ type: Schema.String }) })
);
const parseDelta = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String, turnId: Schema.String, delta: Schema.String }));
const TurnError = Schema.Struct({ message: Schema.String, codexErrorInfo: Schema.optional(Schema.Unknown) });
const parseCompleted = Schema.decodeUnknownEffect(
    Schema.Struct({
        threadId: Schema.String,
        turn: Schema.Struct({ id: Schema.String, status: Schema.String, error: Schema.optional(Schema.NullOr(TurnError)) }),
    })
);

interface Turn {
    readonly texts: Queue.Queue<string, ProviderError | Cause.Done>;
    /** Whether the answer was cut short. */
    readonly ended: Deferred.Deferred<boolean>;
    /** Known once Codex has started on it. Codex refuses an interrupt before that. */
    id: string | undefined;
    isInterrupting: boolean;
    usedTool: boolean;
}

const stopped = new ProviderError({ kind: 'stopped', message: 'Codex stopped. Try again.' });
const failed = new ProviderError({ kind: 'failed', message: 'Codex could not answer. Try again.' });
const toolAttempt = new ProviderError({ kind: 'toolAttempt', message: 'Codex tried to use a tool, so its answer was stopped. Ask again.' });

/** The message can be raw stderr, so it is replaced. */
const startError = ({ kind, message }: ProviderError) =>
    sandboxFailure(message) ?? new ProviderError({ kind, message: `Codex could not start. Run "codex" in ${TERMINAL} to see why.` });

/**
 * Runs the user's own Codex as one long-lived `codex app-server` in a sandbox, with a sign-in of its own. The normal one in
 * ~/.codex cannot be shared: Codex renews a login by replacing the file, which fails for a file mounted into the sandbox and
 * would sign the user out. The user signs in to `dataDir`, an absolute path, outside the sandbox, and Codex follows links and
 * reads settings there. So the sandbox gets only the folder `private` in it. `sandbox: false` is only for tests with a fake.
 */
export const makeCodex = ({
    command = 'codex',
    dataDir,
    sandbox = true,
}: {
    readonly command?: string;
    readonly dataDir: string;
    readonly sandbox?: boolean;
}): Provider => {
    const signInCommand = isWindows ? null : `CODEX_HOME="${dataDir}" codex login`;
    const signInMessage = `Codex is not signed in for this app. ${isWindows ? IN_SETTINGS : `Run ${signInCommand} in ${TERMINAL}`}`;
    const signedOut = new ProviderError({ kind: 'signedOut', message: `${signInMessage}.` });
    const checkFailed = new ProviderError({
        kind: 'failed',
        message: `Could not check the Codex sign-in. ${isWindows ? IN_SETTINGS : `Run ${signInCommand} in ${TERMINAL}`}.`,
    });

    const errorOf = (error: typeof TurnError.Type | null | undefined) => {
        const reason = error?.codexErrorInfo;
        // It says when the limit ends. Other messages are for developers.
        if (error && (reason === 'usageLimitExceeded' || reason === 'rateLimitExceeded'))
            return new ProviderError({ kind: 'usageLimit', message: `Codex: ${error.message.trim().slice(0, 300)}` });
        // A new login is only used from the next start on.
        return reason === 'unauthorized' ? new ProviderError({ kind: 'failed', message: `${signInMessage}, then start a new session.` }) : failed;
    };

    const privateDir = join(dataDir, 'private');
    const login = join(privateDir, 'auth.json');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '' };

    const input = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
        const binary = yield* findProgram(command);
        // Also makes the folder that the command in the sign-in message needs.
        const { old, isSignedIn } = yield* Effect.try({
            try: () => ({ old: takeNewSignIn(dataDir, 'auth.json'), isSignedIn: lstatSync(login, { throwIfNoEntry: false })?.isFile() }),
            catch: () => new ProviderError({ kind: 'failed', message: `Could not write to ${dataDir}. Check its permissions.` }),
        });
        // What cannot be deleted stays.
        if (old) yield* Effect.ignore(deleteFolder(old));
        if (!isSignedIn) return yield* signedOut;
        if (!sandbox) return { command: binary, args, cwd: dataDir, env: { ...env, CODEX_HOME: privateDir } };

        if (isWindows) return yield* windowsSandboxed({ folder: privateDir, program: binary, args, env: { CODEX_HOME: privateDir } });

        // Codex ships helpers beside its program. Never open the home folder for them.
        const folder = dirname(binary);
        const helpers = `${homedir()}/`.startsWith(join(folder, '/')) ? [] : [{ from: folder, to: folder, writable: false }];
        const box = yield* sandboxed({
            binary,
            args,
            binds: [...helpers, { from: privateDir, to: '/codex', writable: true }],
            env: { CODEX_HOME: '/codex' },
        });
        return { ...box, cwd: dataDir, env };
    });

    /** Two that start at once with an old login could both renew it, and a renewal may work only once. */
    const starting = Semaphore.makeUnsafe(1);

    const connect = Effect.fnUntraced(
        function* (
            command: Effect.Success<ReturnType<typeof input>>,
            { onGone, ...options }: Omit<Parameters<typeof makeJsonRpc>[1], 'header'> & { readonly onGone: Effect.Effect<void> }
        ) {
            const child = yield* startLineProcess(command);
            const lastWords = yield* Deferred.make<never, ProviderError>();
            const lines = child.lines.pipe(
                Stream.tapError(error => Deferred.fail(lastWords, error)),
                Stream.ensuring(onGone)
            );
            const rpc = yield* makeJsonRpc({ ...child, lines }, { header: false, ...options });
            yield* rpc.request('initialize', { clientInfo: { name: 'desktop-assistant', version: packageJson.version } }).pipe(
                // When bwrap cannot start, the write can fail before its reason has arrived.
                Effect.catch(error => Effect.timeoutOrElse(Deferred.await(lastWords), { duration: '1 second', orElse: () => Effect.fail(error) }))
            );
            yield* rpc.notify('initialized', undefined);
            const { data } = yield* Effect.flatMap(rpc.request('model/list', {}), parseModels);
            const models = data.map(({ id, displayName, isDefault, supportedReasoningEfforts = [], defaultReasoningEffort }) => ({
                ...describeModel(
                    { id, label: displayName, efforts: supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort) },
                    'low',
                    defaultReasoningEffort
                ),
                isDefault,
            }));
            return { rpc, models };
        },
        Effect.catchTag('SchemaError', () => failed),
        Effect.mapError(startError)
    );

    /** For a question to Codex itself, not to a model. */
    const briefly = <A, R>(effect: Effect.Effect<A, ProviderError, R>) =>
        effect.pipe(
            Effect.scoped,
            starting.withPermit,
            Effect.timeoutOrElse({
                duration: '30 seconds',
                orElse: () => Effect.fail(new ProviderError({ kind: 'failed', message: 'Codex did not answer within 30 seconds. Try again.' })),
            })
        );
    const connectBriefly = Effect.flatMap(input(SERVER_ARGS), command =>
        connect(command, { onNotification: () => Effect.void, onGone: Effect.void })
    );

    const check = Effect.gen(function* () {
        // Inside the sandbox, so that it checks what `open` will use.
        const { stderr, exitCode } = yield* Effect.flatMap(input(['login', 'status']), command =>
            Effect.mapError(runCommand(command), () => checkFailed)
        );
        if (exitCode !== 0) return yield* sandboxFailure(stderr) ?? (/not logged in/i.test(stderr) ? signedOut : checkFailed);
        const { models } = yield* connectBriefly;
        return models.map(({ isDefault: _, ...model }) => model);
    }).pipe(briefly);

    const outOfUsage: Provider['outOfUsage'] = () =>
        Effect.gen(function* () {
            const { rpc } = yield* connectBriefly;
            const { rateLimits, rateLimitsByLimitId } = yield* Effect.flatMap(rpc.request('account/rateLimits/read', undefined), parseLimits);
            const { limitId, primary, secondary } = rateLimitsByLimitId?.codex ?? rateLimits;
            // The limit of one special model says nothing about the others.
            if (limitId && limitId !== 'codex') return null;
            return yield* usedUp(
                [primary, secondary].flatMap(limit =>
                    limit ? [{ usedPercent: limit.usedPercent, resetsAt: limit.resetsAt ? limit.resetsAt * 1000 : null }] : []
                )
            );
        }).pipe(
            Effect.catchTag('SchemaError', () => failed),
            briefly
        );

    const open: Provider['open'] = Effect.fn('Codex.open')(function* ({ model, effort, systemPrompt }) {
        const scope = yield* Effect.scope;
        const over = new Set<string>();
        let active: Turn | undefined;
        let isGone = false;

        const end = Effect.fnUntraced(function* (turn: Turn, error: ProviderError | undefined, wasCutShort = false) {
            if (active !== turn) return;
            active = undefined;
            if (turn.id) over.add(turn.id);
            yield* error ? Queue.fail(turn.texts, error) : Queue.end(turn.texts);
            yield* Deferred.succeed(turn.ended, wasCutShort);
        });
        const endSession = Effect.suspend(() => {
            isGone = true;
            return active ? end(active, stopped) : Effect.void;
        });

        // Not waited for, because the messages that answer it are read by the fiber that sends it.
        const sendInterrupt = (turnId: string): Effect.Effect<unknown> =>
            rpc.request('turn/interrupt', { threadId, turnId }).pipe(
                // A refused one came too late, and the end of the turn is on its way.
                Effect.catch(error => (error.kind === 'stopped' ? endSession : Effect.void)),
                Effect.forkIn(scope, { startImmediately: true })
            );
        const interruptTurn = Effect.fnUntraced(function* (turn: Turn) {
            if (turn.isInterrupting) return;
            turn.isInterrupting = true;
            if (turn.id) yield* sendInterrupt(turn.id);
        });
        const refuseTool = (turn: Turn) => {
            turn.usedTool = true;
            return interruptTurn(turn);
        };
        /** False for late output of an old turn. The first message about the running one gives its id. */
        const isAbout = Effect.fnUntraced(function* (turn: Turn, ofThread: string, id: string, isOver = false) {
            if (ofThread !== threadId || over.has(id)) return false;
            if (turn.id === undefined) {
                turn.id = id;
                if (turn.isInterrupting && !isOver) yield* sendInterrupt(id);
            }
            return turn.id === id;
        });

        const handle = Effect.fnUntraced(function* (method: string, params: unknown) {
            const turn = active;
            if (!turn) return;
            switch (method) {
                case 'turn/started': {
                    const started = yield* parseStarted(params);
                    yield* isAbout(turn, started.threadId, started.turn.id);
                    return;
                }
                case 'item/started': {
                    const { threadId, turnId, item } = yield* parseItem(params);
                    if ((yield* isAbout(turn, threadId, turnId)) && !SAFE_ITEMS.includes(item.type)) yield* refuseTool(turn);
                    return;
                }
                case 'item/agentMessage/delta': {
                    const { threadId, turnId, delta } = yield* parseDelta(params);
                    if ((yield* isAbout(turn, threadId, turnId)) && delta && !turn.usedTool) yield* Queue.offer(turn.texts, delta);
                    return;
                }
                case 'turn/completed': {
                    const { threadId, turn: completed } = yield* parseCompleted(params);
                    // Without an id the interrupt was only waiting and was not sent.
                    const wasInterrupted = turn.isInterrupting && turn.id !== undefined;
                    if (!(yield* isAbout(turn, threadId, completed.id, true))) return;
                    if (turn.usedTool) return yield* end(turn, toolAttempt);
                    if (completed.status === 'completed') return yield* end(turn, undefined);
                    // One that nobody asked for would pass half an answer off as a finished one.
                    if (completed.status === 'interrupted' && wasInterrupted) return yield* end(turn, undefined, true);
                    return yield* end(turn, errorOf(completed.error));
                }
            }
        });

        const { rpc, models } = yield* Effect.flatMap(input(SERVER_ARGS), command =>
            connect(command, {
                // The error could quote an answer, so it is dropped.
                onNotification: (method, params) => Effect.catch(handle(method, params), () => endSession),
                // Codex asks for permission or input. Nothing is ever allowed.
                onRequest: () =>
                    Effect.andThen(
                        Effect.suspend(() => (active ? refuseTool(active) : Effect.void)),
                        Effect.fail(toolAttempt)
                    ),
                onGone: endSession,
            })
        ).pipe(starting.withPermit);
        const listed = models.find(({ id }) => id === model) ?? models.find(({ isDefault }) => isDefault);
        // Codex refuses a level that the model does not have.
        const usedEffort = listed && !listed.efforts.some(it => it === effort) ? listed.defaultEffort : effort;
        const thread = yield* rpc
            .request('thread/start', {
                cwd: isWindows ? privateDir : '/work',
                model: listed?.id ?? model,
                ephemeral: true,
                sandbox: 'read-only',
                approvalPolicy: 'never',
                baseInstructions: systemPrompt,
            })
            .pipe(
                Effect.flatMap(parseThread),
                Effect.catchTag('SchemaError', () => failed),
                Effect.mapError(startError)
            );
        const threadId = thread.thread.id;

        const ask: ProviderSession['ask'] = ({ text, jpeg }) =>
            Effect.gen(function* () {
                if (isGone) return yield* stopped;
                const turn: Turn = {
                    texts: yield* Queue.unbounded<string, ProviderError | Cause.Done>(),
                    ended: yield* Deferred.make<boolean>(),
                    id: undefined,
                    isInterrupting: false,
                    usedTool: false,
                };
                active = turn;
                const image = jpeg && { type: 'image', url: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}` };
                const input = [...(image ? [image] : []), { type: 'text', text }];
                yield* rpc.request('turn/start', { threadId, input, ...(usedEffort && { effort: usedEffort }) }).pipe(
                    Effect.catch(error => (error.kind === 'stopped' ? endSession : end(turn, failed))),
                    Effect.forkIn(scope, { startImmediately: true })
                );
                return Stream.fromQueue(turn.texts);
            }).pipe(Stream.unwrap);

        const interrupt = Effect.suspend(() => {
            const turn = active;
            return turn ? Effect.andThen(interruptTurn(turn), Deferred.await(turn.ended)) : Effect.succeed(false);
        });

        return { ask, interrupt };
    });

    const signIn = Effect.flatMap(findProgram(command), program =>
        windowsSignIn({ name: 'Codex', program, args: ['login'], dataDir, env: { CODEX_HOME: dataDir } })
    );

    return {
        id: 'codex',
        name: 'Codex',
        signInCommand,
        ...(isWindows && { signIn }),
        remembersInterrupted: false,
        check,
        outOfUsage,
        open,
    };
};
