import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Model } from '@earshot/contracts';
import type * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import { claudeEnvironment } from '../process/environment.ts';
import { runCommand, startLineProcess } from '../process/lineProcess.ts';
import { findProgram } from '../process/sandbox.ts';
import { describeModel, type Provider, ProviderError, type ProviderSession, TERMINAL, usedUp } from './Provider.ts';

// Call audio is untrusted, so everything that could act on the computer is off.
const SAFE_ARGS = [
    '-p',
    ...['--input-format', 'stream-json'],
    ...['--output-format', 'stream-json'],
    '--verbose',
    '--include-partial-messages',
    ...['--tools', ''],
    '--strict-mcp-config',
    ...['--setting-sources', ''],
    '--disable-slash-commands',
    '--no-session-persistence',
];

const SIGN_IN_COMMAND = 'claude auth login';

/** For a Claude Code that does not tell its models. */
const MODELS = [
    { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
    { id: 'claude-opus-5-6', label: 'Opus 5.6' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
].map(model => describeModel({ ...model, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, 'medium'));

/** Everything else, also what a later CLI adds, counts as a tool. */
const SAFE_BLOCKS = ['text', 'thinking', 'redacted_thinking'];

const Block = Schema.Struct({ type: Schema.String });
const parseLine = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]))
);
const parseStreamEvent = Schema.decodeUnknownEffect(
    Schema.Struct({
        event: Schema.Struct({
            content_block: Schema.optional(Block),
            delta: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String), text: Schema.optional(Schema.String) })),
        }),
    })
);
const parseAssistant = Schema.decodeUnknownEffect(Schema.Struct({ message: Schema.Struct({ content: Schema.Array(Block) }) }));
const Result = Schema.Struct({
    subtype: Schema.String,
    is_error: Schema.Boolean,
    result: Schema.optional(Schema.String),
    api_error_status: Schema.optional(Schema.Unknown),
    terminal_reason: Schema.optional(Schema.NullOr(Schema.String)),
});
const parseResult = Schema.decodeUnknownEffect(Result);

const decodeControl = Schema.decodeUnknownOption(
    Schema.fromJsonString(
        Schema.Struct({ type: Schema.Literal('control_response'), response: Schema.Struct({ response: Schema.optional(Schema.Unknown) }) })
    )
);
const parseModels = Schema.decodeUnknownEffect(
    Schema.Struct({
        models: Schema.Array(
            Schema.Struct({
                value: Schema.String,
                resolvedModel: Schema.optional(Schema.NullOr(Schema.String)),
                displayName: Schema.String,
                supportedEffortLevels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
            })
        ),
    })
);
const Limit = Schema.Struct({
    utilization: Schema.optional(Schema.NullOr(Schema.Finite)),
    resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const parseUsage = Schema.decodeUnknownEffect(
    Schema.Struct({
        rate_limits: Schema.optional(
            Schema.NullOr(
                Schema.Struct({
                    five_hour: Schema.optional(Schema.NullOr(Limit)),
                    seven_day: Schema.optional(Schema.NullOr(Limit)),
                    model_scoped: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ ...Limit.fields, display_name: Schema.String })))),
                })
            )
        ),
    })
);

const loggedIn = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean })));

interface Turn {
    readonly texts: Queue.Queue<string, ProviderError | Cause.Done>;
    /** Whether the answer was cut short. */
    readonly ended: Deferred.Deferred<boolean>;
    hasStarted: boolean;
    isInterrupting: boolean;
    usedTool: boolean;
}

const stopped = new ProviderError({ kind: 'stopped', message: 'Claude stopped. Try again.' });

const errorOf = (turn: Turn, { subtype, is_error, result, api_error_status }: typeof Result.Type) => {
    if (turn.usedTool)
        return new ProviderError({ kind: 'toolAttempt', message: 'Claude tried to use a tool, so its answer was stopped. Ask again.' });
    if (!is_error && subtype === 'success') return undefined;
    // With another subtype the CLI gives details for developers, not a message.
    const reason = subtype === 'success' ? result?.trim().slice(0, 300) : undefined;
    const isLimit = api_error_status === 429 || /limit/i.test(reason ?? '');
    return new ProviderError({
        kind: isLimit ? 'usageLimit' : 'failed',
        message: reason ? `Claude: ${reason}` : 'Claude could not answer. Try again.',
    });
};

