import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { LogEntry } from './log.ts';
import { describeLog, makeReport } from './logSummary.ts';

const START = new Date(2026, 11, 25, 15, 0, 0).getTime();
const line = (seconds: number, entry: LogEntry) => `${JSON.stringify({ time: new Date(START + seconds * 1000).toISOString(), ...entry })}\n`;
const ai = { provider: 'claude', model: 'opus' } as const;
const heard = { event: 'sentence', isOwn: false, soundMs: 3000, result: 'text' } as const;
const answered = { event: 'answer', kind: 'question', isManual: false, result: 'answered', ...ai } as const;

it('lists the calls with their delays and what went wrong', () => {
    const content = [
        line(-90_000, { event: 'start', version: '0.0.1', platform: 'win32', arch: 'x64' }),
        line(0, { event: 'start', version: '0.0.20', platform: 'win32', arch: 'x64' }),
        line(5, {
            ...{ event: 'callStart', effort: 'low', isFallback: false, ms: 900, ...ai },
            ...{ answerTo: 'questions', audioMode: 'speaker_only', language: 'en-US', transcriptionProvider: 'local' },
        }),
        line(5, { event: 'speechStart', device: 'cpu', isCpuOnly: true, ms: 800 }),
        line(10, { ...heard, textMs: 200, waitMs: 500 }),
        line(12, { ...answered, firstMs: 900, ms: 1500 }),
        line(20, { ...heard, isOwn: true, textMs: 9000, waitMs: 9000 }),
        line(30, { ...heard, textMs: 400, waitMs: 700 }),
        line(31, { ...answered, firstMs: null, ms: 100, result: 'usageLimit' }),
        line(32, { event: 'fallback', isOk: true, provider: 'codex', model: 'gpt' }),
        line(35, { ...answered, firstMs: 2100, ms: 3000 }),
        'broken\n{"time":1}\n{"time":"2026-12-25T15:00:00.000Z","event":"of a later version"}\n',
        line(605, { event: 'callEnd', ms: 600_000, answers: 2, isError: false }),
        line(700, { event: 'end' }),
    ].join('');
    expect(describeLog(content, START - 1000)).toMatchInlineSnapshot(`
      "2026-12-25 15:00:00  ! the app did not end as it should the last time
      2026-12-25 15:00:00  Earshot 0.0.20 started (win32 x64)
      2026-12-25 15:00:05  Call with claude (opus), speech to text by this computer
      2026-12-25 15:00:05  speech to text runs on: cpu
      2026-12-25 15:00:31  ! no answer from claude (opus): usageLimit
      2026-12-25 15:00:32  ! the fallback model took over: codex (gpt)
      2026-12-25 15:10:05  Call ended after 10 min with 2 answers
          sentence to text      0.2 s typical, 0.4 s slowest
          sentence to use       0.5 s typical, 0.7 s slowest
          first words of answer 0.9 s typical, 2.1 s slowest
          complete answer       1.5 s typical, 3.0 s slowest

      All together: calls 1, problems (marked with !) 3
          sentence to text      0.2 s typical, 0.4 s slowest
          sentence to use       0.5 s typical, 0.7 s slowest
          first words of answer 0.9 s typical, 2.1 s slowest
          complete answer       1.5 s typical, 3.0 s slowest"
    `);
});

it('counts a freeze once, and gives the length of a short call in seconds', () => {
    const content = [
        line(0, { event: 'pageFrozen' }),
        line(9, { event: 'pageBack' }),
        line(40, { event: 'callEnd', ms: 30_977, answers: 5, isError: false }),
        line(99, { event: 'callEnd', ms: 59_700, answers: 5, isError: false }),
    ].join('');
    expect(describeLog(content, START)).toBe(
        [
            '2026-12-25 15:00:00  ! the window stopped reacting',
            '2026-12-25 15:00:09  the window reacts again',
            '2026-12-25 15:00:40  Call ended after 31 s with 5 answers',
            '2026-12-25 15:01:39  Call ended after 1 min with 5 answers',
            '',
            'All together: calls 0, problems (marked with !) 1',
        ].join('\n')
    );
});

it('makes the report of both files, and names the version and the system first', () => {
    const folder = mkdtempSync(join(tmpdir(), 'earshot-report-'));
    onTestFinished(() => rmSync(folder, { recursive: true }));
    expect(makeReport(folder, 1, START)).toBe('Earshot, the last day\n\nThe log has nothing from this time.');
    mkdirSync(join(folder, 'log'));
    const write = (name: string, seconds: number, version: string) =>
        writeFileSync(
            join(folder, 'log', name),
            line(seconds, { event: 'start', version, platform: 'win32', arch: 'x64' }) + line(seconds + 1, { event: 'end' })
        );
    write('new.jsonl', 60, '0.0.21');
    write('old.jsonl', 0, '0.0.20');
    expect(makeReport(folder, 7, START + 100_000)).toBe(
        [
            'Earshot 0.0.21 on Windows (x64), the last 7 days',
            '',
            '2026-12-25 15:00:00  Earshot 0.0.20 started (win32 x64)',
            '2026-12-25 15:01:00  Earshot 0.0.21 started (win32 x64)',
            '',
            'All together: calls 0, problems (marked with !) 0',
        ].join('\n')
    );
});

it('says so when there is nothing', () => {
    expect(describeLog('', 0)).toBe('The log has nothing from this time.');
    expect(describeLog(line(0, { event: 'end' }), START + 1)).toBe('The log has nothing from this time.');
});

it('says when the graphics card is ready, and which of the two goes on', () => {
    const start = { event: 'speechStart', ms: 800 } as const;
    const content = [
        line(0, { ...start, device: 'cpu', isCpuOnly: true }),
        line(7, { ...start, device: 'igpu', isCpuOnly: false }),
        line(9, { event: 'speechFaster', device: 'cpu' }),
        line(20, { event: 'speechFaster', device: 'gpu' }),
    ].join('');
    expect(describeLog(content, START).split('\n').slice(0, 4)).toEqual([
        '2026-12-25 15:00:00  speech to text runs on: cpu',
        '2026-12-25 15:00:07  the graphics card is ready: igpu',
        '2026-12-25 15:00:09  the processor was faster than the graphics card and goes on',
        '2026-12-25 15:00:20  speech to text runs on: gpu',
    ]);
});
