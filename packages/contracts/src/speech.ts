import * as Schema from 'effect/Schema';

/** The services on the internet that turn speech into text. Each needs a key. */
export const SpeechService = Schema.Literals(['openai', 'groq']);
export type SpeechService = typeof SpeechService.Type;

/** What the speech model on this computer needs, in megabytes. */
export const SPEECH_MODEL_MB = 335;

/** The state of the speech model on this computer. */
export const SpeechModel = Schema.Struct({
    status: Schema.Literals(['missing', 'loading', 'ready']),
    /** How much is downloaded. */
    megabytes: Schema.Finite,
    /** Why the last download stopped, or empty. */
    error: Schema.String,
});
export type SpeechModel = typeof SpeechModel.Type;

/** "de" for "de-DE". */
export function languageCode(language: string) {
    const code = (language || 'en').split('-')[0]!;
    return code === 'cmn' ? 'zh' : code;
}

const MODEL_LANGUAGES = ['en', 'fr', 'de', 'it', 'es', 'pt', 'el', 'nl', 'pl', 'zh', 'ja', 'ko', 'vi', 'ar'];
/** Whether the speech model on this computer knows the language. */
export const worksOnComputer = (language: string) => MODEL_LANGUAGES.includes(languageCode(language));
