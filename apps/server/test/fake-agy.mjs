#!/usr/bin/env node
// Stands in for the `agy` command. The question text, or the name of a copy of this file, picks the behaviour.
import { appendFileSync, closeSync, constants, accessSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const isNamed = name => import.meta.filename.includes(name);
// `models` gets no private folder, but on Windows it finds the sign-in in the home folder.
const usualDir = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ? join(homedir(), '.gemini') : '.';
const geminiDir = process.argv.includes('--gemini-dir') ? process.argv[process.argv.indexOf('--gemini-dir') + 1] : usualDir;
const log = entry => appendFileSync(join(geminiDir, 'fake-log'), JSON.stringify(entry) + '\n');
log({ args: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid });

if (process.argv[2] !== 'acp' && isNamed('signed-out')) {
    console.error('Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.');
    process.exitCode = 1;
} else if (process.argv[2] === 'models') {
    if (isNamed('silent')) setInterval(() => {}, 1000);
    else if (isNamed('broken')) {
        console.error('Error: secret words');
        process.exitCode = 1;
    } else {
        console.error('Fetching available models...');
        console.log(
            [
                'A notice',
                'gemini-4-neon-high\tGemini Neon (High)',
                'gemini-4-neon-low\tGemini Neon (Low)',
                'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
                'gemini-orchestrator\tOrchestrator (Neon)',
            ].join('\r\n')
        );
    }
} else if (process.argv[2] === 'usage') {
    const bucket = (id, remaining_fraction, reset_time) => ({ id, remaining_fraction, reset_time });
    const buckets = [
        bucket('gemini-5h', 0, '2020-01-01T00:00:00Z'),
        isNamed('used-up') ? bucket('gemini-weekly', 0, '1970-01-01T00:00:00Z') : bucket('gemini-weekly', 0.5),
        bucket('3p-5h', 0, '2100-01-01T00:00:00Z'),
    ];
    console.log(isNamed('broken') ? 'Error: secret words' : JSON.stringify({ command: { data: { groups: [{ buckets }] } } }));
} else serve();

function serve() {
    const appDir = join(geminiDir, 'antigravity-cli');
    const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const sessionId = 'session';
    const update = (sessionUpdate, rest = {}, ofSession = sessionId) =>
        write({ method: 'session/update', params: { sessionId: ofSession, update: { sessionUpdate, ...rest } } });
    const chunk = (text, ofSession) => update('agent_message_chunk', { content: { type: 'text', text }, messageId: 'step-1' }, ofSession);
    /** What a cancel, or the answer to a request, does to the running prompt. */
    let onCancel = null;
    let onAnswer = null;

    /** Where the real one keeps what was asked and answered. */
    const saveChat = text => {
        for (const folder of [
            'conversations',
            'brain/chat/.user_uploaded',
            'annotations',
            'implicit',
            'log',
            'crashes',
            'media_cas/cas',
            'builtin',
        ]) {
            mkdirSync(join(appDir, folder), { recursive: true });
            writeFileSync(join(appDir, folder, 'file'), folder === 'builtin' ? 'its own' : text);
        }
        for (const end of ['', '-shm', '-wal']) writeFileSync(join(appDir, `conversation_summaries.db${end}`), text);
        writeFileSync(join(appDir, 'cli.log'), text);
        writeFileSync(join(appDir, 'installation_id'), 'its own');
    };

    const run = (id, text) => {
        const end = stopReason => write({ id, result: { stopReason } });
        const refuse = (code, message) => write({ id, error: { code, message } });
        const abort = () => end('cancelled');
        const permission = () => write({ id: 'ask', method: 'session/request_permission', params: { sessionId, toolCall: {}, options: [] } });

        if (text.includes('refused')) return refuse(-32602, 'secret words');
        if (text.includes('signed out')) return refuse(-32000, 'Authentication required');
        if (text.includes('quota error'))
            return refuse(-32603, 'Error 429, Message: Come back at 3pm, Status: RESOURCE_EXHAUSTED, Details: [secret words]');
        const [, padding, notice] = /^(padded )?notice (.*)/s.exec(text) ?? [];
        if (notice) {
            // The real one reports a failed request to the model like this.
            chunk(`\n⚠ agent executor error: generating and executing: ${notice}\n`);
            if (padding) chunk('');
            return end('end_turn');
        }
        if (text.startsWith('bare ')) {
            chunk(`\n⚠ ${text.slice(5)}\n`);
            return end('end_turn');
        }
        if (text.includes('warning')) {
            for (const piece of ['one', '\n⚠ Careful\n', 'two']) chunk(piece);
            return end('end_turn');
        }
        if (text.startsWith('stop ')) {
            chunk('half');
            return end(text.slice(5));
        }
        if (text.includes('odd stop')) return write({ id, result: {} });
        if (text.includes('odd')) {
            onCancel = abort;
            return update('agent_message_chunk', { content: 5 });
        }
        if (text.includes('trailing')) {
            end('end_turn');
            return chunk('trailing');
        }
        if (text.includes('lost cancel')) {
            onCancel = () => (onCancel = abort);
            return;
        }
        if (text.includes('deaf')) {
            // Takes no more input, but goes on running with its output open.
            closeSync(0); // Destroying stdin would leave it open.
            setInterval(() => {}, 1000);
            chunk('partial');
            if (text.includes('later')) end('end_turn');
            if (text.includes('permission')) permission();
            return;
        }
        if (text.includes('crash')) {
            process.stderr.write('secret words');
            process.exitCode = 1;
            return process.exit();
        }
        if (text.includes('stray')) {
            chunk('before');
            process.stdout.write('A new version is available.\nnull\n[1]\n{}\n{"method":"something/new"}\n');
            chunk(' after');
            return end('end_turn');
        }
        if (text.startsWith('update ')) {
            chunk('before');
            update(text.slice(7), { toolCallId: 'call' });
            chunk('after the tool');
            onCancel = () => {
                chunk('and later');
                abort();
            };
            return;
        }
        if (text.includes('permission')) {
            // As the real one: without a cancel the refusal ends the turn normally and without text.
            onAnswer = () => end('end_turn');
            return permission();
        }
        if (text.includes('read a file')) {
            onAnswer = () => end('end_turn');
            return write({ id: 'ask', method: 'fs/read_text_file', params: { sessionId, path: '/etc/hostname' } });
        }
        if (text.includes('slow')) {
            chunk('partial');
            onCancel = () => {
                // It can come again meanwhile. As the real one: no text after the end.
                onCancel = null;
                setTimeout(() => {
                    chunk(' late');
                    abort();
                }, 50);
            };
            return;
        }
        if (text.includes('finishing')) {
            chunk('whole');
            onCancel = () => {
                chunk(' answer');
                end('end_turn');
            };
            return;
        }
        if (text.includes('look around')) {
            const canWrite = path => {
                try {
                    accessSync(path, constants.W_OK);
                    closeSync(openSync(path, 'r+'));
                    return true;
                } catch {
                    return false;
                }
            };
            const marker = join(homedir(), '.gemini/antigravity-unified-session');
            chunk(
                JSON.stringify({
                    home: readdirSync(homedir()),
                    gemini: readdirSync(join(homedir(), '.gemini')),
                    run: readdirSync(`/run/user/${userInfo().uid}`),
                    writable: [marker, import.meta.filename].filter(canWrite),
                    program: readdirSync(import.meta.dirname),
                    cwd: process.cwd(),
                    // In the sandbox process 1 is bwrap, whose own environment can be read.
                    outer: readFileSync('/proc/1/environ', 'utf8'),
                })
            );
            return end('end_turn');
        }
        const others = 'user_message_chunk usage_update session_info_update available_commands_update config_option_update current_mode_update';
        for (const kind of others.split(' ')) update(kind, { content: { type: 'text', text: 'not the answer' } });
        update('agent_thought_chunk', { content: { type: 'text', text: 'thinking' } });
        chunk('other', 'another session');
        chunk('');
        chunk('é:');
        chunk(text);
        end('end_turn');
    };

    // The real one leaves the models out without a network, and then knows none of them.
    let models = { availableModels: [{ modelId: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' }] };
    if (isNamed('offline')) models = undefined;
    if (isNamed('offline-empty')) models = { availableModels: [] };
    if (isNamed('odd-models')) models = 'odd';
    const answers = {
        initialize: () => ({ protocolVersion: 1 }),
        'session/new': () => ({ sessionId, models }),
        'session/set_model': () => ({}),
    };
    createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params, ...rest } = JSON.parse(line);
        log({ id, method, params, ...rest });
        if (isNamed('silent')) return;
        if (method === undefined) return onAnswer?.();
        if (method === 'session/cancel') return onCancel?.();
        const refuse = (code, message) => write({ id, error: { code, message } });
        if (method === 'session/new' && isNamed('signed-out')) return refuse(-32000, 'Authentication required');
        if (method === 'session/new' && isNamed('refusing')) return refuse(-32603, 'secret words');
        if (method === 'session/set_model' && (params.modelId === 'unknown' || isNamed('offline')))
            return refuse(-32602, `Unknown model ID: ${params.modelId}`);
        if (method === 'session/new' && isNamed('dying')) {
            process.stderr.write('secret words');
            process.exitCode = 1;
            return process.exit();
        }
        if (method === 'session/prompt') {
            onCancel = null;
            onAnswer = null;
            const text = params.prompt.map(part => part.text ?? `<${part.mimeType} ${part.data}>`).join('|');
            saveChat(text);
            setTimeout(run, 10, id, text);
            return;
        }
        write({ id, result: answers[method]() });
    });
}
