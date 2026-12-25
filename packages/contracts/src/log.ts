import * as Schema from 'effect/Schema';

/** What only the window can notice. The server writes it in the log. Never anything that was said, written or shown. */
export const DesktopEntry = Schema.Union([
    Schema.Struct({ event: Schema.Literal('start'), version: Schema.String, platform: Schema.String, arch: Schema.String }),
    /** The server ended by itself. */
    Schema.Struct({ event: Schema.Literal('serverGone'), code: Schema.Finite, willRestart: Schema.Boolean }),
    Schema.Struct({ event: Schema.Literal('pageGone'), reason: Schema.String }),
    /** The page no longer reacts to the user, and reacts again. */
    Schema.Struct({ event: Schema.Literals(['pageFrozen', 'pageBack']) }),
    /** The process with which Chromium draws. */
    Schema.Struct({ event: Schema.Literal('drawingGone'), reason: Schema.String }),
]);
export type DesktopEntry = typeof DesktopEntry.Type;

/** It can be sent later than it happened: without a server it waits for the next one. */
export const LogMessage = Schema.Struct({ type: Schema.Literal('log'), time: Schema.Finite, entry: DesktopEntry });
export type LogMessage = typeof LogMessage.Type;
