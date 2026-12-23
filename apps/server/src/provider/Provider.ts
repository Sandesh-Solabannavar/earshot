import type { Model, ModelChoice, ProviderId } from '@earshot/contracts';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import type * as Stream from 'effect/Stream';

/** The user sees `message`, so it never contains a question or an answer. */
export class ProviderError extends Schema.TaggedError<ProviderError>()('ProviderError', {
    kind: Schema.Literals(['notInstalled', 'signedOut', 'noSandbox', 'usageLimit', 'toolAttempt', 'stopped', 'failed']),
    message: Schema.String,
}) {}

export interface ProviderSession {
    /**
     * Text pieces. Ends with the answer, also when it was interrupted.
     * After `usageLimit`, `toolAttempt` and `failed` the session can be asked again. A session whose process is gone fails with `stopped`.
     *
     * Adapters: the question counts as running from the first, synchronous step of the stream, so that an interrupt right
     * after it is not lost. Give only non-empty text. Skip output that is not a message, such as a notice. Turn
     * unexpected exceptions, for example from a message with an unexpected shape, into a `ProviderError`.
     */
    readonly ask: (input: { readonly text: string; readonly jpeg?: Uint8Array | undefined }) => Stream.Stream<string, ProviderError>;
    /** Returns when the running answer has ended: true when it was cut short, false when it had already finished by itself. */
    readonly interrupt: Effect.Effect<boolean>;
}

/** `until` is null when nobody knows. */
export interface OutOfUsage {
    readonly until: number | null;
}

/** Whether one of these limits is used up now. */
export const usedUp = (limits: ReadonlyArray<{ readonly usedPercent: number; readonly resetsAt: number | null }>) =>
    Effect.map(Clock.currentTimeMillis, (now): OutOfUsage | null => {
        const ends = limits.flatMap(({ usedPercent, resetsAt }) => {
            // A time that is missing can also come as 0, or not be a time at all.
            const end = resetsAt || null;
            return usedPercent >= 100 && (end ?? Infinity) > now ? [end] : [];
        });
        if (ends.length === 0) return null;
        return { until: ends.reduce((last, end) => (last === null || end === null ? null : Math.max(last, end))) };
    });

/** The first of the preferred levels that the model has is the one it begins with. */
export const describeModel = (
    { id, label, efforts }: Pick<Model, 'id' | 'label' | 'efforts'>,
    ...preferred: ReadonlyArray<string | null | undefined>
): Model => ({ id, label, efforts, defaultEffort: preferred.find(effort => effort && efforts.includes(effort)) ?? efforts[0] ?? null });

export interface Provider {
    readonly id: ProviderId;
    readonly name: string;
    /** What the user runs in a terminal to sign in. Null when the app does it itself, with `signIn`. */
    readonly signInCommand: string | null;
    /** Opens the browser and waits until the user has signed in there. Only on Windows, for a sign-in that belongs to this app. */
    readonly signIn?: Effect.Effect<void, ProviderError>;
    /** The CLI keeps a question whose answer was interrupted. */
    readonly remembersInterrupted: boolean;
    readonly check: Effect.Effect<ReadonlyArray<Model>, ProviderError>;
    /** Null while the subscription still answers with this model. Asks no question. It can take seconds. */
    readonly outOfUsage: (model: string) => Effect.Effect<OutOfUsage | null, ProviderError>;
    /**
     * Closing the scope ends the process.
     *
     * Adapters: it can be interrupted while it waits, so no waiting in the acquire part of `acquireRelease`. Unexpected
     * exceptions become a `ProviderError` here too.
     */
    readonly open: (
        input: Pick<ModelChoice, 'model' | 'effort'> & { readonly systemPrompt: string }
    ) => Effect.Effect<ProviderSession, ProviderError, Scope.Scope>;
}

/** What a message says instead of a command, where the app signs in itself. */
export const IN_SETTINGS = 'Sign in under Settings, Providers';

/** Where a message tells the user to run a command. */
export const TERMINAL = process.platform === 'win32' ? 'PowerShell' : 'a terminal';
