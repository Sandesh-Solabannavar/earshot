import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Model } from '@earshot/contracts';
import type * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';
import packageJson from '../../package.json' with { type: 'json' };
import { deleteFolder } from '../process/deleteFolder.ts';
import { openKeyring } from '../process/keyring.ts';
import { runCommand, startLineProcess } from '../process/lineProcess.ts';
import { takeNewSignIn } from '../process/privateFolder.ts';
import { findProgram, sandboxed, sandboxFailure } from '../process/sandbox.ts';
import { windowsSandboxed } from '../process/windowsSandbox.ts';
import { windowsSignIn } from '../process/windowsSignIn.ts';
import { makeJsonRpc } from './jsonRpc.ts';
import { describeModel, IN_SETTINGS, leastLeft, type Provider, ProviderError, type ProviderSession, TERMINAL } from './Provider.ts';

/** Makes agy keep its sign-in in files of its home folder instead of the credential store of Windows. */
const FILE_SIGN_IN = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' };
const TOKEN = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token');
/** agy uses either one file or two of them, which need each other. */
const hasSignIn = (home: string) =>
    [[TOKEN], [`${TOKEN}-unified`, `${TOKEN}-unified-session`]].some(files =>
        files.every(file => lstatSync(join(home, file), { throwIfNoEntry: false })?.isFile())
    );

/** Everything else, also what a later agy adds, counts as a tool. */
const SAFE_UPDATES = [
    'agent_message_chunk',
    'agent_thought_chunk',
    'usage_update',
    'session_info_update',
    'available_commands_update',
    'config_option_update',
    'current_mode_update',
    'user_message_chunk',
];

/** Where agy keeps questions, answers, pictures and logs, in `antigravity-cli` of its folder. The rest is its own setup. */
const CHATS = [
    'annotations',
    'brain',
    'cli.log',
    'conversations',
    'conversation_summaries.db',
    'conversation_summaries.db-shm',
    'conversation_summaries.db-wal',
    'crashes',
    'implicit',
    'log',
    'media_cas',
];

const parseSession = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String, models: Schema.optional(Schema.Unknown) }));
const parseUpdate = Schema.decodeUnknownEffect(
    Schema.Struct({ sessionId: Schema.String, update: Schema.Struct({ sessionUpdate: Schema.String, content: Schema.optional(Schema.Unknown) }) })
);
const parseText = Schema.decodeUnknownEffect(Schema.Struct({ type: Schema.Literal('text'), text: Schema.String }));
const parseEnd = Schema.decodeUnknownEffect(Schema.Struct({ stopReason: Schema.String }));
const hasEmptyList = Schema.is(Schema.Struct({ availableModels: Schema.Tuple([]) }));
const parseUsage = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
        Schema.Struct({
            command: Schema.Struct({
                data: Schema.Struct({
                    groups: Schema.Array(
                        Schema.Struct({
                            buckets: Schema.Array(
                                Schema.Struct({
                                    id: Schema.String,
                                    remaining_fraction: Schema.optional(Schema.NullOr(Schema.Finite)),
                                    reset_time: Schema.optional(Schema.NullOr(Schema.String)),
                                })
                            ),
                        })
                    ),
                }),
            }),
        })
    )
);
const isSignInRequired = Schema.is(Schema.Struct({ code: Schema.Literal(-32000) }));

/** agy lists each level of a model as a model of its own: `gemini-4-neon-high`, "Gemini Neon (High)". */
function groupModels(listed: ReadonlyArray<Pick<Model, 'id' | 'label'>>) {
    const models = new Map<string, { id: string; label: string; efforts: string[] }>();
    for (const { id, label } of listed) {
        const [, family, effort] = /^(.+)-(low|medium|high|xhigh)$/.exec(id) ?? [];
        const model = models.get(family ?? id) ?? { id: family ?? id, label: effort ? label.replace(/ \([^()]*\)$/, '') : label, efforts: [] };
        if (effort) model.efforts.push(effort);
        models.set(model.id, model);
    }
    const order = ['low', 'medium', 'high', 'xhigh'];
    return Array.from(models.values(), model =>
        describeModel({ ...model, efforts: model.efforts.toSorted((a, b) => order.indexOf(a) - order.indexOf(b)) }, 'low')
    );
}

