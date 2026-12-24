import { Profile } from '@earshot/contracts';
import { expect, it } from 'vitest';
import { ASKED_RULE, BOLD_RULE, FACT_RULE, SCREENSHOT_PROMPT, screenshotQuestion, systemPrompt } from './prompts.ts';

it.each(Profile.literals)('the %s prompt is the stored one, with the context as it was typed', profile => {
    const context = 'I am a nurse.\n$& `code`';
    const prompt = systemPrompt(profile, context, false);
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain(`\n\n${BOLD_RULE}\n\n`);
    expect(prompt).toContain(`\n-----\n${context}\n-----\n\n${FACT_RULE}\n\n`);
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

it('only a user who asks for each answer gets the rule about the background', () => {
    expect(systemPrompt('meeting', '', false)).not.toContain(ASKED_RULE);
    expect(systemPrompt('meeting', '', true)).toContain(`\n\n${ASKED_RULE}`);
});
