import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';
import { ModelChoice } from './provider.ts';
import { SpeechService } from './speech.ts';

export const Profile = Schema.Literals(['interview', 'sales', 'meeting', 'presentation', 'negotiation', 'exam']);
export type Profile = typeof Profile.Type;

export const NO_NOTES: Record<Profile, string> = { interview: '', sales: '', meeting: '', presentation: '', negotiation: '', exam: '' };

export const HotkeyAction = Schema.Literals([
    'moveUp',
    'moveDown',
    'moveLeft',
    'moveRight',
    'toggleVisibility',
    'toggleClickThrough',
    'nextStep',
    'answerNow',
    'shorter',
    'recap',
    'typeCode',
    'previousResponse',
    'nextResponse',
    'scrollUp',
    'scrollDown',
    'emergencyErase',
]);
export type HotkeyAction = typeof HotkeyAction.Type;

export const DEFAULT_KEYBINDS: Record<HotkeyAction, string> = {
    moveUp: 'Ctrl+Up',
    moveDown: 'Ctrl+Down',
    moveLeft: 'Ctrl+Left',
    moveRight: 'Ctrl+Right',
    toggleVisibility: 'Ctrl+\\',
    toggleClickThrough: 'Ctrl+M',
    nextStep: 'Ctrl+Enter',
    answerNow: 'Ctrl+Shift+Enter',
    shorter: 'Ctrl+Shift+,',
    recap: 'Ctrl+Shift+.',
    typeCode: 'Ctrl+Shift+/',
    previousResponse: 'Ctrl+[',
    nextResponse: 'Ctrl+]',
    scrollUp: 'Ctrl+Shift+Up',
    scrollDown: 'Ctrl+Shift+Down',
    emergencyErase: 'Ctrl+Shift+E',
};

/** One press of `emergencyErase` can be an accident. It erases when it comes a second time within this time. */
export const ERASE_AGAIN_MS = 5000;

export const Settings = Schema.Struct({
    onboarded: Schema.Boolean,
    /** For new sessions. */
    defaultModel: ModelChoice,
    /** For new sessions while the default one is out of usage. */
    fallbackModel: Schema.NullOr(ModelChoice),
    transcriptionProvider: Schema.Literals(['local', ...SpeechService.literals]),
    hasKey: Schema.Struct({ openai: Schema.Boolean, groq: Schema.Boolean }),
    /** About the user, for every call. */
    customPrompt: Schema.String,
    /** Only for calls of one kind. */
    notes: Schema.Record(Profile, Schema.String),
    /** How to answer a screenshot, in every call. */
    screenshotPrompt: Schema.String,
    profile: Profile,
    language: Schema.String,
    imageQuality: Schema.Literals(['high', 'medium', 'low']),
    audioMode: Schema.Literals(['speaker_only', 'mic_only', 'both']),
    fontSize: Schema.Finite,
    opacity: Schema.Finite,
    marker: Schema.Boolean,
    /** Sends names from what the user wrote for the call to the transcription service. */
    hearNames: Schema.Boolean,
    /** For speech to text on this computer. Without one that works, the processor does it. */
    useGraphicsCard: Schema.Boolean,
    /** Saves everything that is heard with the call, also what the others say. */
    fullText: Schema.Boolean,
    /** The window is not in Alt+Tab or on the task bar. Only on Windows. */
    hideFromTaskbar: Schema.Boolean,
    /** Which sentences are answered. What else is heard waits for the next question, or until the user wants an answer. */
    answerTo: Schema.Literals(['everything', 'questions', 'asked']),
    /** VS Code on another computer can connect too, with a code. */
    otherComputers: Schema.Boolean,
    /** The file that is open in VS Code goes to the AI with each question. */
    readOpenFile: Schema.Boolean,
    theme: Schema.String,
    keybinds: Schema.Record(HotkeyAction, Schema.String),
});
export type Settings = typeof Settings.Type;

export const SettingsPatch = Schema.Struct(Struct.map(Struct.omit(Settings.fields, ['hasKey']), Schema.optionalKey));
export type SettingsPatch = typeof SettingsPatch.Type;