interface Turn {
    readonly texts: Queue.Queue<string, ProviderError | Cause.Done>;
    /** Whether the answer was cut short. */
    readonly ended: Deferred.Deferred<boolean>;
    isInterrupting: boolean;
    /** Sends its cancels. Known before it sends the first one. */
    cancelling: Fiber.Fiber<unknown, unknown> | undefined;
    /** Why its answer is no longer wanted. It fails with this once agy has ended it. */
    error: ProviderError | undefined;
    /** The last piece, if it can be agy's report of a failure. More text after it shows that it was part of the answer. */
    report: string | undefined;
}

const stopped = new ProviderError({ kind: 'stopped', message: 'Antigravity stopped. Try again.' });
const failed = new ProviderError({ kind: 'failed', message: 'Antigravity could not answer. Try again.' });
const toolAttempt = new ProviderError({ kind: 'toolAttempt', message: 'Antigravity tried to use a tool, so its answer was stopped. Ask again.' });
const isWindows = process.platform === 'win32';
const noModels = new ProviderError({
    kind: 'failed',
    message: 'Antigravity could not load its models. Check your internet connection, or try again later.',
});
const checkFailed = new ProviderError({
    kind: 'failed',
    message: isWindows
        ? 'Could not check the Antigravity sign-in. Check your internet connection, or try again later.'
        : 'Could not check the Antigravity sign-in. Run "agy models" in a terminal.',
});

