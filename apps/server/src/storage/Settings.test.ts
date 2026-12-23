import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_KEYBINDS, type Settings as SettingsContract } from '@earshot/contracts';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { assert, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as PlatformError from 'effect/PlatformError';
import * as Stream from 'effect/Stream';
import * as ServerConfig from '../config.ts';
import * as JsonFile from './jsonFile.ts';
import { isWindows } from '../../test/programs.ts';
import * as Settings from './Settings.ts';

const DEFAULTS: SettingsContract = {
    onboarded: false,
    provider: 'claude',
    models: { claude: 'claude-sonnet-5-6', codex: 'gpt-6-luna', antigravity: 'gemini-4-hydrogen-low' },
    transcriptionProvider: 'openai',
    hasKey: { openai: false, groq: false },
    customPrompt: '',
    profile: 'interview',
    language: 'en-US',
    imageQuality: 'medium',
    audioMode: 'speaker_only',
    fontSize: 20,
    opacity: 0.95,
    marker: true,
    theme: 'dark',
    keybinds: DEFAULT_KEYBINDS,
};

const layerFor = (folder: string, changeFiles: Partial<FileSystem.FileSystem> = {}) => {
    const files = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, real => ({ ...real, ...changeFiles }))
    );
    const env = ConfigProvider.fromUnknown({ TOKEN: 'a'.repeat(32), EARSHOT_CONFIG_DIR: folder });
    return Settings.layer.pipe(
        Layer.provide(JsonFile.layer),
        Layer.provide(files),
        Layer.provide(NodeFileSystem.layer),
        Layer.provide(ServerConfig.layer),
        Layer.provide(ConfigProvider.layer(env))
    );
};

/** Runs a test with a home folder of its own. The config folder in it does not exist yet. */
const withSettings =
    <A, E>(test: (folder: string, home: string) => Effect.Effect<A, E, Settings.Settings>, changeFiles: Partial<FileSystem.FileSystem> = {}) =>
    () =>
        Effect.acquireUseRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), 'earshot-settings-'))),
            home => {
                const folder = join(home, '.config', 'earshot');
                return test(folder, home).pipe(Effect.provide(layerFor(folder, changeFiles)));
            },
            home => Effect.sync(() => rmSync(home, { recursive: true }))
        );

/** What versions before 0.0.1 wrote. */
const OLD_FILES = {
    'config.json': {
        configVersion: 1,
        onboarded: true,
        layout: 'normal',
        geminiLiveModel: 'gemini-3.1-flash-live-preview',
        groqModel: 'qwen/qwen3.6-27b',
        groqImageModel: 'qwen/qwen3.6-27b',
        disableGroqThinking: true,
        claudeModel: 'opus',
        transcriptionProvider: 'groq',
    },
    'credentials.json': { apiKey: '', groqApiKey: 'sk-old', openaiKey: '' },
    'keybinds.json': { moveUp: 'Alt+Up' },
    'preferences.json': {
        customPrompt: 'About me',
        providerMode: 'byok',
        selectedProfile: 'sales',
        selectedLanguage: 'de-DE',
        selectedScreenshotInterval: '5',
        selectedImageQuality: 'high',
        advancedMode: false,
        audioMode: 'both',
        fontSize: 'medium',
        backgroundTransparency: 0.5,
        googleSearchEnabled: false,
        localLlmModel: 'unsloth/Qwen3.5-4B-GGUF:Q4_K_M',
        whisperModel: 'tiny.en',
        theme: 'nord',
    },
};

const load = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const save = (folder: string, name: string, text: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), text);
};
const mode = (path: string) => statSync(path).mode & 0o777;

it.effect(
    'gives defaults when no files exist, and writes nothing',
    withSettings((_, home) =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            assert.deepStrictEqual(yield* settings.get, DEFAULTS);
            assert.isNull(yield* settings.key('openai'));
            assert.deepStrictEqual(readdirSync(home), []);
        })
    )
);

