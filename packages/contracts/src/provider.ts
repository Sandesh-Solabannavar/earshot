import * as Schema from 'effect/Schema';

export const ProviderId = Schema.Literals(['claude', 'codex', 'antigravity']);
export type ProviderId = typeof ProviderId.Type;

export const ProviderState = Schema.Literals(['checking', 'ready', 'notInstalled', 'signedOut', 'noSandbox', 'failed']);
export type ProviderState = typeof ProviderState.Type;

export const Model = Schema.Struct({ id: Schema.String, label: Schema.String });
export type Model = typeof Model.Type;

export const ProviderInfo = Schema.Struct({
    id: ProviderId,
    name: Schema.String,
    state: ProviderState,
    message: Schema.String,
    /** For a terminal. Null when `providers.signIn` does it. */
    signInCommand: Schema.NullOr(Schema.String),
    models: Schema.Array(Model),
    selectedModel: Schema.String,
});
export type ProviderInfo = typeof ProviderInfo.Type;
