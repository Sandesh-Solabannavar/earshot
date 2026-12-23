import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AppImageUpdater, type AppUpdater, DebUpdater, NsisUpdater } from 'electron-updater';
import { installDeb, replaceAppImage, startAfter } from './linuxInstall.ts';

/** By default it downloads and installs without asking. */
function manual<T extends AppUpdater>(updater: T) {
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    return updater;
}

/** How this copy of the app gets a new version. Nothing for one that was not installed. */
export function findUpdater() {
    // The builder writes this file, which says where to look, only for an installer or a package.
    if (!existsSync(join(process.resourcesPath, 'app-update.yml'))) return undefined;
    if (process.platform === 'win32') {
        const updater = manual(new NsisUpdater());
        return {
            updater,
            install: async () => {},
            // The installer waits only a moment for the app to end, so it starts at the very last. It starts the app again.
            onQuit: () => void updater.install(true, true),
        };
    }
    const { APPIMAGE, APPDIR } = process.env;
    // The values can also come from another AppImage that has started this app.
    if (APPIMAGE && APPDIR && process.execPath.startsWith(`${APPDIR}/`)) {
        return {
            updater: manual(new AppImageUpdater()),
            install: (file: string) => replaceAppImage(APPIMAGE, file),
            onQuit: () => startAfter(process.pid, APPIMAGE),
        };
    }
    // The package has it, the plain folder has not.
    if (existsSync(join(process.resourcesPath, 'package-type'))) {
        return {
            updater: manual(new DebUpdater()),
            install: async (file: string) => void (await installDeb(file)),
            onQuit: () => startAfter(process.pid, process.execPath),
        };
    }
    return undefined;
}
