import { Profile } from '@earshot/contracts';
import { expect, it } from 'vitest';
import {
    ASKED_RULE,
    BOLD_RULE,
    EXAMPLES_RULE,
    FACT_RULE,
    MISHEARD_RULE,
    openFilePrompt,
    QUESTIONS_RULE,
    SCREENSHOT_PROMPT,
    screenshotQuestion,
    systemPrompt,
} from './prompts.ts';

it.each(Profile.literals)('the %s prompt is the stored one, with the context as it was typed', profile => {
    const context = 'I am a nurse.\n$& `code`';
    const prompt = systemPrompt(profile, context, 'everything');
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain(`\n\n${BOLD_RULE}\n\n`);
    expect(prompt).toContain(`\n\n${EXAMPLES_RULE}\n\n`);
    expect(prompt).toContain(`\n-----\n${context}\n-----\n\n${FACT_RULE}\n\n${MISHEARD_RULE}\n\n`);
});

it('the screenshot prompt is the stored one', () => {
    expect(SCREENSHOT_PROMPT).toMatchSnapshot();
});

it('the instruction of the user goes with a screenshot as it was typed, after the one of the app', () => {
    for (const none of ['', ' \n']) expect(screenshotQuestion('Solve this', none)).toBe('Solve this');
    const question = screenshotQuestion('Solve this', 'Only the code.\n$& `Python`');
    expect(question.startsWith('Solve this\n\n')).toBe(true);
    expect(question).toContain('\n-----\nOnly the code.\n$& `Python`\n-----');
});

it('the rule about the background is only there when something can wait', () => {
    const usual = systemPrompt('meeting', '', 'everything');
    expect(systemPrompt('meeting', '', 'questions')).toBe(`${usual}\n\n${QUESTIONS_RULE}`);
    expect(systemPrompt('meeting', '', 'asked')).toBe(`${usual}\n\n${ASKED_RULE}`);
});

it('the open file goes along as it is, and later only that it is the same', () => {
    const file = { name: 'a "b".ts', text: 'const a = `$&`;\n' };
    const whole = openFilePrompt(file, false);
    expect(whole).toMatchSnapshot();
    expect(whole).toContain(`\n-----\n${file.text}\n-----\n`);
    expect(openFilePrompt(file, true)).toMatchSnapshot();
});
