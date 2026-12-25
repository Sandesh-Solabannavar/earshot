import * as Schema from 'effect/Schema';
import { ProviderId } from './provider.ts';

export const Answer = Schema.Struct({
    id: Schema.String,
    /** An aside is about the call itself: a recap, or a shorter version of an answer. */
    kind: Schema.Literals(['question', 'screen', 'aside']),
    question: Schema.String,
    text: Schema.String,
    done: Schema.Boolean,
    /** Which version of the file in VS Code the AI knew. Missing when it knew none. */
    fileVersion: Schema.optionalKey(Schema.String),
});
export type Answer = typeof Answer.Type;

/** The newest question that is being answered. Null from the first words of the answer on. */
const Asked = Schema.NullOr(Schema.Struct({ kind: Answer.fields.kind, question: Schema.String }));

export const SessionState = Schema.Struct({
    status: Schema.Literals(['idle', 'starting', 'listening', 'answering']),
    message: Schema.String,
    isError: Schema.Boolean,
    startedAt: Schema.NullOr(Schema.Finite),
    provider: Schema.NullOr(ProviderId),
    model: Schema.NullOr(Schema.String),
    asked: Asked,
    /** Whether speech is heard right now, from where the questions come. Null until the first. */
    sound: Schema.NullOr(Schema.Boolean),
    answers: Schema.Array(Answer),
});
export type SessionState = typeof SessionState.Type;

export const SessionEvent = Schema.Union([
    Schema.Struct({ type: Schema.Literal('snapshot'), state: SessionState }),
    Schema.Struct({
        type: Schema.Literal('status'),
        status: SessionState.fields.status,
        message: Schema.String,
        isError: Schema.Boolean,
        asked: Asked,
    }),
    Schema.Struct({ type: Schema.Literal('answer'), answer: Answer, asked: Asked }),
    Schema.Struct({ type: Schema.Literal('sound'), sound: Schema.Boolean }),
]);
export type SessionEvent = typeof SessionEvent.Type;

/** What a sound test has found out about the call or the microphone so far. */
const TestedSource = Schema.Struct({
    /** From 0 to 1, of the last moment. */
    loudness: Schema.Finite,
    /** Whether something as loud as speech was heard. False when the recording broke. */
    hasSound: Schema.Boolean,
    /** What was understood, or empty. */
    text: Schema.String,
    /** Why it cannot be heard or understood, or empty. */
    error: Schema.String,
});
export type TestedSource = typeof TestedSource.Type;

/** How long a sound test listens. */
export const SOUND_TEST_SECONDS = 10;

/** Null stands for what the settings do not listen to. */
export const SoundTest = Schema.Struct({
    secondsLeft: Schema.Finite,
    call: Schema.NullOr(TestedSource),
    me: Schema.NullOr(TestedSource),
});
export type SoundTest = typeof SoundTest.Type;
