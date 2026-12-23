/** Gives the sound of the stream as 0.1 s of 24 kHz mono PCM16 at a time, until `stop`. A stream that cannot be used is stopped as well. */
export async function readSound(stream: MediaStream, onChunk: (pcm: Uint8Array) => void) {
    let context: AudioContext | undefined;
    const stop = () => {
        for (const track of stream.getTracks()) track.stop();
        context?.close().catch(() => {});
    };
    try {
        context = new AudioContext({ sampleRate: 24000 });
        await context.audioWorklet.addModule('/microphone-worklet.js');
        const worklet = new AudioWorkletNode(context, 'microphone', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
        worklet.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => onChunk(new Uint8Array(data));
        context.createMediaStreamSource(stream).connect(worklet);
    } catch (error) {
        stop();
        throw error;
    }
    return stop;
}
