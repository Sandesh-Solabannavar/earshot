import { join } from 'node:path';
import * as Contracts from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import * as PubSub from 'effect/PubSub';
import * as Record from 'effect/Record';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import { ServerConfig } from '../config.ts';
import { JsonFiles, toAppError } from './jsonFile.ts';

type FileContent = { readonly [key: string]: unknown } | null;

// The custom context goes to a CLI as one argument, which Linux limits to 128 KiB.
const MAX_PROMPT_BYTES = 100_000;
// It is sent again with each screenshot, and the last questions go to a provider that has to start anew.
const MAX_SCREENSHOT_PROMPT = 2000;

/** What the user wrote for a kind of call. The notes for the other kinds never leave the settings. */
export const contextOf = ({ customPrompt, notes }: Pick<Contracts.Settings, 'customPrompt' | 'notes'>, profile: Contracts.Profile) =>
    // Without the line between them, a job post would read as if it were about the user.
    notes[profile].trim() ? `${customPrompt}\n\nWhat the user wrote for this call:\n${notes[profile]}` : customPrompt;

/** Also needed for a context that was saved by versions before 0.0.1, which has no limit. */
export const checkPromptSize = (context: string) =>
    Buffer.byteLength(context) > MAX_PROMPT_BYTES
        ? Effect.fail(
              new Contracts.AppError({
                  message: 'About you and the notes for one kind of call are together over the limit of 100,000 bytes. Shorten them and save again.',
              })
          )
        : Effect.void;

const KEY_FIELDS = { openai: 'openaiKey', groq: 'groqApiKey' } as const;
/** Short names that versions before 0.0.5 saved for whatever was newest then. */
const CLAUDE_NAMES = { sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', haiku: 'claude-haiku-5-5' };
const DEFAULT_PREFERENCES = {
    customPrompt: '',
    notes: Contracts.NO_NOTES,
    screenshotPrompt: '',
    profile: 'interview',
    language: 'en-US',
    imageQuality: 'medium',
    audioMode: 'speaker_only',
    fontSize: 20,
    opacity: 0.95,
    marker: true,
    hearNames: false,
    useGraphicsCard: true,
    fullText: false,
    hideFromTaskbar: true,
    answerTo: 'everything',
    otherComputers: false,
    readOpenFile: false,
    theme: 'dark',
} as const satisfies Contracts.SettingsPatch;

export class Settings extends Context.Service<
    Settings,
    {
        /** A file that cannot be read counts as missing here, but is never overwritten. */
        readonly get: Effect.Effect<Contracts.Settings>;
        readonly update: (patch: Contracts.SettingsPatch) => Effect.Effect<Contracts.Settings, Contracts.AppError>;
        /** Leaves everything in config.json as it is, like the versions before 0.0.1. */
        readonly restoreDefaults: Effect.Effect<Contracts.Settings, Contracts.AppError>;
        /** An empty key clears it. */
        readonly setKey: (provider: Contracts.SpeechService, key: string) => Effect.Effect<Contracts.Settings, Contracts.AppError>;
        readonly key: (provider: Contracts.SpeechService) => Effect.Effect<string | null>;
        /** The settings after each write from now on, without the current ones. */
        readonly changes: Stream.Stream<Contracts.Settings>;
    }
>()('earshot/storage/Settings') {}

const validOr = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown, fallback: S['Type']): S['Type'] =>
    Option.getOrElse(Schema.decodeUnknownOption(schema)(value), () => fallback);

const keyIn = (credentials: FileContent, provider: Contracts.SpeechService) =>
    validOr(Schema.String, credentials?.[KEY_FIELDS[provider]], '').trim() || null;

