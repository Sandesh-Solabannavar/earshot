import * as Schema from 'effect/Schema';
import * as Rpc from 'effect/rpc/Rpc';
import * as RpcGroup from 'effect/rpc/RpcGroup';
import { MAX_FILE } from './editorLink.ts';
import { EditorState } from './editors.ts';
import { SearchHit, SessionRecord, SessionSummary } from './history.ts';
import { ModelChoice, ProviderId, ProviderInfo, Usage } from './provider.ts';
import { SessionEvent, SoundTest } from './session.ts';
import { Settings, SettingsPatch } from './settings.ts';
import { SpeechModel, SpeechService } from './speech.ts';

/** The only error on the wire. Its message is always safe to show. */
export class AppError extends Schema.TaggedError<AppError>()('AppError', { message: Schema.String }) {}

export const MAX_QUERY = 200;

const error = AppError;
const historyId = { id: Schema.String.check(Schema.isPattern(/^\d{1,20}$/)) };

export const Api = RpcGroup.make(
    Rpc.make('providers.list', { success: Schema.Array(ProviderInfo), error }),
    Rpc.make('providers.refresh', { success: Schema.Array(ProviderInfo), error }),
    /** Ends when the user has signed in in the browser. An interrupt cancels it. */
    Rpc.make('providers.signIn', { payload: { id: ProviderId }, error }),
    /** Null when it cannot be found out. Asks no question. It can take seconds. */
    Rpc.make('providers.usage', {
        payload: { provider: ProviderId, model: ModelChoice.fields.model },
        success: Schema.NullOr(Usage),
        error,
    }),
    Rpc.make('settings.get', { success: Settings, error }),
    Rpc.make('settings.update', { payload: SettingsPatch, success: Settings, error }),
    Rpc.make('settings.restoreDefaults', { success: Settings, error }),
    Rpc.make('settings.setKey', { payload: { provider: SpeechService, key: Schema.String }, success: Settings, error }),
    Rpc.make('session.start', { error }),
    Rpc.make('session.stop', { error }),
    Rpc.make('session.ask', { payload: { text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)) }, error }),
    /** Answers what was heard, without the wait for a pause. */
    Rpc.make('session.answerNow', { error }),
    /** Asks for a shorter version of the answer with this id. Like a recap, it does nothing while an answer is on its way. */
    Rpc.make('session.shorten', { payload: { id: Schema.String }, error }),
    /** Asks for the main points of the call so far. */
    Rpc.make('session.recap', { error }),
    /** Keeps the text so far as the answer. */
    Rpc.make('session.stopAnswer', { error }),
    Rpc.make('session.askScreenshot', { payload: { jpeg: Schema.Uint8Array.check(Schema.isMaxLength(8 * 1024 * 1024)) }, error }),
    Rpc.make('session.micAudio', { payload: { pcm: Schema.Uint8Array.check(Schema.isMaxLength(48_000)) }, error }),
    /** What the computer plays. Only the desktop app on Windows sends it. */
    Rpc.make('session.callAudio', { payload: { pcm: Schema.Uint8Array.check(Schema.isMaxLength(48_000)) }, error }),
    Rpc.make('session.events', { success: SessionEvent, error, stream: true }),
    /** Listens for a few seconds without a session, and ends by itself. The page sends the sound as in a session. */
    Rpc.make('sound.test', { success: SoundTest, error, stream: true }),
    /** Of the connection to VS Code. Begins with the current state. */
    Rpc.make('editors.state', { success: EditorState, error, stream: true }),
    /** Gives a code with which one VS Code can connect, once. Whoever has it can connect. */
    Rpc.make('editors.pair', { success: Schema.String, error }),
    Rpc.make('editors.remove', { payload: { id: Schema.String }, error }),
    /** Types into the open file of VS Code, and ends when that is done or was stopped there. With a version, the code is what that file should become. */
    Rpc.make('editors.type', {
        payload: { code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2 * MAX_FILE)), version: Schema.optionalKey(Schema.String) },
        error,
    }),
    /** Of the speech model on this computer. Begins with the current state. */
    Rpc.make('speech.model', { success: SpeechModel, error, stream: true }),
    /** Only begins it. */
    Rpc.make('speech.download', { error }),
    /** Deletes the speech model, or stops its download. */
    Rpc.make('speech.remove', { error }),
    Rpc.make('history.list', { success: Schema.Array(SessionSummary), error }),
    /** Finds the words of the query in the questions and answers. */
    Rpc.make('history.search', {
        payload: { query: Schema.String.check(Schema.isMaxLength(MAX_QUERY)) },
        success: Schema.Array(SearchHit),
        error,
    }),
    Rpc.make('history.get', { payload: historyId, success: SessionRecord, error }),
    Rpc.make('history.delete', { payload: historyId, error }),
    /** Writes the summary of a call, saves it with the call and gives it back. It can take minutes. An interrupt stops it. */
    Rpc.make('history.summarize', { payload: historyId, success: Schema.String, error }),
    Rpc.make('history.deleteAll', { error }),
    /** What went wrong and how long it took in the last days, as text to read and copy. Never anything that was said. */
    Rpc.make('log.report', { success: Schema.String, error }),
    Rpc.make('data.eraseAll', { error })
);