/** Runs the user's own signed-in Claude Code as one long-lived, text-only process. */
export const makeClaude = ({ command = 'claude', workDir }: { readonly command?: string; readonly workDir: string }): Provider => {
    const input = (args: ReadonlyArray<string>) =>
        Effect.try({
            // In one step, or an erase could interrupt it and still find the folder afterwards.
            try: () => mkdirSync(workDir, { recursive: true, mode: 0o700 }),
            catch: () => new ProviderError({ kind: 'failed', message: `Could not create ${workDir}. Check its permissions.` }),
        }).pipe(
            // Windows would find other kinds of programs too, and look in the current folder first.
            Effect.andThen(process.platform === 'win32' ? findProgram(command) : Effect.succeed(command)),
            Effect.map(program => ({ command: program, args, cwd: workDir, env: claudeEnvironment(process.env) }))
        );

    /** A command line on Windows holds only 32,767 characters, so there the prompt goes through a file until the session ends. */
    const promptArgs = Effect.fnUntraced(function* (systemPrompt: string) {
        if (process.platform !== 'win32') return ['--system-prompt', systemPrompt];
        const file = join(workDir, `prompt-${randomUUID()}.txt`);
        yield* Effect.acquireRelease(
            Effect.try({
                try: () => {
                    mkdirSync(workDir, { recursive: true });
                    // What a killed server left. A Claude that runs has read its own at the start.
                    for (const name of readdirSync(workDir)) if (name.startsWith('prompt-')) rmSync(join(workDir, name), { force: true });
                    writeFileSync(file, systemPrompt);
                },
                catch: () => new ProviderError({ kind: 'failed', message: `Could not write to ${workDir}. Check its permissions.` }),
            }),
            // Another program, such as a virus scanner, can hold it. Then the next session deletes it.
            () => Effect.ignore(Effect.try(() => rmSync(file, { force: true })))
        );
        return ['--system-prompt-file', file];
    });

    const check = Effect.gen(function* () {
        const { stdout } = yield* Effect.flatMap(input(['auth', 'status']), runCommand);
        const status = yield* Effect.mapError(
            loggedIn(stdout),
            () => new ProviderError({ kind: 'failed', message: `Could not check the Claude sign-in. Run "claude auth status" in ${TERMINAL}.` })
        );
        if (!status.loggedIn)
            return yield* new ProviderError({ kind: 'signedOut', message: `Claude is signed out. Run "${SIGN_IN_COMMAND}" in ${TERMINAL}.` });
        return yield* Effect.orElseSucceed(listModels, () => MODELS);
    });

    /** Asks Claude Code itself, not a model. */
    const control = Effect.fnUntraced(
        function* (subtype: string) {
            const { lines, write } = yield* Effect.flatMap(input(SAFE_ARGS), startLineProcess);
            yield* write(JSON.stringify({ type: 'control_request', request_id: subtype, request: { subtype } }));
            const answer = yield* lines.pipe(
                Stream.map(line => decodeControl(line)),
                Stream.filter(Option.isSome),
                Stream.runHead
            );
            return Option.getOrUndefined(Option.flatten(answer))?.response.response;
        },
        Effect.scoped,
        // Its message can be raw stderr.
        Effect.mapError(error => (error.kind === 'stopped' ? stopped : error)),
        Effect.timeoutOrElse({ duration: '15 seconds', orElse: () => Effect.fail(stopped) })
    );

    const listModels = Effect.gen(function* () {
        const { models } = yield* Effect.flatMap(control('initialize'), parseModels);
        const listed = new Map<string, Model>();
        // The first one only says which of the others Claude Code would take. Two names can mean the same model.
        for (const { value, resolvedModel, displayName, supportedEffortLevels } of models) {
            const id = resolvedModel ?? value;
            if (value === 'default' || listed.has(id)) continue;
            listed.set(id, describeModel({ id, label: displayName, efforts: supportedEffortLevels ?? [] }, 'medium'));
        }
        return listed.size > 0 ? [...listed.values()] : MODELS;
    });

    const outOfUsage: Provider['outOfUsage'] = Effect.fn('Claude.outOfUsage')(function* (model) {
        const { rate_limits: limits } = yield* Effect.catchTag(Effect.flatMap(control('get_usage'), parseUsage), 'SchemaError', () => stopped);
        // Some limits are only for one kind of model, such as "Opus" or "Opus 5.6".
        const ofModel =
            limits?.model_scoped?.filter(({ display_name }) => model.includes(display_name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))) ?? [];
        return yield* usedUp(
            [limits?.five_hour, limits?.seven_day, ...ofModel].flatMap(limit =>
                limit ? [{ usedPercent: limit.utilization ?? 0, resetsAt: limit.resets_at ? Date.parse(limit.resets_at) : null }] : []
            )
        );
    });

    const open: Provider['open'] = Effect.fn('Claude.open')(function* ({ model, effort, systemPrompt }) {
        const prompt = yield* promptArgs(systemPrompt);
        const { lines, write } = yield* Effect.flatMap(
            input([...SAFE_ARGS, '--model', model, ...(effort ? ['--effort', effort] : []), ...prompt]),
            startLineProcess
        );
        let active: Turn | undefined;
        let isGone = false;
        let interruptId = 0;

        const end = Effect.fnUntraced(function* (turn: Turn, error: ProviderError | undefined, wasCutShort = false) {
            active = undefined;
            yield* error ? Queue.fail(turn.texts, error) : Queue.end(turn.texts);
            yield* Deferred.succeed(turn.ended, wasCutShort);
        });
        const endSession = Effect.suspend(() => {
            isGone = true;
            return active ? end(active, stopped) : Effect.void;
        });
        // After a failed write no result may ever come, even while the process still runs.
        const send = (message: object) =>
            write(JSON.stringify(message)).pipe(
                Effect.onError(() => endSession),
                Effect.mapError(() => stopped)
            );

        const sendInterrupt = Effect.suspend(() =>
            send({ type: 'control_request', request_id: `interrupt-${++interruptId}`, request: { subtype: 'interrupt' } })
        );
        /** The CLI ignores an interrupt for a question it has not started on, so an early one waits for the start. */
        const interruptTurn = Effect.fnUntraced(function* (turn: Turn) {
            if (turn.isInterrupting) return;
            turn.isInterrupting = true;
            if (turn.hasStarted) yield* sendInterrupt;
        });
        const start = Effect.fnUntraced(function* (turn: Turn) {
            if (turn.hasStarted) return;
            turn.hasStarted = true;
            if (turn.isInterrupting) yield* sendInterrupt;
        });
        const refuseTool = (turn: Turn) => {
            turn.usedTool = true;
            return interruptTurn(turn);
        };

        const handle = Effect.fnUntraced(function* (line: string) {
            const turn = active;
            if (!turn) return;
            // The CLI can print a notice between its messages.
            const message = yield* Effect.orElseSucceed(parseLine(line), () => undefined);
            if (!message) return;
            switch (message.type) {
                case 'system':
                    if (message.subtype === 'init') yield* start(turn);
                    return;
                case 'stream_event': {
                    yield* start(turn);
                    const { content_block, delta } = (yield* parseStreamEvent(message)).event;
                    if (content_block && !SAFE_BLOCKS.includes(content_block.type)) yield* refuseTool(turn);
                    if (delta?.type === 'text_delta' && delta.text && !turn.usedTool) yield* Queue.offer(turn.texts, delta.text);
                    return;
                }
                case 'assistant': {
                    yield* start(turn);
                    const { content } = (yield* parseAssistant(message)).message;
                    if (!content.every(({ type }) => SAFE_BLOCKS.includes(type))) yield* refuseTool(turn);
                    return;
                }
                // The CLI asks for permission or input. Nothing is ever allowed.
                case 'control_request':
                    yield* start(turn);
                    return yield* refuseTool(turn);
                case 'result': {
                    const result = yield* parseResult(message);
                    const wasAborted = result.terminal_reason?.startsWith('aborted') ?? result.subtype === 'error_during_execution';
                    // Before the start the interrupt is only waiting and was not sent.
                    if (turn.isInterrupting && turn.hasStarted && !turn.usedTool && wasAborted) return yield* end(turn, undefined, true);
                    return yield* end(turn, errorOf(turn, result));
                }
            }
        });

        yield* Stream.runForEach(lines, handle).pipe(
            // Every reason counts as stopped, also a message with an unexpected shape. The cause could quote an answer, so it is dropped.
            Effect.onExit(() => endSession),
            Effect.catchCause(() => Effect.void),
            Effect.forkScoped({ startImmediately: true })
        );

        const ask: ProviderSession['ask'] = ({ text, jpeg }) =>
            Effect.gen(function* () {
                if (isGone) return yield* stopped;
                const turn: Turn = {
                    texts: yield* Queue.unbounded<string, ProviderError | Cause.Done>(),
                    ended: yield* Deferred.make<boolean>(),
                    hasStarted: false,
                    isInterrupting: false,
                    usedTool: false,
                };
                active = turn;
                const image = jpeg && {
                    type: 'image',
                    source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(jpeg).toString('base64') },
                };
                const content = [...(image ? [image] : []), { type: 'text', text }];
                yield* send({ type: 'user', message: { role: 'user', content } });
                return Stream.fromQueue(turn.texts);
            }).pipe(Stream.unwrap);

        const interrupt = Effect.suspend(() => {
            const turn = active;
            // A failed write ends the turn as well.
            return turn ? Effect.andThen(Effect.ignore(interruptTurn(turn)), Deferred.await(turn.ended)) : Effect.succeed(false);
        });

        return { ask, interrupt };
    });

    return {
        id: 'claude',
        name: 'Claude',
        signInCommand: SIGN_IN_COMMAND,
        remembersInterrupted: true,
        check,
        outOfUsage,
        open,
    };
};
