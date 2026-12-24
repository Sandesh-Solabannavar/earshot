/** With the marks of Chinese, Japanese and Arabic. Groq often leaves them out in Japanese and Chinese, where a last word such as か or 吗 shows it too. */
const QUESTION = /[?？؟]|[か吗嗎呢][。.]?$/;

/** What can stand before a request in the same sentence. */
const LEAD = '(?:so|and|but|okay|ok|now|then|well|alright|all right|right|great|good|perfect|thanks|first|next|also|maybe|just|yes|yeah)';
const VERBS =
    'explain|describe|compare|define|elaborate|outline|summari[sz]e|introduce yourself|(?:share|name|list|write|design|implement|sketch|build|create) (?:an?|the|some|one|two|three|your)';
/** English requests that end with a full stop. */
const REQUESTS = [
    `(?:^|[.,!;:]\\s+)(?:${LEAD},?\\s+)*(?:${VERBS}|(?:can|could|would|will) you)\\b`,
    `\\b(?:please|you to) (?:${VERBS})\\b`,
    '\\b(?:tell|show) (?:me|us) (?:about|an?|the|your|how|why|what|which|who|when|where|whether|if|more|something|one|some|briefly)\\b',
    '\\b(?:walk|talk|take|guide) (?:me|us) through\\b',
    '\\bgive (?:me|us) (?:an?|the|your|some|one|two|three)\\b',
    "\\b(?:let['’]s|let us) (?:talk|speak|hear|discuss)\\b",
    "\\b(?:I|we)(?:['’]d| would) (?:really )?(?:like|love) to (?:hear|know|understand)\\b",
].map(pattern => new RegExp(pattern, 'i'));

/** Whether an answer is expected: a question, or in English also a request such as "Tell me about...". */
export const isQuestion = (text: string) => QUESTION.test(text) || REQUESTS.some(request => request.test(text));
