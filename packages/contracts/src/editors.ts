import * as Schema from 'effect/Schema';

export const EditorState = Schema.Struct({
    /** That were connected once and can connect again. */
    computers: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, isConnected: Schema.Boolean })),
    /** Why VS Code cannot connect at the moment, or empty. */
    error: Schema.String,
});
export type EditorState = typeof EditorState.Type;
