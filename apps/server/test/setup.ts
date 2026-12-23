import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileWindows } from '../../../scripts/compileWindows.ts';

/** Makes what the tests need on Windows: the sandbox, and fake programs that can be started there. */
export default function setup() {
    if (process.platform !== 'win32') return;
    const folder = mkdtempSync(join(tmpdir(), 'test-programs-'));
    const source = join(folder, 'starter.cs');
    writeFileSync(source, readFileSync(join(import.meta.dirname, 'windows', 'starter.cs'), 'utf8').replace('NODE', process.execPath));
    compileWindows(source, join(folder, 'starter.exe'));
    compileWindows(join(import.meta.dirname, '..', 'windows', 'sandbox.cs'), join(folder, 'sandbox.exe'));
    for (const script of readdirSync(import.meta.dirname).filter(name => name.endsWith('.mjs'))) {
        copyFileSync(join(import.meta.dirname, script), join(folder, script));
        copyFileSync(join(folder, 'starter.exe'), join(folder, script.replace('.mjs', '.exe')));
    }
    process.env.TEST_PROGRAMS = folder;
    process.env.SANDBOX_PROGRAM = join(folder, 'sandbox.exe');
    return () => rmSync(folder, { recursive: true });
}
