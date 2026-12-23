import type { Model, ProviderId } from '@earshot/contracts';
import type * as Effect from 'effect/Effect';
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

export interface Provider {
    readonly id: ProviderId;
    readonly name: string;
    readonly defaultModel: string;
    /** What the user runs in a terminal to sign in. Null when the app does it itself, with `signIn`. */
    readonly signInCommand: string | null;
    /** Opens the browser and waits until the user has signed in there. Only on Windows, for a sign-in that belongs to this app. */
    readonly signIn?: Effect.Effect<void, ProviderError>;
    /** The CLI keeps a question whose answer was interrupted. */
    readonly remembersInterrupted: boolean;
    readonly check: Effect.Effect<ReadonlyArray<Model>, ProviderError>;
    /**
     * Closing the scope ends the process.
     *
     * Adapters: it can be interrupted while it waits, so no waiting in the acquire part of `acquireRelease`. Unexpected
     * exceptions become a `ProviderError` here too.
     */
    readonly open: (input: { readonly model: string; readonly systemPrompt: string }) => Effect.Effect<ProviderSession, ProviderError, Scope.Scope>;
}

/** What a message says instead of a command, where the app signs in itself. */
export const IN_SETTINGS = 'Sign in under Settings, Providers';

/** Where a message tells the user to run a command. */
export const TERMINAL = process.platform === 'win32' ? 'PowerShell' : 'a terminal';
