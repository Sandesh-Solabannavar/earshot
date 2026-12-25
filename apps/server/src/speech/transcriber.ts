// The service that turns speech into text, as the user has chosen it.
import { AppError, type SpeechService } from '@earshot/contracts';
import * as Effect from 'effect/Effect';
import type { SessionConfig } from '../session/Session.ts';
import type { Settings } from '../storage/Settings.ts';
import type { LocalSpeech } from './LocalSpeech.ts';
import { transcribe } from './transcribe.ts';

const KEYS = { openai: 'an OpenAI key', groq: 'a Groq key' };

interface Services {
    readonly settings: Settings['Service'];
    readonly localSpeech: LocalSpeech['Service'];
}

const keyOf = Effect.fn('transcriber.keyOf')(function* (settings: Settings['Service'], provider: SpeechService) {
    const key = yield* settings.key(provider);
    return key ?? (yield* new AppError({ message: `Listening needs ${KEYS[provider]}. Save one, then start again.` }));
});

/** Fails when nothing can be turned into text. */
export const checkTranscriber = (
    { settings, localSpeech }: Services,
    { transcriptionProvider: provider, language }: Pick<SessionConfig, 'transcriptionProvider' | 'language'>
) => (provider === 'local' ? localSpeech.check(language) : Effect.asVoid(keyOf(settings, provider)));

/** Gives a function that turns one sentence into text, until the scope ends. */
export const openTranscriber = (
    { settings, localSpeech }: Services,
    {
        transcriptionProvider: provider,
        language,
        names,
        useGraphicsCard,
    }: Pick<SessionConfig, 'transcriptionProvider' | 'language' | 'names' | 'useGraphicsCard'>,
    url?: string
) =>
    provider === 'local'
        ? localSpeech.open(language, useGraphicsCard)
        : Effect.map(
              keyOf(settings, provider),
              key => (pcm16k: Uint8Array) => transcribe(pcm16k, { provider, key, language, names, ...(url && { url }) })
          );
