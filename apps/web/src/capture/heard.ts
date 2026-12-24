import { getState } from '../store.ts';
import { closeCallSound, openCallSound } from './callSound.ts';
import { closeMicrophone, openMicrophone } from './microphone.ts';

/** What the settings listen to. Both can open again after a reload during a session. They need no picker, unlike the screen. */
export function openSound() {
    const audioMode = getState().settings?.audioMode;
    if (audioMode !== 'speaker_only') void openMicrophone();
    if (audioMode !== 'mic_only' && window.desktop?.isWindows) openCallSound();
}

export function closeSound() {
    closeMicrophone();
    closeCallSound();
}
