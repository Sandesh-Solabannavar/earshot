import { Profile } from '@earshot/contracts';
import { expect, it } from 'vitest';
import { BOLD_RULE, FACT_RULE, SCREENSHOT_PROMPT, systemPrompt } from './prompts.ts';

it.each(Profile.literals)('the %s prompt is the stored one, with the context as it was typed', profile => {
    const context = 'I am a nurse.\n$& `code`';
    const prompt = systemPrompt(profile, context);
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain(`\n\n${BOLD_RULE}\n\n`);
    expect(prompt).toContain(`\n-----\n${context}\n-----\n\n${FACT_RULE}\n\n`);
});

it('the screenshot prompt is the stored one', () => {
    expect(SCREENSHOT_PROMPT).toMatchSnapshot();
});
