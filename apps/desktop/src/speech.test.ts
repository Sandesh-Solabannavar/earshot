import { EventEmitter } from 'node:events';
import type { UtilityProcess } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { startSpeech } from './speech.ts';

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({
    MessageChannelMain: class {
        port1 = 'port1';
        port2 = 'port2';
    },
    utilityProcess: { fork },
}));

const makeProcess = (pid: number) => Object.assign(new EventEmitter(), { pid, postMessage: vi.fn(), kill: vi.fn() });

afterEach(() => vi.unstubAllEnvs());

it.each([
    [false, undefined],
    [true, 'cpu'],
])('starts the speech program, with only the processor: %s', (isCpuOnly, backends) => {
    vi.stubEnv('EARSHOT_TEST', 'kept');
    const [server, speech] = [makeProcess(1), makeProcess(2)];
    fork.mockReturnValue(speech);
    startSpeech(server as unknown as UtilityProcess, 'speech.cjs', 7, isCpuOnly);
    const { env } = fork.mock.lastCall![2] as { env: NodeJS.ProcessEnv };
    expect(env.TRANSCRIBE_BACKENDS).toBe(backends);
    expect(env.EARSHOT_TEST).toBe('kept');

    speech.emit('spawn');
    expect(server.postMessage).toHaveBeenCalledWith({ type: 'speech', id: 7, pid: 2 }, ['port1']);
    server.emit('exit');
    expect(speech.kill).toHaveBeenCalledOnce();
});
