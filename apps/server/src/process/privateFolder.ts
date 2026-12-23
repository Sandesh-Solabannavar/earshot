import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The user signs in to `dataDir`, outside of the sandbox, and a program inside gets only the folder `private` in it. This moves a new
 * sign-in, `name`, there. A program inside can leave anything in `private`: folders and links in place of files, broken settings, things
 * that cannot be deleted. So a new sign-in gets a new folder, and renaming the old one always works. Returns the old one.
 */
export const takeNewSignIn = (dataDir: string, name: string) => {
    const privateDir = join(dataDir, 'private');
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    chmodSync(privateDir, 0o700);
    const place = join(dataDir, name);
    const taken = `${place}.${process.pid}`;
    try {
        renameSync(place, taken);
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        // On Windows a sign-in that has not ended yet can hold it.
        if (code === 'ENOENT' || process.platform === 'win32') return undefined;
        throw error;
    }
    // Not there yet: Windows does not put a folder in the place of another one, also not of an empty one.
    const old = join(dataDir, `old-${randomUUID()}`);
    try {
        renameSync(privateDir, old);
    } catch (error) {
        if (process.platform !== 'win32') throw error;
        // An open session holds its folder there. The next start takes the new sign-in.
        renameSync(taken, place);
        return undefined;
    }
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    renameSync(taken, join(privateDir, name));
    return old;
};
