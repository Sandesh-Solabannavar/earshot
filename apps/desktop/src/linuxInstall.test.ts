import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installDeb, replaceAppImage, startArguments } from './linuxInstall.ts';

const isLinux = process.platform === 'linux';
let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'earshot-test-'))));
afterEach(() => rmSync(folder, { recursive: true }));

it('replaces the AppImage under its own name', async () => {
    const [appImage, file] = [join(folder, 'My app.AppImage'), join(folder, 'new')];
    writeFileSync(appImage, 'old', { mode: 0o755 });
    writeFileSync(file, 'new', { mode: 0o600 });
    await replaceAppImage(appImage, file);
    expect(readFileSync(appImage, 'utf8')).toBe('new');
    if (isLinux) expect(statSync(appImage).mode & 0o777).toBe(0o755);
    expect(readdirSync(folder)).toEqual(['My app.AppImage', 'new']);
});

it('keeps the old AppImage when the new one cannot be copied', async () => {
    const appImage = join(folder, 'app');
    writeFileSync(appImage, 'old');
    await expect(replaceAppImage(appImage, join(folder, 'missing'))).rejects.toThrow();
    expect(readFileSync(appImage, 'utf8')).toBe('old');
    expect(readdirSync(folder)).toEqual(['app']);
});

it('installs the package as an administrator', async () => {
    const run = vi.fn(async () => ({ stdout: '', stderr: '' }));
    await installDeb('/cache/Earshot.deb', run);
    expect(run.mock.calls).toEqual([['pkexec', ['--disable-internal-agent', 'apt-get', 'install', '-y', '/cache/Earshot.deb']]]);
});

it.runIf(isLinux)('starts the new version only after the old one has ended, without its open files', async () => {
    const [program, result] = [join(folder, 'pro gram'), join(folder, 'result')];
    writeFileSync(program, `#!/bin/bash\nls /proc/$$/fd > '${result}.part'\nmv '${result}.part' '${result}'\n`, { mode: 0o755 });
    const old = spawn('sleep', ['60'], { stdio: 'ignore' });
    // The pipe is what Electron leaves open.
    spawn('bash', startArguments(old.pid!, program), { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(existsSync(result)).toBe(false);
    old.kill();
    await vi.waitFor(() => expect(existsSync(result)).toBe(true), 5000);
    // bash itself keeps the script open as 255.
    const open = readFileSync(result, 'utf8').trim().split('\n').map(Number);
    expect(open.filter(fd => fd > 2 && fd !== 255)).toEqual([]);
});
