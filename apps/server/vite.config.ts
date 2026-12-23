import { defineConfig } from 'vitest/config';

export default defineConfig({
    // The packaged app has no node_modules, so everything goes into the bundle.
    ssr: { noExternal: true },
    build: { ssr: 'src/main.ts' },
    // Many tests start programs, which takes long on a busy computer.
    test: { globalSetup: 'test/setup.ts', testTimeout: 20_000 },
});
