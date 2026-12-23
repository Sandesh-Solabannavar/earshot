import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as ServerConfig from '../src/config.ts';
import * as History from '../src/storage/History.ts';
import * as JsonFile from '../src/storage/jsonFile.ts';
import * as Settings from '../src/storage/Settings.ts';
import { vi } from 'vitest';

/** The real settings and history, in `folder`. */
export const storage = (folder: string) =>
    Layer.mergeAll(Settings.layer, History.layer).pipe(
        Layer.provideMerge(JsonFile.layer),
        Layer.provide(NodeFileSystem.layer),
        Layer.provideMerge(ServerConfig.layer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ TOKEN: 'a'.repeat(32), EARSHOT_CONFIG_DIR: folder })))
    );

/** Runs a test with a config folder of its own, which does not exist yet. */
export const withFolder =
    <A, E>(test: (folder: string) => Effect.Effect<A, E>) =>
    () =>
        Effect.acquireUseRelease(
            Effect.sync(() => mkdtempSync(join(tmpdir(), 'earshot-test-'))),
            home => test(join(home, 'config')),
            home => Effect.sync(() => rmSync(home, { recursive: true }))
        );

/** Lets every fiber run until all of them wait for the clock or for a file. */
export const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

/** Waits for something that needs real files. The test clock does not move for them. */
export const until = (condition: () => boolean) => Effect.promise(() => vi.waitUntil(condition, { interval: 5, timeout: 3000 }));
