const CHUNK_SAMPLES = 2400;

/** Runs on the audio thread and sends 0.1 s of PCM16 at a time. */
class Microphone extends AudioWorkletProcessor {
    chunk = new Int16Array(CHUNK_SAMPLES);
    length = 0;

    process([[samples = []]]) {
        for (const sample of samples) {
            this.chunk[this.length++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
            if (this.length < CHUNK_SAMPLES) continue;
            this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
            this.chunk = new Int16Array(CHUNK_SAMPLES);
            this.length = 0;
        }
        return true;
    }
}

registerProcessor('microphone', Microphone);
