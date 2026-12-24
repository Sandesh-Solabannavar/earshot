import * as Schema from 'effect/Schema';

export const ProviderId = Schema.Literals(['claude', 'codex', 'antigravity']);
export type ProviderId = typeof ProviderId.Type;

export const ProviderState = Schema.Literals(['checking', 'ready', 'notInstalled', 'signedOut', 'noSandbox', 'failed']);
export type ProviderState = typeof ProviderState.Type;

/** `efforts` are the levels of thinking it can be asked with, from the lowest to the highest. Empty when it has none. */
export const Model = Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    efforts: Schema.Array(Schema.String),
    /** What it begins with when it is chosen. */
    defaultEffort: Schema.NullOr(Schema.String),
});
export type Model = typeof Model.Type;

/** What answers. `effort` is null for a model without levels. */
export const ModelChoice = Schema.Struct({ provider: ProviderId, model: Schema.NonEmptyString, effort: Schema.NullOr(Schema.String) });
export type ModelChoice = typeof ModelChoice.Type;

/** What each provider begins with. A call cannot wait long, so these are fast ones. */
export const DEFAULT_MODELS: Record<ProviderId, ModelChoice> = {
    claude: { provider: 'claude', model: 'claude-sonnet-5-6', effort: 'medium' },
    codex: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' },
    antigravity: { provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low' },
};

export const ProviderInfo = Schema.Struct({
    id: ProviderId,
    name: Schema.String,
    state: ProviderState,
    message: Schema.String,
    /** For a terminal. Null when `providers.signIn` does it. */
    signInCommand: Schema.NullOr(Schema.String),
    models: Schema.Array(Model),
});
export type ProviderInfo = typeof ProviderInfo.Type;

/** The limit of a subscription that has the least left, for one model. */
export const Usage = Schema.Struct({
    /** 0 only when it is used up. */
    percentLeft: Schema.Finite,
    /** Null when nobody knows. */
    resetsAt: Schema.NullOr(Schema.Finite),
});
export type Usage = typeof Usage.Type;
