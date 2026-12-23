// Speech to text by a service on the internet.
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

const SAMPLE_RATE = 16000;

const PROVIDERS = {
    openai: {
        name: 'OpenAI',
        url: 'https://api.openai.com/v1/audio/transcriptions',
        model: 'gpt-transcribe',
        fields: (language: string) => [['languages[]', language]] as const,
    },
    groq: {
        name: 'Groq',
        url: 'https://api.groq.com/openai/v1/audio/transcriptions',
        model: 'whisper-large-v3-turbo',
        fields: (language: string) =>
            [
                ['language', language],
                ['temperature', '0'],
                ['response_format', 'verbose_json'],
            ] as const,
    },
};

/** The user sees `message`, so it never contains the key or what was said. */
export class TranscriptionError extends Schema.TaggedError<TranscriptionError>()('TranscriptionError', { message: Schema.String }) {}

const Transcript = Schema.fromJsonString(
    Schema.Struct({
        text: Schema.String,
        segments: Schema.optional(
            Schema.NullOr(Schema.Array(Schema.Struct({ text: Schema.String, no_speech_prob: Schema.Number, avg_logprob: Schema.Number })))
        ),
    })
);

const ErrorBody = Schema.fromJsonString(
    Schema.Struct({ error: Schema.Struct({ message: Schema.optional(Schema.Unknown), code: Schema.optional(Schema.Unknown) }) })
);

const uint16 = (value: number) => Buffer.from(Uint16Array.of(value).buffer);
const uint32 = (value: number) => Buffer.from(Uint32Array.of(value).buffer);

/** Puts the header of a WAV file in front: 16 kHz, one channel, 16 bits. */
export function makeWav(pcm16k: Uint8Array): Uint8Array<ArrayBuffer> {
    const [channels, bytesPerSample] = [1, 2];
    const format = Buffer.concat([
        uint16(1),
        uint16(channels),
        uint32(SAMPLE_RATE),
        uint32(SAMPLE_RATE * channels * bytesPerSample),
        uint16(channels * bytesPerSample),
        uint16(bytesPerSample * 8),
    ]);
    const chunk = (name: string, content: Uint8Array) => Buffer.concat([Buffer.from(name), uint32(content.length), content]);
    return chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', format), chunk('data', pcm16k)]));
}

function httpError(name: string, status: number, body: string, key: string): TranscriptionError {
    const fail = (message: string) => new TranscriptionError({ message });
    const error = Option.getOrUndefined(Schema.decodeUnknownOption(ErrorBody)(body))?.error;
    if (status === 401) return fail(`${name} rejected the API key`);
    if (error?.code === 'insufficient_quota') return fail(`${name} account has no credit left, check its billing page`);
    if (status === 429) return fail(`${name} rate limit reached`);
    const detail = typeof error?.message === 'string' ? error.message : '';
    // Checked before the cut, which could leave half a key.
    return fail(`${name} returned HTTP ${status}${detail && !(key && detail.includes(key)) ? `: ${detail.slice(0, 200)}` : ''}`);
}

export const transcribe = (
    pcm16k: Uint8Array,
    options: { readonly provider: 'openai' | 'groq'; readonly key: string; readonly language: string; readonly url?: string }
): Effect.Effect<string, TranscriptionError> => {
    const { name, url, model, fields } = PROVIDERS[options.provider];
    // `fetch` trims the header, so a service quotes the key without the spaces that were stored.
    const key = options.key.trim();
    const code = (options.language || 'en').split('-')[0]!;
    const tooLong = new TranscriptionError({ message: `${name} took too long to transcribe` });

    // Fails only for what is worth a second try: a lost connection or a 5xx answer.
    const attempt = Effect.tryPromise({
        try: async signal => {
            const form = new FormData();
            form.append('file', new Blob([makeWav(pcm16k)], { type: 'audio/wav' }), 'speech.wav');
            form.append('model', model);
            for (const [field, value] of fields(code === 'cmn' ? 'zh' : code)) form.append(field, value);
            const response = await fetch(options.url ?? url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${key}` },
                body: form,
                signal,
            });
            return { ok: response.ok, status: response.status, body: await response.text() };
        },
        // The cause is dropped on purpose: it can quote the headers, which hold the key.
        catch: () => new TranscriptionError({ message: `Could not reach ${name}` }),
    }).pipe(
        Effect.filterOrFail(
            response => response.status < 500,
            response => httpError(name, response.status, response.body, key)
        )
    );

    return attempt.pipe(
        Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(tooLong) }),
        // A timed-out request is not repeated: the answer would arrive too late to be useful.
        Effect.retry({ times: 1, while: error => error !== tooLong }),
        Effect.flatMap(({ ok, status, body }) => {
            if (!ok) return Effect.fail(httpError(name, status, body, key));
            return Schema.decodeUnknownEffect(Transcript)(body).pipe(
                Effect.mapError(() => new TranscriptionError({ message: `${name} sent an answer that could not be read` })),
                Effect.map(({ text, segments }) =>
                    (segments
                        ? // Whisper invents text for silence and music. These are the cut-offs its own reference code uses.
                          segments
                              .filter(segment => !(segment.no_speech_prob > 0.6 && segment.avg_logprob < -1))
                              .map(segment => segment.text)
                              .join('')
                        : text
                    ).trim()
                )
            );
        })
    );
};
