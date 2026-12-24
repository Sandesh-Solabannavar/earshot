import * as Schema from 'effect/Schema';

export const SessionSummary = Schema.Struct({
    id: Schema.String,
    createdAt: Schema.Finite,
    lastUpdated: Schema.Finite,
    messageCount: Schema.Finite,
    screenCount: Schema.Finite,
    hasFullText: Schema.Boolean,
    profile: Schema.NullOr(Schema.String),
});
export type SessionSummary = typeof SessionSummary.Type;

/** The first place in a session that has the words of a search. */
export const SearchHit = Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(['question', 'screen', 'heard']),
    /** In `conversationHistory`, in `screenAnalysisHistory` for a screen, or in `fullText`. */
    position: Schema.Finite,
    /** A short part of the question, the answer or the sentence. */
    text: Schema.String,
});
export type SearchHit = typeof SearchHit.Type;

/** A sentence of a call, by the user or by the others. */
export const HeardLine = Schema.Struct({ timestamp: Schema.Finite, isOwn: Schema.Boolean, text: Schema.String });
export type HeardLine = typeof HeardLine.Type;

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
    /** Everything that was heard, in its order. Only when the user wanted it saved. */
    fullText: Schema.optionalKey(Schema.Array(HeardLine)),
    /** Markdown with the summary, the next steps and a draft of an email. Only when the user asked for it. */
    summary: Schema.optionalKey(Schema.String),
});
export type SessionRecord = typeof SessionRecord.Type;
