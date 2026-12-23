import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearProfile, makeProfile } from './profile.ts';

const isWindows = process.platform === 'win32';

let beforeLook = () => {};
vi.mock('node:fs', async original => {
    const fs = await original<typeof import('node:fs')>();
    const lstatSync = (...args: Parameters<typeof fs.lstatSync>) => (beforeLook(), fs.lstatSync(...args));
    return { ...fs, lstatSync };
});

let folder = '';
const runtimeDir = () => join(folder, 'runtime');
beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'profile-test-'));
    mkdirSync(runtimeDir());
});
afterEach(() => {
    beforeLook = () => {};
    rmSync(folder, { recursive: true });
});

it('is always the same folder in the runtime folder, for this user only', () => {
    const profile = makeProfile(runtimeDir(), folder);
    expect(profile).toBe(join(runtimeDir(), 'earshot'));
    if (!isWindows) expect(statSync(profile).mode & 0o777).toBe(0o700);
    expect(makeProfile(runtimeDir(), folder)).toBe(profile);
});

// Windows has no such rights, and always gets the folder for temporary files, which exists.
it.skipIf(isWindows)('is a new folder each time without a runtime folder, or with one that cannot be used', () => {
    chmodSync(runtimeDir(), 0o500);
    const profiles = [undefined, '', join(folder, 'missing'), runtimeDir()].map(path => makeProfile(path, folder));
    expect(new Set(profiles).size).toBe(4);
    for (const profile of profiles) {
        expect(dirname(profile)).toBe(folder);
        expect(statSync(profile).mode & 0o777).toBe(0o700);
    }
    chmodSync(runtimeDir(), 0o700);
});

it.each([
    [
        'a link',
        (profile: string) => {
            mkdirSync(join(folder, 'other'));
            writeFileSync(join(folder, 'other', 'file'), '');
            symlinkSync(join(folder, 'other'), profile, 'junction');
            return join(folder, 'other', 'file');
        },
    ],
    [
        'a plain file',
        (profile: string) => {
            writeFileSync(profile, '');
            return profile;
        },
    ],
    [
        'open to other users',
        (profile: string) => {
            mkdirSync(profile);
            chmodSync(profile, 0o777);
            writeFileSync(join(profile, 'file'), '');
            return join(profile, 'file');
        },
    ],
])('an existing profile that is %s is not used', (name, make) => {
    // Windows has no such rights.
    if (isWindows && name === 'open to other users') return;
    const file = make(join(runtimeDir(), 'earshot'));
    const profile = makeProfile(runtimeDir(), folder);
    expect(dirname(profile)).toBe(folder);
    clearProfile(profile);
    expect(existsSync(file)).toBe(true);
});

it('an existing profile that goes away while it is looked at is not used', () => {
    const old = makeProfile(runtimeDir(), folder);
    beforeLook = () => rmSync(old, { recursive: true });
    expect(dirname(makeProfile(runtimeDir(), folder))).toBe(folder);
});

it('clears everything but the lock that keeps a second instance out', () => {
    const profile = makeProfile(runtimeDir(), folder);
    mkdirSync(join(profile, 'Local Storage'));
    writeFileSync(join(profile, 'Local Storage', 'log'), '');
    writeFileSync(join(profile, 'Preferences'), '');
    const lock = isWindows ? 'lockfile' : 'SingletonLock';
    if (isWindows) writeFileSync(join(profile, lock), '');
    else symlinkSync('host-1', join(profile, lock));
    clearProfile(profile);
    expect(readdirSync(profile)).toEqual([lock]);

    rmSync(join(profile, lock));
    clearProfile(profile);
    expect(existsSync(profile)).toBe(false);
    clearProfile(profile);
});
