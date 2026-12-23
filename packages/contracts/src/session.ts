import * as Schema from 'effect/Schema';
import { ProviderId } from './provider.ts';

export const Answer = Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(['question', 'screen']),
    question: Schema.String,
    text: Schema.String,
    done: Schema.Boolean,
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