it.effect(
    'loads files written by versions before 0.0.1 and keeps keys it does not know',
    withSettings(folder =>
        Effect.gen(function* () {
            for (const [name, content] of Object.entries(OLD_FILES)) save(folder, name, JSON.stringify(content, null, 2));
            const before = readdirSync(folder).map(name => [name, readFileSync(join(folder, name), 'utf8')]);
            const settings = yield* Settings.Settings;
            assert.deepStrictEqual(yield* settings.get, {
                ...DEFAULTS,
                onboarded: true,
                models: { ...DEFAULTS.models, claude: 'opus' },
                transcriptionProvider: 'groq',
                hasKey: { openai: false, groq: true },
                customPrompt: 'About me',
                profile: 'sales',
                language: 'de-DE',
                imageQuality: 'high',
                audioMode: 'both',
                opacity: 0.5,
                theme: 'nord',
                keybinds: { ...DEFAULT_KEYBINDS, moveUp: 'Alt+Up' },
            });
            assert.strictEqual(yield* settings.key('groq'), 'sk-old');
            assert.deepStrictEqual(
                readdirSync(folder).map(name => [name, readFileSync(join(folder, name), 'utf8')]),
                before
            );

            yield* settings.update({ provider: 'codex', fontSize: 24 });
            assert.deepInclude(load(join(folder, 'config.json')), {
                configVersion: 1,
                groqModel: 'qwen/qwen3.6-27b',
                claudeModel: 'opus',
                provider: 'codex',
            });
            assert.deepInclude(load(join(folder, 'preferences.json')), { whisperModel: 'tiny.en', selectedProfile: 'sales', fontSize: 24 });
            yield* settings.setKey('openai', 'sk-new');
            assert.deepStrictEqual(load(join(folder, 'credentials.json')), { apiKey: '', groqApiKey: 'sk-old', openaiKey: 'sk-new' });
        })
    )
);

it.effect(
    'reads the old names for the Claude model and for no hotkeys of your own',
    withSettings(folder =>
        Effect.gen(function* () {
            save(folder, 'config.json', '{"configVersion":1,"claudeModel":"sonnet"}');
            save(folder, 'keybinds.json', 'null');
            const settings = yield* Settings.Settings;
            assert.deepStrictEqual(yield* settings.get, DEFAULTS);
            assert.deepStrictEqual(readdirSync(folder), ['config.json', 'keybinds.json']);
            yield* settings.update({ models: { ...DEFAULTS.models, claude: 'haiku' } });
            assert.strictEqual((yield* settings.get).models.claude, 'haiku');
        })
    )
);

it.effect(
    'replaces only an invalid value by its default',
    withSettings(folder =>
        Effect.gen(function* () {
            const config = '{"onboarded":true,"provider":"gemini","models":{"claude":5,"codex":"gpt-x"}}';
            save(folder, 'config.json', config);
            save(folder, 'preferences.json', '{"fontSize":"medium","selectedProfile":"pirate","theme":"nord"}');
            save(folder, 'keybinds.json', '{"moveUp":7,"moveDown":"Alt+Down"}');
            assert.deepStrictEqual(yield* (yield* Settings.Settings).get, {
                ...DEFAULTS,
                onboarded: true,
                models: { ...DEFAULTS.models, codex: 'gpt-x' },
                theme: 'nord',
                keybinds: { ...DEFAULT_KEYBINDS, moveDown: 'Alt+Down' },
            });
            assert.strictEqual(readFileSync(join(folder, 'config.json'), 'utf8'), config);
        })
    )
);

it.effect(
    'the marker is saved in preferences.json and is on when the value is missing or invalid',
    withSettings(folder =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            for (const preferences of ['{}', '{"marker":"yes"}']) {
                save(folder, 'preferences.json', preferences);
                assert.isTrue((yield* settings.get).marker);
            }
            yield* settings.update({ marker: false });
            assert.deepInclude(load(join(folder, 'preferences.json')), { marker: false });
            const afterRestart = Effect.flatMap(Settings.Settings, ({ get }) => get).pipe(Effect.provide(layerFor(folder)));
            assert.isFalse((yield* afterRestart).marker);
        })
    )
);

