import * as Schema from 'effect/Schema';

export const SessionSummary = Schema.Struct({
    id: Schema.String,
    createdAt: Schema.Finite,
    lastUpdated: Schema.Finite,
    messageCount: Schema.Finite,
    screenCount: Schema.Finite,
    profile: Schema.NullOr(Schema.String),
});
export type SessionSummary = typeof SessionSummary.Type;

/** One session. Versions before 0.0.1 saved no `provider` and `model`. */
export const SessionRecord = Schema.Struct({
    sessionId: Schema.String,
    createdAt: Schema.Finite,
    lastUpdated: Schema.Finite,
    profile: Schema.NullOr(Schema.String),
    customPrompt: Schema.NullOr(Schema.String),
    provider: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    /** The model that took over when the usage of the first one ran out. */
    fallback: Schema.optionalKey(Schema.Struct({ provider: Schema.String, model: Schema.String })),
    conversationHistory: Schema.Array(Schema.Struct({ timestamp: Schema.Finite, transcription: Schema.String, ai_response: Schema.String })),
    screenAnalysisHistory: Schema.Array(
        Schema.Struct({ timestamp: Schema.Finite, prompt: Schema.String, response: Schema.String, model: Schema.String })
    ),
});
export type SessionRecord = typeof SessionRecord.Type;
