#!/usr/bin/env node
// Stands in for the `claude` command. The question text picks the behaviour.
import { appendFileSync, closeSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.env.FAKE_LOG)
    appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid }) + '\n');

if (process.argv[2] === 'auth') {
    const loggedIn = !import.meta.filename.includes('signed-out');
    console.log(JSON.stringify({ loggedIn }));
    process.exit(loggedIn ? 0 : 1);
}

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const delta = text => send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const block = content_block => send({ type: 'stream_event', event: { type: 'content_block_start', content_block } });
const succeed = () => send({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' });
const refuse = fields => send({ type: 'result', subtype: 'success', is_error: true, ...fields });
const abort = () => send({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
/** What an interrupt does to the running turn. The real CLI ignores one that comes before the turn has started. */
let onInterrupt = null;

const answer = text => {
    if (text.includes('permission')) {
        onInterrupt = abort;
        return send({ type: 'control_request', request_id: '1', request: { subtype: 'can_use_tool' } });
    }
    if (text.includes('broken start')) return send({ type: 'result', subtype: 'error_during_execution', is_error: true });
    send({ type: 'system', subtype: 'init' });
    if (text.includes('whole message')) {
        onInterrupt = abort;
        return send({ type: 'assistant', message: { content: [{ type: 'text' }, { type: 'tool_use' }] } });
    }
    if (text.includes('deaf')) {
        // Takes no more input, but goes on running with its output open.
        closeSync(0); // Destroying stdin would leave it open.
        setInterval(() => {}, 1000);
        delta('partial');
        return text.includes('later') ? succeed() : undefined;
    }
    if (text.includes('crash')) {
        process.stderr.write('secret words');
        process.exitCode = 1;
        return process.exit();
    }
    if (text.includes('notice')) {
        delta('before');
        process.stdout.write('A new version is available.\nnull\n[1]\n{"type":1}\n{}\n');
        delta(' after');
        return succeed();
    }
    if (text.includes('odd')) return send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 1 } } });
    if (text.includes('limit')) return refuse({ result: 'You have hit your limit' });
    if (text.includes('429')) return refuse({ result: 'Try again at 3pm', api_error_status: 429 });
    if (text.includes('overloaded')) return refuse({ result: 'API Error: overloaded', api_error_status: 529 });
    if (text.includes('internal')) return send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['secret words'] });
    if (text.includes('tool')) {
        block({ type: 'thinking', thinking: '' });
        block({ type: 'tool_use', name: 'Bash' });
        onInterrupt = () => {
            delta('after the tool');
            abort();
        };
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
            succeed();
        };
        return;
    }
    if (text.includes('stubborn')) {
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
    }
    // Split one event across two writes, as a real pipe can.
    const bytes = Buffer.from(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'é:' } } }) + '\n');
    const middle = bytes.indexOf(0xc3) + 1;
    process.stdout.write(bytes.subarray(0, middle));
    setTimeout(() => {
        process.stdout.write(bytes.subarray(middle));
        delta('');
        delta(text);
        succeed();
    }, 20);
};

const isNamed = name => import.meta.filename.includes(name);
const efforts = ['low', 'medium', 'high'];
const window = (utilization, resets_at) => ({ utilization, resets_at });
/** What the CLI answers itself. An older one does not know these. */
const controls = {
    initialize: () => ({
        models: [
            { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default', supportedEffortLevels: efforts },
            { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: efforts },
            { value: 'claude-opus-5-6', displayName: 'Opus again', supportedEffortLevels: efforts },
            { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
        ],
    }),
    get_usage: () => ({
        rate_limits: isNamed('used-up')
            ? { five_hour: window(100, '2100-01-01T00:00:00Z'), seven_day: window(100, '2100-01-02T00:00:00Z') }
            : {
                  five_hour: window(null, null),
                  seven_day: window(100, '2020-01-01T00:00:00Z'),
                  model_scoped: [
                      { display_name: 'Opus 5.6', ...window(100, null) },
                      { display_name: 'Sonnet', ...window(38, '2100-01-01T00:00:00Z') },
                  ],
              },
    }),
};

createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
        const response = isNamed('old-version') ? undefined : controls[message.request.subtype]?.();
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
        onInterrupt?.();
        onInterrupt = null;
        return;
    }
    const text = message.message.content.map(part => part.text ?? `<${part.type} ${part.source.media_type} ${part.source.data}>`).join('|');
    setTimeout(answer, 20, text);
});
