import { MessageChannelMain, type UtilityProcess, utilityProcess } from 'electron';

/** Starts the program that turns speech into text, and connects it with the server, which ends it. Without the server it ends too. */
export function startSpeech(server: UtilityProcess, program: string, id: unknown) {
    const { port1, port2 } = new MessageChannelMain();
    // What it prints could hold what was said.
    const speech = utilityProcess.fork(program, [], { serviceName: 'Earshot speech', stdio: 'ignore' });
    speech.postMessage(null, [port2]);
    const end = () => void speech.kill();
    server.once('exit', end);
    speech.once('exit', () => server.off('exit', end));
    // Before that it has no pid, and cannot be ended.
    speech.once('spawn', () => {
        if (server.pid === undefined) end();
        else server.postMessage({ type: 'speech', id, pid: speech.pid }, [port1]);
    });
}