it.effect(
    'a broken config.json is kept as config.json.broken and history and keys survive',
    withSettings(folder =>
        Effect.gen(function* () {
            save(folder, 'config.json', '{"onboarded": tr');
            save(folder, 'credentials.json', '{"openaiKey":"sk-test"}');
            save(join(folder, 'history'), '1700000000000.json', '{}');
            const settings = yield* Settings.Settings;
            assert.deepStrictEqual(yield* settings.get, { ...DEFAULTS, hasKey: { openai: true, groq: false } });
            assert.strictEqual(readFileSync(join(folder, 'config.json.broken'), 'utf8'), '{"onboarded": tr');
            assert.isTrue(existsSync(join(folder, 'history', '1700000000000.json')));
            assert.strictEqual(yield* settings.key('openai'), 'sk-test');
        })
    )
);

it.effect(
    'gives config.json its version when it makes the folder',
    withSettings(folder =>
        Effect.gen(function* () {
            yield* (yield* Settings.Settings).setKey('groq', 'sk-test');
            assert.deepStrictEqual(load(join(folder, 'config.json')), { configVersion: 1 });
        })
    )
);

it.effect('trims a pasted key, saves credentials.json with mode 0600, and never returns the key', () => {
    const modes: number[] = [];
    // Looks at the temporary file at the moment it takes the place of the real one.
    const rename: FileSystem.FileSystem['rename'] = (from, to) =>
        Effect.gen(function* () {
            if (to.endsWith('credentials.json')) modes.push(mode(from));
            yield* (yield* FileSystem.FileSystem).rename(from, to);
        }).pipe(Effect.provide(NodeFileSystem.layer));
    return withSettings(
        folder =>
            Effect.gen(function* () {
                const path = join(folder, 'credentials.json');
                const settings = yield* Settings.Settings;
                const result = yield* settings.setKey('openai', ' sk-test\n');
                assert.deepStrictEqual(load(path), { openaiKey: 'sk-test' });
                assert.strictEqual(yield* settings.key('openai'), 'sk-test');
                assert.deepStrictEqual(result.hasKey, { openai: true, groq: false });
                assert.notInclude(JSON.stringify([result, yield* settings.get]), 'sk-test');
                // On Windows the folder of the user is closed to others, and the files get their rights from it.
                if (!isWindows) assert.deepStrictEqual([mode(path), mode(folder)], [0o600, 0o700]);

                chmodSync(path, 0o644);
                yield* settings.setKey('groq', 'sk-test');
                if (!isWindows) assert.deepStrictEqual([mode(path), ...modes], [0o600, 0o600, 0o600]);
                assert.deepStrictEqual(readdirSync(folder), ['config.json', 'credentials.json']);
            }),
        { rename }
    )();
});

it.effect.skipIf(isWindows)(
    'saves every settings file with mode 0600, but leaves a file it only reads alone',
    withSettings(folder =>
        Effect.gen(function* () {
            const names = ['config.json', 'preferences.json', 'keybinds.json'];
            const modes = () => names.map(name => mode(join(folder, name)));
            const settings = yield* Settings.Settings;
            const patch = { provider: 'codex', customPrompt: 'About me', keybinds: DEFAULT_KEYBINDS } as const;
            yield* settings.update(patch);
            assert.deepStrictEqual(modes(), [0o600, 0o600, 0o600]);

            for (const name of names) chmodSync(join(folder, name), 0o644);
            yield* settings.get;
            assert.deepStrictEqual(modes(), [0o644, 0o644, 0o644]);
            yield* settings.update(patch);
            assert.deepStrictEqual(modes(), [0o600, 0o600, 0o600]);
        })
    )
);

it.effect(
    'an empty key clears it',
    withSettings(() =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            yield* settings.setKey('groq', 'sk-test');
            assert.isFalse((yield* settings.setKey('groq', ' \n')).hasKey.groq);
            assert.isNull(yield* settings.key('groq'));
        })
    )
);

