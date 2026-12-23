import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { compileWindows } from '../../scripts/compileWindows.ts';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** The program that holds Codex and Antigravity on Windows. Once for each run: while the app uses it, it cannot be replaced. */
const sandbox = (): Plugin => {
    let isCompiled = process.platform !== 'win32';
    return {
        name: 'windows-sandbox',
        writeBundle() {
            if (!isCompiled) compileWindows(path('../server/windows/sandbox.cs'), path('dist/sandbox.exe'));
            isCompiled = true;
        },
    };
};

export default defineConfig({
    plugins: [sandbox()],
    // The packaged app has no node_modules, so everything but Electron goes into the bundles.
    ssr: { noExternal: true, external: ['electron'] },
    build: {
        ssr: true,
        rolldownOptions: {
            input: { main: 'src/main.ts', preload: 'src/preload.ts', server: '../server/src/main.ts' },
            // A sandboxed preload has to be CommonJS.
            output: { format: 'cjs', entryFileNames: '[name].cjs', chunkFileNames: '[name].cjs' },
        },
    },
});
