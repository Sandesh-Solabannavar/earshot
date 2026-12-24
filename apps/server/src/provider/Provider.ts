import type { Model, ModelChoice, ProviderId, Usage } from '@earshot/contracts';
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

/** Of these limits the one with the least left now. A percentage that nobody knows is null. */
export const leastLeft = (limits: ReadonlyArray<{ readonly usedPercent: number | null | undefined; readonly resetsAt: number | null }>) =>
    Effect.map(Clock.currentTimeMillis, (now): Usage | null => {
        const running = limits.flatMap(({ usedPercent, resetsAt }) => {
            // A time that is missing can also come as 0, or not be a time at all.
            const end = resetsAt || null;
            return usedPercent == null || (end ?? Infinity) <= now ? [] : [{ left: Math.max(0, 100 - usedPercent), end }];
        });
        if (running.length === 0) return null;
        const least = Math.min(...running.map(({ left }) => left));
        // All that are used up have to renew.
        const ends = running.filter(({ left }) => left === least).map(({ end }) => end);
        return {
            percentLeft: least === 0 ? 0 : Math.max(1, Math.round(least)),
            resetsAt: ends.reduce((last, end) => (last === null || end === null ? null : Math.max(last, end))),
        };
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
    /** What the subscription has left for this model. Null when nobody knows. Asks no question. It can take seconds. */
    readonly usage: (model: string) => Effect.Effect<Usage | null, ProviderError>;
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
