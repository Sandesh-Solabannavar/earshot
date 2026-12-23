import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** The folder for the files that Chromium insists on. The app keeps nothing in them, so they stay in memory where that is possible. */
export function makeProfile(runtimeDir: string | undefined, temporary: string) {
    if (runtimeDir) {
        const profile = join(runtimeDir, 'earshot');
        try {
            mkdirSync(profile, { mode: 0o700 });
            return profile;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                // `clearProfile` empties the folder, so a link or a folder that others can fill must not be it.
                const found = lstatSync(profile, { throwIfNoEntry: false });
                const isOwn = process.platform === 'win32' || (found?.uid === process.getuid?.() && ((found?.mode ?? 0) & 0o077) === 0);
                if (found?.isDirectory() && isOwn) return profile;
            }
        }
    }
    // shortcut: what is left at the end stays there, and two instances do not find each other, look for older ones if that gets in the way
    return mkdtempSync(join(temporary, 'earshot-'));
}

/** Only for the instance that has the lock. Chromium deletes the lock itself, at the very end. */
export function clearProfile(profile: string) {
    try {
        for (const name of readdirSync(profile)) {
            if (/^(Singleton|lockfile$)/.test(name)) continue;
            try {
                rmSync(join(profile, name), { recursive: true, force: true });
            } catch {
                // On Windows Chromium keeps some of them open to the end.
            }
        }
        rmdirSync(profile);
    } catch {
        // The next start tries again.
    }
}
