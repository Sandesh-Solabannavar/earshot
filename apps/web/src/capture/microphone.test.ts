import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import worklet from '../../public/microphone-worklet.js?raw';

/** Runs the file the way the audio thread does, with 128 samples at a time. */
function loadProcessor() {
    const sent: ArrayBuffer[] = [];
    let Processor!: new () => { process(inputs: Float32Array[][]): boolean };
    runInNewContext(worklet, {
        AudioWorkletProcessor: class {
            port = { postMessage: (data: ArrayBuffer) => sent.push(data) };
        },
        registerProcessor: (_name: string, processor: typeof Processor) => (Processor = processor),
    });
    const processor = new Processor();
    return { sent, process: (inputs: Float32Array[][]) => processor.process(inputs) };
}

it('sends 0.1 s of PCM16 at a time, without losing a sample between two blocks', () => {
    const { sent, process } = loadProcessor();
    for (let block = 0; block < 38; block++) {
        expect(process([[Float32Array.from({ length: 128 }, (_, index) => (block * 128 + index) / 32767)]])).toBe(true);
    }
    expect(sent.map(({ byteLength }) => byteLength)).toEqual([4800, 4800]);
    const samples = sent.flatMap(data => [...new Int16Array(data)]);
    expect(samples).toEqual(Array.from({ length: 4800 }, (_, index) => index));
});

it('cuts what is too loud, and waits while the microphone gives nothing', () => {
    const { sent, process } = loadProcessor();
    expect(process([[]])).toBe(true);
    process([[new Float32Array(1200).fill(1.5)]]);
    process([[new Float32Array(1200).fill(-1.5)]]);
    const samples = new Int16Array(sent[0]!);
    expect([samples[0], samples[2399]]).toEqual([32767, -32767]);
});
