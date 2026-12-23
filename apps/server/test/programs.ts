import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const isWindows = process.platform === 'win32';

/** Made by setup.ts. */
const WINDOWS_FOLDER = process.env.TEST_PROGRAMS ?? '';

/** Turns the path of a script into the one to start it with. */
const startable = (script: string) => {
    if (!isWindows) return script;
    const program = script.replace(/\.mjs$/, '.exe');
    copyFileSync(join(WINDOWS_FOLDER, 'starter.exe'), program);
    return program;
};

/** One of the fake programs in this folder. */
export const fakeProgram = (name: string) => (isWindows ? join(WINDOWS_FOLDER, `${name}.exe`) : join(import.meta.dirname, `${name}.mjs`));

/** A copy of a fake program under another name, for which it behaves differently. */
export const copyProgram = (program: string, folder: string, name: string) => {
    const script = join(folder, `${name}.mjs`);
    copyFileSync(program.replace(/\.exe$/, '.mjs'), script);
    return startable(script);
};

/** A program that runs the given JavaScript, which has `fs`. */
export const writeProgram = (folder: string, name: string, script: string) => {
    const path = join(folder, `${name}.mjs`);
    writeFileSync(path, `#!/usr/bin/env node\nimport fs from 'node:fs';\n${script}\n`, { mode: 0o755 });
    return startable(path);
};
