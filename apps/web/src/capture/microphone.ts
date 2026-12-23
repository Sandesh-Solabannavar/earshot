import { sendMicAudio } from '../client.ts';
import { setState } from '../store.ts';
import { readSound } from './sound.ts';

let microphone: Awaited<ReturnType<typeof startMicrophone>> | undefined;
/** Stands for the session that wants it. The permission can come after its end. */
let wanted: symbol | undefined;

/** Rejects when it is refused or missing. `onChunk` gets 0.1 s of 24 kHz mono PCM16 at a time. */
async function startMicrophone(onChunk: (pcm: Uint8Array) => void) {
    const stream = await navigator.mediaDevices.getUserMedia({
        // shortcut: Chromium cancels only the echo of what it plays itself, so with loudspeakers the call of another app is heard here too.
        // Upgrade to the echo cancelling of PipeWire if headphones are not enough.
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const stop = await readSound(stream, onChunk);
    return {
        stop,
        /** Resolves when it ends without `stop`, for example because it was unplugged. */
        ended: new Promise<void>(resolve => stream.getTracks()[0]!.addEventListener('ended', () => resolve())),
    };
}

/** Sends the microphone to the server until `closeMicrophone`. Asks only once per session. */
export async function openMicrophone() {
    if (wanted) return;
    const mine = (wanted = Symbol());
    try {
        const opened = await startMicrophone(sendMicAudio);
        if (wanted !== mine) return opened.stop();
        microphone = opened;
        await opened.ended;
        if (wanted !== mine) return;
        opened.stop();
        microphone = undefined;
        setState({ microphone: 'The microphone stopped, so what you say is not heard any more.' });
    } catch {
        if (wanted === mine) setState({ microphone: 'The microphone cannot be used, so what you say is not heard.' });
    }
}

export function closeMicrophone() {
    if (!wanted) return;
    wanted = undefined;
    microphone?.stop();
    microphone = undefined;
    setState({ microphone: '' });
}