it.effect(
    'refuses a custom context over 100,000 bytes and keeps the old one',
    withSettings(() =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            // Two bytes per character.
            const longest = 'é'.repeat(50_000);
            yield* settings.update({ customPrompt: longest });
            const error = yield* Effect.flip(settings.update({ customPrompt: `${longest}a`, theme: 'nord' }));
            assert.include(error.message, '100,000 bytes');
            assert.notInclude(error.message, 'é');
            assert.deepStrictEqual(yield* settings.get, { ...DEFAULTS, customPrompt: longest });
        })
    )
);

it.effect(
    'two updates at the same time both survive',
    withSettings(() =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            yield* Effect.all([settings.update({ theme: 'nord' }), settings.update({ fontSize: 24 }), settings.setKey('groq', 'sk-test')], {
                concurrency: 'unbounded',
            });
            assert.deepStrictEqual(yield* settings.get, { ...DEFAULTS, theme: 'nord', fontSize: 24, hasKey: { openai: false, groq: true } });
        })
    )
);

it.effect(
    'restoreDefaults keeps keys, history, provider and models',
    withSettings(folder =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            const kept = {
                onboarded: true,
                provider: 'codex',
                models: { ...DEFAULTS.models, codex: 'gpt-x' },
                transcriptionProvider: 'groq',
            } as const;
            yield* settings.setKey('groq', 'sk-test');
            yield* settings.update({
                ...kept,
                customPrompt: 'About me',
                profile: 'exam',
                language: 'de-DE',
                imageQuality: 'low',
                audioMode: 'both',
                fontSize: 30,
                opacity: 0.3,
                marker: false,
                theme: 'nord',
                keybinds: { ...DEFAULT_KEYBINDS, moveUp: 'Alt+Up' },
            });
            save(join(folder, 'history'), '1700000000000.json', '{}');
            const expected = { ...DEFAULTS, ...kept, hasKey: { openai: false, groq: true } };
            assert.deepStrictEqual(yield* settings.restoreDefaults, expected);
            assert.deepStrictEqual(yield* settings.get, expected);
            assert.isTrue(existsSync(join(folder, 'history', '1700000000000.json')));
        })
    )
);

it.effect(
    'changes gives the settings after each write',
    withSettings(() =>
        Effect.gen(function* () {
            const settings = yield* Settings.Settings;
            const seen = yield* settings.changes.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
            yield* settings.update({ theme: 'nord' });
            yield* settings.setKey('groq', 'sk-test');
            assert.deepStrictEqual(
                (yield* Fiber.join(seen)).map(({ theme, hasKey }) => [theme, hasKey.groq]),
                [
                    ['nord', false],
                    ['nord', true],
                ]
            );
        })
    )
);

it.effect(
    'a failed write is an error that does not contain the key, and leaves no temporary file',
    withSettings(
        folder =>
            Effect.gen(function* () {
                save(folder, 'config.json', '{"configVersion":1}');
                const error = yield* Effect.flip((yield* Settings.Settings).setKey('openai', 'sk-test'));
                assert.strictEqual(error._tag, 'AppError');
                assert.include(error.message, `Could not write ${join(folder, 'credentials.json')}`);
                assert.notInclude(String(error) + JSON.stringify(error), 'sk-test');
                assert.deepStrictEqual(readdirSync(folder), ['config.json']);
            }),
        { rename: () => Effect.fail(PlatformError.systemError({ _tag: 'PermissionDenied', module: 'FileSystem', method: 'rename' })) }
    )
);

it.effect(
    'does not overwrite a file it cannot read',
    withSettings(folder =>
        Effect.gen(function* () {
            save(folder, 'preferences.json', '{"theme":"nord"}');
            const path = join(folder, 'preferences.json');
            if (isWindows) spawnSync('icacls', [path, '/deny', '*S-1-1-0:(RD)']);
            else chmodSync(path, 0);
            const settings = yield* Settings.Settings;
            assert.deepStrictEqual(yield* settings.get, DEFAULTS);
            assert.include((yield* Effect.flip(settings.update({ fontSize: 24 }))).message, 'Could not read');
            if (isWindows) spawnSync('icacls', [path, '/remove:d', '*S-1-1-0']);
            else chmodSync(path, 0o600);
            assert.deepStrictEqual(load(join(folder, 'preferences.json')), { theme: 'nord' });
        })
    )
);
