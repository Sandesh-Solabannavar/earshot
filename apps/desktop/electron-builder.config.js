import electron from 'electron/package.json' with { type: 'json' };

/** @type {import('electron-builder').Configuration} */
export default {
    // It does not look for it in the root of the repository.
    electronVersion: electron.version,
    appId: 'app.earshot',
    productName: 'Earshot',
    // It names the folder for downloaded updates and the Linux package.
    extraMetadata: { name: 'earshot' },
    directories: { output: 'out' },
    npmRebuild: false,
    // Everything is bundled into dist.
    files: ['dist', 'package.json'],
    // Windows can only start a program that is a real file.
    asarUnpack: ['**/sandbox.exe'],
    // The licences of the fonts have to come with them.
    extraResources: [{ from: '../../third-party', to: 'third-party' }],
    electronFuses: {
        runAsNode: false,
        enableCookieEncryption: true,
        enableNodeOptionsEnvironmentVariable: false,
        enableNodeCliInspectArguments: false,
        enableEmbeddedAsarIntegrityValidation: true,
        onlyLoadAppFromAsar: true,
    },
    // Where the installed app looks for a new version.
    publish: { provider: 'github', owner: 'Sandesh-Solabannavar', repo: 'earshot' },
    // For one user and without an administrator.
    win: { target: 'nsis', icon: 'icon/earshot.ico' },
    nsis: { artifactName: 'Earshot-Setup.${ext}' },
    // The newer one runs without libfuse2, which new systems no longer have.
    toolsets: { appimage: '1.0.3' },
    linux: {
        target: ['AppImage', 'deb'],
        executableName: 'earshot',
        icon: 'icon/earshot.png',
        category: 'Utility',
        maintainer: 'Earshot',
        // Without a version, so that an update can keep the name of the file.
        artifactName: 'Earshot.${ext}',
    },
    deb: {
        depends: [
            // Electron. The names with t64 are those of Ubuntu 24.04 and Debian 13.
            'libasound2t64 | libasound2',
            'libatspi2.0-0t64 | libatspi2.0-0',
            'libgbm1',
            'libgtk-3-0t64 | libgtk-3-0',
            'libnotify4',
            'libnss3',
            'libsecret-1-0',
            'libuuid1',
            'libxss1',
            'libxtst6',
            'xdg-utils',
            // The sandbox, the sound of the computer and the updates.
            'bubblewrap',
            'xdg-dbus-proxy',
            'pulseaudio-utils',
            'pkexec | policykit-1',
        ],
    },
};
