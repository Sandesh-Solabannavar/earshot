import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { DesktopBridge } from './bridge.ts';

function subscribe<T>(channel: string, listener: (value: T) => void) {
    const handler = (_event: IpcRendererEvent, value: T) => listener(value);
    ipcRenderer.on(channel, handler);
    return () => void ipcRenderer.off(channel, handler);
}

const bridge: DesktopBridge = {
    token: process.argv.find(argument => argument.startsWith('--token='))?.slice('--token='.length) ?? '',
    isWindows: process.platform === 'win32',
    minimize: () => ipcRenderer.send('minimize'),
    hide: () => ipcRenderer.send('hide'),
    quit: () => ipcRenderer.send('quit'),
    setLive: isLive => ipcRenderer.send('setLive', isLive),
    setListed: isListed => ipcRenderer.send('setListed', isListed),
    setLiveHeight: height => ipcRenderer.send('setLiveHeight', height),
    setKeybinds: keybinds => ipcRenderer.send('setKeybinds', keybinds),
    pauseHotkeys: isPaused => ipcRenderer.send('pauseHotkeys', isPaused),
    openExternal: url => ipcRenderer.send('openExternal', url),
    update: action => ipcRenderer.send('update', action),
    onUpdate(listener) {
        const stop = subscribe('update', listener);
        ipcRenderer.send('showUpdate');
        return stop;
    },
    onTaken(listener) {
        const stop = subscribe('taken', listener);
        ipcRenderer.send('showTaken');
        return stop;
    },
    onHotkey: listener => subscribe('hotkey', listener),
    onClickThrough: listener => subscribe('clickThrough', listener),
};

// The error page and any frame inside the page get no token and no bridge.
if (process.isMainFrame && location.protocol === 'http:') contextBridge.exposeInMainWorld('desktop', bridge);