/** Versions before 0.0.5 saved a provider, and one model for each of them. */
function oldModel(config: FileContent): Contracts.ModelChoice {
    const provider = validOr(Contracts.ProviderId, config?.provider, 'claude');
    const choice = Contracts.DEFAULT_MODELS[provider];
    const models: FileContent = { claude: config?.claudeModel, ...(Predicate.isObject(config?.models) ? config.models : {}) };
    const saved = validOr(Schema.String, models[provider], '').trim();
    if (!saved) return choice;
    if (provider === 'claude') return { ...choice, model: Object.hasOwn(CLAUDE_NAMES, saved) ? CLAUDE_NAMES[saved as 'opus'] : saved };
    if (provider === 'codex') return { ...choice, model: saved };
    // The level was a part of the name.
    const [, model = saved, effort = null] = /^(.+)-(low|medium|high|xhigh)$/.exec(saved) ?? [];
    return { provider, model, effort };
}

function toSettings(config: FileContent, preferences: FileContent, credentials: FileContent, keybinds: FileContent): Contracts.Settings {
    const { fields } = Contracts.Settings;
    const onboarded = validOr(fields.onboarded, config?.onboarded, false);
    const hasKey = { openai: keyIn(credentials, 'openai') !== null, groq: keyIn(credentials, 'groq') !== null };
    // Versions before 0.0.11 did not save the one they began with.
    const service = onboarded || hasKey.openai || hasKey.groq ? 'openai' : 'local';
    const notes: { readonly [key: string]: unknown } = Predicate.isObject(preferences?.notes) ? preferences.notes : {};
    return {
        onboarded,
        defaultModel: validOr(fields.defaultModel, config?.defaultModel, oldModel(config)),
        fallbackModel: validOr(fields.fallbackModel, config?.fallbackModel, null),
        transcriptionProvider: validOr(fields.transcriptionProvider, config?.transcriptionProvider, service),
        hasKey,
        customPrompt: validOr(fields.customPrompt, preferences?.customPrompt, DEFAULT_PREFERENCES.customPrompt),
        notes: Record.map(Contracts.NO_NOTES, (none, profile) => validOr(Schema.String, notes[profile], none)),
        screenshotPrompt: validOr(fields.screenshotPrompt, preferences?.screenshotPrompt, DEFAULT_PREFERENCES.screenshotPrompt),
        profile: validOr(fields.profile, preferences?.selectedProfile, DEFAULT_PREFERENCES.profile),
        language: validOr(fields.language, preferences?.selectedLanguage, DEFAULT_PREFERENCES.language),
        imageQuality: validOr(fields.imageQuality, preferences?.selectedImageQuality, DEFAULT_PREFERENCES.imageQuality),
        audioMode: validOr(fields.audioMode, preferences?.audioMode, DEFAULT_PREFERENCES.audioMode),
        // The old default 'medium' was never a real size, so it becomes the default as well.
        fontSize: validOr(fields.fontSize, preferences?.fontSize, DEFAULT_PREFERENCES.fontSize),
        opacity: validOr(fields.opacity, preferences?.backgroundTransparency, DEFAULT_PREFERENCES.opacity),
        marker: validOr(fields.marker, preferences?.marker, DEFAULT_PREFERENCES.marker),
        hearNames: validOr(fields.hearNames, preferences?.hearNames, DEFAULT_PREFERENCES.hearNames),
        useGraphicsCard: validOr(fields.useGraphicsCard, preferences?.useGraphicsCard, DEFAULT_PREFERENCES.useGraphicsCard),
        fullText: validOr(fields.fullText, preferences?.fullText, DEFAULT_PREFERENCES.fullText),
        hideFromTaskbar: validOr(fields.hideFromTaskbar, preferences?.hideFromTaskbar, DEFAULT_PREFERENCES.hideFromTaskbar),
        // Versions before 0.0.12 saved a switch for it.
        answerTo: validOr(fields.answerTo, preferences?.answerTo, preferences?.onlyWhenAsked === true ? 'asked' : DEFAULT_PREFERENCES.answerTo),
        otherComputers: validOr(fields.otherComputers, preferences?.otherComputers, DEFAULT_PREFERENCES.otherComputers),
        readOpenFile: validOr(fields.readOpenFile, preferences?.readOpenFile, DEFAULT_PREFERENCES.readOpenFile),
        theme: validOr(fields.theme, preferences?.theme, DEFAULT_PREFERENCES.theme),
        keybinds: Record.map(Contracts.DEFAULT_KEYBINDS, (keys, action) => validOr(Schema.String, keybinds?.[action], keys)),
    };
}

