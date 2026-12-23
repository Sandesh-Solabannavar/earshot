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

export const SessionState = Schema.Struct({
    status: Schema.Literals(['idle', 'starting', 'listening', 'answering']),
    message: Schema.String,
    isError: Schema.Boolean,
    startedAt: Schema.NullOr(Schema.Finite),
    provider: Schema.NullOr(ProviderId),
    model: Schema.NullOr(Schema.String),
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
    }),
    Schema.Struct({ type: Schema.Literal('answer'), answer: Answer }),
]);
export type SessionEvent = typeof SessionEvent.Type;