/** agy has no field for the reason of a failure, only words. Google's part of them says when a limit ends. */
const errorOf = (words: string) => {
    if (!/RESOURCE_EXHAUSTED|\b429\b|[Qq]uota reached/.test(words)) return failed;
    // The last one stands alone: "⚠ Individual quota reached. Resets in 5h."
    const reason = /(?:Message: |\(code 429\): |⚠ (?=[^:\n]*[Qq]uota reached))(.+?)(?:, (?:Status|Details):|["\\\n]|$)/.exec(words)?.[1]?.trim();
    const message = reason ? `Antigravity: ${reason.slice(0, 300)}` : 'Antigravity has reached its usage limit. Try again later.';
    return new ProviderError({ kind: 'usageLimit', message });
};

/** The message of the others can be raw stderr, so it is replaced. */
const startError = (error: ProviderError) =>
    error.kind === 'signedOut' || error.kind === 'usageLimit'
        ? error
        : (sandboxFailure(error.message) ??
          new ProviderError({ kind: error.kind, message: `Antigravity could not start. Run "agy" in ${TERMINAL} to see why.` }));

/**
 * Runs the user's own Antigravity as one long-lived `agy acp` in a sandbox. `dataDir`, an absolute path, is its private
 * folder for chats and logs. The sign-in stays in the system keyring. `sandbox: false` is only for tests with a fake.
 *
 * On Windows the sandbox cannot open the keyring for one secret alone. So this app has a sign-in of its own there, in a file: the user signs
 * in with `dataDir` as home folder, and the sandbox gets only the folder `private` in it, like that of Codex.
 */
export const makeAntigravity = ({
    command = 'agy',
    dataDir,
    sandbox = true,
}: {
    readonly command?: string;
    readonly dataDir: string;
    readonly sandbox?: boolean;
}): Provider => {
    const signInCommand = isWindows ? null : 'agy login';
    const signInMessage = isWindows
        ? `Antigravity is not signed in for this app. ${IN_SETTINGS}.`
        : `Antigravity is signed out. Run "${signInCommand}" in ${TERMINAL}.`;
    // On Windows a new sign-in is only used from the next start on.
    const signedOutLater = isWindows ? signInMessage.replace(/\.$/, ', then start a new session.') : signInMessage;
    const signedOut = new ProviderError({ kind: 'signedOut', message: signInMessage });
    const privateDir = join(dataDir, 'private');
    const workDir = isWindows ? join(privateDir, 'work') : '/work';
    const geminiDir = isWindows ? join(privateDir, '.gemini') : dataDir;

    /** On Windows a check needs the private folder too, for the sign-in. Its log there must not come between the chats that are deleted. */
    const folderLock = Semaphore.makeUnsafe(1);
    const withFolder = <A, E, R>(effect: Effect.Effect<A, E, R>) => (isWindows ? folderLock.withPermit(effect) : effect);

    let sessionCount = 0;
    const deleteChats = Effect.try(() => {
        const folder = join(geminiDir, 'antigravity-cli');
        // A program inside could have put a link to another folder here. Below it, rmSync removes links themselves.
        if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return rmSync(folder, { force: true });
        for (const name of CHATS) rmSync(join(folder, name), { recursive: true, force: true });
    }).pipe(
        // A program inside can take the permissions away. agy makes its own setup again, but on Windows the sign-in lies there too.
        Effect.catch(() =>
            isWindows
                ? Effect.forEach(
                      CHATS,
                      name =>
                          // Another program, such as a virus scanner, can hold a file for a moment.
                          Effect.retry(deleteFolder(join(geminiDir, 'antigravity-cli', name)), { times: 5, schedule: Schedule.spaced('100 millis') }),
                      { concurrency: 4, discard: true }
                  )
                : deleteFolder(dataDir)
        ),
        withFolder
    );
    /** Deletes saved chats before the first session opens, in case of a crash, and after the last one has ended. */
    const privateChats = Effect.gen(function* () {
        const count = yield* Effect.acquireRelease(
            Effect.sync(() => ++sessionCount),
            // The next session tries again, and says so when it cannot.
            () => Effect.suspend(() => (--sessionCount === 0 ? Effect.ignore(deleteChats) : Effect.void))
        );
        if (count > 1) return;
        yield* Effect.mapError(
            deleteChats,
            () => new ProviderError({ kind: 'failed', message: `Could not delete the old chats in ${dataDir}. Check its permissions.` })
        );
    });

    /** Everything that `input` does, on Windows. */
    const windowsInput = Effect.fnUntraced(function* (binary: string, args: ReadonlyArray<string>) {
        const { old, isSignedIn } = yield* Effect.try({
            try: () => {
                mkdirSync(dataDir, { recursive: true });
                // agy makes the folder at the beginning of a sign-in, and the files at the end.
                const old = hasSignIn(dataDir) ? takeNewSignIn(dataDir, '.gemini') : undefined;
                mkdirSync(workDir, { recursive: true });
                return { old, isSignedIn: hasSignIn(privateDir) };
            },
            catch: () => new ProviderError({ kind: 'failed', message: `Could not write to ${dataDir}. Check its permissions.` }),
        });
        // What cannot be deleted stays.
        if (old) yield* Effect.ignore(deleteFolder(old));
        if (!isSignedIn) return yield* signedOut;
        if (sandbox) return yield* windowsSandboxed({ folder: privateDir, program: binary, args, env: FILE_SIGN_IN });
        return { command: binary, args, cwd: privateDir, env: { PATH: process.env.PATH ?? '', USERPROFILE: privateDir, ...FILE_SIGN_IN } };
    });

    const input = Effect.fnUntraced(function* (args: ReadonlyArray<string>, binds: Parameters<typeof sandboxed>[0]['binds'] = []) {
        const binary = yield* findProgram(command);
        if (isWindows) return yield* windowsInput(binary, args);
        // Empty, and made by agy at sign-in. Without it agy does not look in the keyring.
        const signIn = join(homedir(), '.gemini', 'antigravity-unified-session');
        if (!existsSync(signIn)) return yield* signedOut;
        yield* Effect.try({
            // In one step, or an erase could interrupt it and still find the folder afterwards.
            try: () => mkdirSync(dataDir, { recursive: true, mode: 0o700 }),
            catch: () => new ProviderError({ kind: 'failed', message: `Could not create ${dataDir}. Check its permissions.` }),
        });
        const env = { PATH: process.env.PATH ?? '' };
        if (!sandbox) return { command: binary, args, cwd: dataDir, env };

        const keyring = yield* openKeyring;
        const box = yield* sandboxed({
            binary,
            args,
            binds: [...keyring.binds, { from: signIn, to: signIn, writable: false }, ...binds],
            env: keyring.env,
        });
        return { ...box, cwd: dataDir, env };
    });

    /** Gives what a command prints. Without the private folder: this can run while chats are deleted there. */
    const read = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
        const { stdout, stderr, exitCode } = yield* Effect.flatMap(input(args), command => Effect.mapError(runCommand(command), () => checkFailed));
        if (exitCode !== 0) return yield* sandboxFailure(stderr) ?? (/sign in/i.test(stderr) ? signedOut : checkFailed);
        return stdout;
    });

    const check = Effect.gen(function* () {
        const models = (yield* read(['models'])).split(/\r?\n/).flatMap(line => {
            const [id, label] = line.split('\t');
            return id && label ? [{ id, label }] : [];
        });
        return models.length > 0 ? groupModels(models) : yield* checkFailed;
    }).pipe(Effect.scoped, withFolder);

    const usage: Provider['usage'] = model =>
        Effect.gen(function* () {
            const { groups } = (yield* parseUsage(yield* read(['usage', '--json']))).command.data;
            // Google's models and those of others have limits of their own.
            const other = /^(claude|gpt)/.test(model) ? 'gemini-' : '3p-';
            const limits = groups.flatMap(({ buckets }) => buckets).filter(({ id }) => !id.startsWith(other));
            return yield* leastLeft(
                limits.map(({ remaining_fraction, reset_time }) => ({
                    usedPercent: remaining_fraction == null ? null : 100 * (1 - remaining_fraction),
                    resetsAt: reset_time ? Date.parse(reset_time) : null,
                }))
            );
        }).pipe(
            Effect.catchTag('SchemaError', () => checkFailed),
            Effect.scoped,
            withFolder
        );

    const open: Provider['open'] = Effect.fn('Antigravity.open')(function* ({ model, effort, systemPrompt }) {
        const scope = yield* Effect.scope;
        yield* privateChats;
        const command = yield* input(
            [
                'acp',
                '--sandbox',
                '--include-default-customizations=false',
                '--gemini-dir',
                isWindows || !sandbox ? geminiDir : '/gem',
                '--disable-telemetry',
            ],
            [{ from: dataDir, to: '/gem', writable: true }]
        );
        let active: Turn | undefined;
        let isGone = false;

        const end = Effect.fnUntraced(function* (turn: Turn, error: ProviderError | undefined, wasCutShort = false) {
            // A cancel that is still on its way would stop the next question. Interrupted, it is sent whole or not at all.
            if (turn.cancelling) yield* Fiber.interrupt(turn.cancelling);
            if (active !== turn) return;
            active = undefined;
            yield* error ? Queue.fail(turn.texts, error) : Queue.end(turn.texts);
            yield* Deferred.succeed(turn.ended, wasCutShort);
        });
        const endSession = Effect.suspend(() => {
            isGone = true;
            return active ? end(active, stopped) : Effect.void;
        });

        /** agy loses a cancel that comes before it has started on the question, so it is repeated until the answer has ended. */
        const cancel = (turn: Turn): Effect.Effect<unknown> => {
            if (turn.isInterrupting) return Effect.void;
            turn.isInterrupting = true;
            return Effect.gen(function* () {
                turn.cancelling = yield* Effect.fiber;
                while (active === turn) {
                    yield* rpc.notify('session/cancel', { sessionId });
                    yield* Effect.sleep('200 millis');
                }
            }).pipe(
                // One that cannot be written fails the question too.
                Effect.ignore,
                Effect.forkIn(scope, { startImmediately: true })
            );
        };
        const giveUp = (turn: Turn, error: ProviderError) => {
            turn.error ??= error;
            return cancel(turn);
        };

        const handle = Effect.fnUntraced(function* (turn: Turn, params: unknown) {
            const { sessionId: ofSession, update } = yield* parseUpdate(params);
            if (ofSession !== sessionId) return;
            if (!SAFE_UPDATES.includes(update.sessionUpdate)) return yield* giveUp(turn, toolAttempt);
            if (update.sessionUpdate !== 'agent_message_chunk' || turn.error) return;
            const { text } = yield* parseText(update.content);
            if (!text) return;
            if (turn.report) yield* Queue.offer(turn.texts, turn.report);
            turn.report = /^\n⚠ .*\n$/s.test(text) ? text : undefined;
            if (!turn.report) yield* Queue.offer(turn.texts, text);
        });
        const finish = (turn: Turn, stopReason: string) => {
            if (turn.error) return end(turn, turn.error);
            if (stopReason === 'end_turn') return end(turn, turn.report === undefined ? undefined : errorOf(turn.report));
            // One that nobody asked for would pass half an answer off as a finished one.
            return stopReason === 'cancelled' && turn.isInterrupting ? end(turn, undefined, true) : end(turn, failed);
        };

        const child = yield* Effect.mapError(startLineProcess(command), startError);
        const lastWords = yield* Deferred.make<never, ProviderError>();
        const lines = child.lines.pipe(
            Stream.tapError(error => Deferred.fail(lastWords, error)),
            Stream.ensuring(endSession)
        );
        const rpc = yield* makeJsonRpc(
            { ...child, lines },
            {
                header: true,
                onNotification: (method, params) =>
                    Effect.suspend(() => {
                        const turn = active;
                        if (!turn || method !== 'session/update') return Effect.void;
                        // The error could quote an answer, so it is dropped.
                        return Effect.catch(handle(turn, params), () => giveUp(turn, failed));
                    }),
                // agy asks for permission or input, and waits. Nothing is ever allowed.
                onRequest: method =>
                    Effect.andThen(
                        Effect.suspend(() => (active ? giveUp(active, toolAttempt) : Effect.void)),
                        method === 'session/request_permission' ? Effect.succeed({ outcome: { outcome: 'cancelled' } }) : Effect.fail(toolAttempt)
                    ),
                toError: error => (isSignInRequired(error) ? signedOut : errorOf(JSON.stringify(error))),
            }
        );

        const append = `${systemPrompt}\n\nNever use tools. Answer only from this conversation.`;
        const { sessionId, models } = yield* Effect.gen(function* () {
            yield* rpc
                .request('initialize', {
                    protocolVersion: 1,
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                    clientInfo: { name: 'desktop-assistant', version: packageJson.version },
                })
                .pipe(
                    // When bwrap cannot start, the write can fail before its reason has arrived.
                    Effect.catch(error => Effect.timeoutOrElse(Deferred.await(lastWords), { duration: '1 second', orElse: () => Effect.fail(error) }))
                );
            const _meta = { antigravity: { systemPrompt: { append } } };
            return yield* Effect.flatMap(rpc.request('session/new', { cwd: workDir, mcpServers: [], _meta }), parseSession);
        }).pipe(
            Effect.catchTag('SchemaError', () => failed),
            Effect.mapError(startError)
        );
        yield* rpc.request('session/set_model', { sessionId, modelId: effort ? `${model}-${effort}` : model }).pipe(
            Effect.mapError(error => {
                if (error.kind !== 'failed') return startError(error);
                // Without a network or Google's service agy has no list, and refuses every model with the same words.
                if (!models || hasEmptyList(models)) return noModels;
                return new ProviderError({ kind: 'failed', message: `Antigravity does not know the model "${model}". Choose another one.` });
            })
        );

        const ask: ProviderSession['ask'] = ({ text, jpeg }) =>
            Effect.gen(function* () {
                if (isGone) return yield* stopped;
                const turn: Turn = {
                    texts: yield* Queue.unbounded<string, ProviderError | Cause.Done>(),
                    ended: yield* Deferred.make<boolean>(),
                    isInterrupting: false,
                    cancelling: undefined,
                    error: undefined,
                    report: undefined,
                };
                active = turn;
                const image = jpeg && { type: 'image', mimeType: 'image/jpeg', data: Buffer.from(jpeg).toString('base64') };
                const prompt = [...(image ? [image] : []), { type: 'text', text }];
                // Updates do not say which question they are about. agy gives no text after the response, so that ends the turn.
                yield* rpc.request('session/prompt', { sessionId, prompt }).pipe(
                    Effect.flatMap(parseEnd),
                    Effect.matchEffect({
                        onSuccess: ({ stopReason }) => finish(turn, stopReason),
                        onFailure: error => {
                            if (error._tag === 'SchemaError') return end(turn, turn.error ?? failed);
                            if (error.kind === 'stopped') return end(turn, stopped);
                            const reason = error.kind === 'signedOut' ? new ProviderError({ kind: 'failed', message: signedOutLater }) : error;
                            return end(turn, turn.error ?? reason);
                        },
                    }),
                    Effect.forkIn(scope, { startImmediately: true })
                );
                return Stream.fromQueue(turn.texts);
            }).pipe(Stream.unwrap);

        const interrupt = Effect.suspend(() => {
            const turn = active;
            return turn ? Effect.andThen(cancel(turn), Deferred.await(turn.ended)) : Effect.succeed(false);
        });

        return { ask, interrupt };
    });

    const signIn = Effect.flatMap(findProgram(command), program =>
        windowsSignIn({
            name: 'Antigravity',
            program,
            args: ['login'],
            dataDir,
            // A browser that agy starts would look for the user's profile in `dataDir`, and open an empty one. With this PATH agy finds nothing
            // to open its link with, so that the app does it.
            env: { USERPROFILE: dataDir, PATH: dataDir, ...FILE_SIGN_IN },
            // Only what belongs in an address, and only when something else follows, so that all of it is there.
            link: /https:\/\/accounts\.google\.com\/[\w%&=?./:+~-]+(?=[^\w%&=?./:+~-])/,
        })
    );

    return {
        id: 'antigravity',
        name: 'Antigravity',
        signInCommand,
        ...(isWindows && { signIn }),
        remembersInterrupted: true,
        check,
        usage,
        open,
    };
};