const make = Effect.gen(function* () {
    const { configDir } = yield* ServerConfig;
    const { readJson, writeJson, keepConfigVersion, exclusive } = yield* JsonFiles;
    const published = yield* PubSub.unbounded<Contracts.Settings>();
    const paths = Record.map({ config: '', preferences: '', credentials: '', keybinds: '' }, (_, name) => join(configDir, `${name}.json`));

    const readOrNull = (path: string) => readJson(path).pipe(Effect.catch(error => Effect.as(Effect.logWarning(error.message), null)));
    const load = Effect.map(
        Effect.all([readOrNull(paths.config), readOrNull(paths.preferences), readOrNull(paths.credentials), readOrNull(paths.keybinds)]),
        files => toSettings(...files)
    );

    /** Changes only the given values, so that everything else in the file stays. */
    const merge = Effect.fn('Settings.merge')(function* (path: string, values: object) {
        const given = Object.entries(values).filter(([, value]) => value !== undefined);
        if (given.length === 0) return;
        yield* writeJson(path, { ...(yield* readJson(path)), ...Object.fromEntries(given) });
    });

    const publish = Effect.tap(load, settings => PubSub.publish(published, settings));

    const update = Effect.fn('Settings.update')(
        function* (patch: Contracts.SettingsPatch) {
            if (patch.customPrompt !== undefined || patch.notes) {
                const { customPrompt, notes } = { ...(yield* load), ...patch };
                for (const profile of Contracts.Profile.literals) yield* checkPromptSize(contextOf({ customPrompt, notes }, profile));
            }
            if (patch.screenshotPrompt && patch.screenshotPrompt.length > MAX_SCREENSHOT_PROMPT) {
                const message = 'The text for screenshots is over the limit of 2,000 characters. Shorten it and save again.';
                return yield* new Contracts.AppError({ message });
            }
            const { onboarded, defaultModel, fallbackModel, transcriptionProvider, keybinds, profile, language, imageQuality, opacity, ...sameName } =
                patch;
            // From the end of the first start on, a missing one would count as that of an older version.
            const service = transcriptionProvider ?? (onboarded ? (yield* load).transcriptionProvider : undefined);
            yield* keepConfigVersion;
            yield* merge(paths.config, { onboarded, defaultModel, fallbackModel, transcriptionProvider: service });
            yield* merge(paths.preferences, {
                ...sameName,
                selectedProfile: profile,
                selectedLanguage: language,
                selectedImageQuality: imageQuality,
                backgroundTransparency: opacity,
            });
            yield* merge(paths.keybinds, keybinds ?? {});
            return yield* publish;
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    const setKey = Effect.fn('Settings.setKey')(
        function* (provider: Contracts.SpeechService, key: string) {
            yield* keepConfigVersion;
            yield* merge(paths.credentials, { [KEY_FIELDS[provider]]: key.trim() });
            return yield* publish;
        },
        exclusive,
        Effect.mapError(toAppError)
    );

    return Settings.of({
        get: exclusive(load),
        update,
        restoreDefaults: update({ ...DEFAULT_PREFERENCES, keybinds: Contracts.DEFAULT_KEYBINDS }),
        setKey,
        key: provider => exclusive(Effect.map(readOrNull(paths.credentials), credentials => keyIn(credentials, provider))),
        changes: Stream.fromPubSub(published),
    });
});

export const layer = Layer.effect(Settings, make);
