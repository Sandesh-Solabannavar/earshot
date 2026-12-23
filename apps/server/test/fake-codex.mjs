#!/usr/bin/env node
// Stands in for the `codex` command. The question text, or the name of a copy of this file, picks the behaviour.
import { accessSync, appendFileSync, closeSync, constants, openSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

const isNamed = name => import.meta.filename.includes(name);
const log = entry => appendFileSync(`${process.env.CODEX_HOME}/log`, JSON.stringify(entry) + '\n');
log({ args: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid });

if (process.argv[2] === 'login') {
    // The real one answers on stderr too.
    console.error(isNamed('signed-out') ? 'Not logged in' : 'Logged in using ChatGPT');
    process.exit(isNamed('signed-out') ? 1 : 0);
}

const threadId = 'thread';
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
let turnCount = 0;
/** What an interrupt does to the running turn. */
let onInterrupt = null;
let hasStarted = false;
/** The response to `turn/start`, when it has to come after everything else about the turn. */
let lateResponse = null;

const run = (id, text) => {
    const notify = (method, params) => send({ method, params: { threadId, ...params } });
    const start = () => {
        hasStarted = true;
        notify('turn/started', { turn: { id, status: 'inProgress', error: null } });
    };
    const item = type => notify('item/started', { turnId: id, item: { type, id: 'item' } });
    const delta = (delta, turnId = id) => notify('item/agentMessage/delta', { turnId, itemId: 'item', delta });
    const complete = (status, error = null) => {
        notify('turn/completed', { turn: { id, status, error } });
        if (lateResponse) send(lateResponse);
        lateResponse = null;
    };
    const fail = codexErrorInfo => complete('failed', { message: 'Come back at 3pm', codexErrorInfo });
    const abort = () => complete('interrupted');

    if (text.includes('late start')) {
        onInterrupt = abort;
        return setTimeout(start, 50);
    }
    if (text.includes('broken start')) return fail('other');
    if (text.includes('cut start')) return abort();
    start();
    if (text.includes('deaf')) {
        // Takes no more input, but goes on running with its output open.
        closeSync(0); // Destroying stdin would leave it open.
        setInterval(() => {}, 1000);
        delta('partial');
        return text.includes('later') ? complete('completed') : undefined;
    }
    if (text.includes('crash')) {
        process.stderr.write('secret words');
        process.exitCode = 1;
        return process.exit();
    }
    if (text.includes('notice')) {
        delta('before');
        process.stdout.write('A new version is available.\nnull\n[1]\n{}\n{"method":"something/new"}\n');
        delta(' after');
        return complete('completed');
    }
    if (text.includes('long call')) {
        delta('before');
        item('contextCompaction');
        delta(' after');
        return complete('completed');
    }
    if (text.includes('odd')) return delta(1);
    if (text.startsWith('error ')) return fail(text.slice(6));
    if (text.includes('abandoned')) {
        delta('half');
        return abort();
    }
    if (text.startsWith('item ')) {
        delta('before');
        item(text.slice(5));
        delta('after the tool');
        onInterrupt = () => {
            delta('and later');
            abort();
        };
        return;
    }
    if (text.includes('permission')) {
        send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { threadId, turnId: id, itemId: 'item' } });
        onInterrupt = abort;
        return;
    }
    if (text.includes('slow')) {
        delta('partial');
        onInterrupt = () =>
            setTimeout(() => {
                delta(' late');
                abort();
            }, 50);
        return;
    }
    if (text.includes('finishing')) {
        delta('whole');
        onInterrupt = () => {
            delta(' answer');
            complete('completed');
        };
        return;
    }
    if (text.includes('look around')) {
        accessSync(`${process.env.CODEX_HOME}/auth.json`, constants.W_OK);
        // In the sandbox process 1 is bwrap, whose own environment can be read.
        const outer = readFileSync('/proc/1/environ', 'utf8');
        const folder = readdirSync(import.meta.dirname);
        const writable = folder.filter(name => {
            try {
                closeSync(openSync(`${import.meta.dirname}/${name}`, 'r+'));
                return true;
            } catch {
                return false;
            }
        });
        delta(JSON.stringify({ home: readdirSync(homedir()), folder, writable, cwd: process.cwd(), outer }));
        return complete('completed');
    }
    if (text.includes('after an old one')) {
        // Output of a turn that is over, before and after this one is known.
        delta('old', `turn-${turnCount - 1}`);
        notify('item/started', { turnId: `turn-${turnCount - 1}`, item: { type: 'commandExecution', id: 'item' } });
        notify('turn/completed', { turn: { id: `turn-${turnCount - 1}`, status: 'completed', error: null } });
    }
    for (const type of ['userMessage', 'reasoning', 'agentMessage']) item(type);
    delta('');
    delta('é:');
    delta(text);
    complete('completed');
};

const model = (id, isDefault, efforts = ['low', 'medium', 'high'], defaultReasoningEffort = 'medium') => ({
    id,
    displayName: id.toUpperCase(),
    isDefault,
    supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: '' })),
    defaultReasoningEffort,
});
const limit = (usedPercent, resetsAt) => ({ usedPercent, windowDurationMins: 300, resetsAt });
const answers = {
    initialize: () => ({ userAgent: 'fake' }),
    'model/list': () => ({
        data: [
            ...(isNamed('no-luna') ? [] : [model('gpt-6-luna', false)]),
            model('gpt-old', false, []),
            model('gpt-main', true, ['medium', 'high'], 'high'),
        ],
    }),
    'account/rateLimits/read': () => ({
        accountId: 'secret words',
        rateLimits: { limitId: isNamed('special') ? 'codex_special' : 'codex', primary: limit(100, 4102444800), secondary: null },
        ...(!isNamed('used-up') && { rateLimitsByLimitId: { codex: { primary: limit(99, 4102444800), secondary: limit(100, 1577836800) } } }),
    }),
    'thread/start': () => ({ thread: { id: threadId } }),
};

createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, ...rest } = JSON.parse(line);
    log({ id, method, params, ...rest });
    if (id === undefined || method === undefined || isNamed('silent')) return;
    const refuse = () => send({ id, error: { code: -32600, message: 'secret words' } });
    if (method === 'thread/start' && isNamed('refusing')) return refuse();
    if (method === 'model/list' && isNamed('dying')) {
        process.stderr.write('secret words');
        process.exitCode = 1;
        return process.exit();
    }
    if (method === 'turn/interrupt') {
        // The real one refuses an interrupt for a turn that has not started.
        if (!hasStarted || params.turnId !== `turn-${turnCount}`) return refuse();
        send({ id, result: {} });
        onInterrupt?.();
        onInterrupt = null;
        return;
    }
    if (method === 'turn/start') {
        const text = params.input.map(part => part.text ?? `<${part.type} ${part.url}>`).join('|');
        if (text.includes('refused')) return refuse();
        hasStarted = false;
        const turnId = `turn-${++turnCount}`;
        const response = { id, result: { turn: { id: turnId } } };
        if (text.includes('late response')) lateResponse = response;
        else send(response);
        if (text.includes('after an old one')) {
            send({ method: 'item/agentMessage/delta', params: { threadId, turnId: `turn-${turnCount - 1}`, delta: 'old' } });
            send({ method: 'item/agentMessage/delta', params: { threadId: 'other', turnId: 'other', delta: 'other' } });
        }
        setTimeout(run, 10, turnId, text);
        return;
    }
    const answer = answers[method];
    if (answer) send({ id, result: answer() });
    else refuse();
});
