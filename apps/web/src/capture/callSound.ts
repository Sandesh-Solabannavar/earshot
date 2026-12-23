import { sendCallAudio } from '../client.ts';
import { getState, setState } from '../store.ts';
import { readSound } from './sound.ts';

const BROKEN = 'The call cannot be heard right now. Trying again...';
const CHECK_MS = 1000;
/** Silence comes as chunks too, so without any the recording has broken. */
const MAX_QUIET_MS = 3000;

let stop: (() => void) | undefined;

/** The name of the device that plays the sound. The recording stays with the one from its beginning. */
async function outputDevice() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.find(({ kind, deviceId }) => kind === 'audiooutput' && deviceId === 'default')?.label;
}

/** What this computer plays. Only the desktop app on Windows gives it. */
async function startRecording() {
    // Before the recording: a change while that opens would not be seen.
    const device = await outputDevice();
    const stream = await navigator.mediaDevices.getDisplayMedia({
        // The sound comes only together with a picture, which nobody looks at.
        video: { frameRate: 1 },
        // They are made for a microphone, and on by default.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    for (const track of stream.getVideoTracks()) track.stop();
    const [track] = stream.getAudioTracks();
    if (!track) throw new Error('There is no sound');

    let lastChunk = performance.now();
    const close = await readSound(stream, pcm => {
        lastChunk = performance.now();
        // Only sound shows that it works again.
        if (getState().callSound) setState({ callSound: '' });
        sendCallAudio(pcm);
    });
    return {
        close,
        isBroken: async () => track.readyState === 'ended' || performance.now() - lastChunk > MAX_QUIET_MS || (await outputDevice()) !== device,
    };
}

/** Sends the sound of the call to the server until `closeCallSound`, and starts again whenever it breaks. */
export function openCallSound() {
    if (stop) return;
    let recording: Awaited<ReturnType<typeof startRecording>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isOver = false;
    stop = () => {
        isOver = true;
        clearTimeout(timer);
        recording?.close();
    };

    async function check() {
        try {
            if (recording && (await recording.isBroken())) {
                recording.close();
                recording = undefined;
                if (isOver) return;
                // Before the next one: opening it can take a while.
                setState({ callSound: BROKEN });
            }
            if (isOver) return;
            recording ??= await startRecording();
            if (isOver) return recording.close();
        } catch {
            if (isOver) return;
            setState({ callSound: BROKEN });
        }
        timer = setTimeout(check, CHECK_MS);
    }
    void check();
}

export function closeCallSound() {
    if (!stop) return;
    stop();
    stop = undefined;
    setState({ callSound: '' });
}
