import { assert, it } from '@effect/vitest';
import { namesIn } from './names.ts';

it.each<readonly [string, string, ReadonlyArray<string>]>([
    [
        'takes names and terms, but no email address, link or phone number',
        'I am Priya Raghunathan, a backend engineer at Zerodha. I moved our PostgreSQL jobs to Kafka and run them on Kubernetes (EKS). ' +
            'Reach me at priya@example.com, Priya.R@Example.com, https://Example.com/Priya, www.Example.com, linkedin.com/in/Priya or +91 98450 12345.',
        ['Priya Raghunathan', 'Zerodha', 'PostgreSQL', 'Kafka', 'Kubernetes', 'EKS'],
    ],
    ['leaves out the first word of a sentence', 'My job is fun. We use Redis! Then some iOS? However, it works.', ['Redis', 'iOS']],
    ['takes a line that is only a name', 'Priya Raghunathan\r\n- Kubernetes\n• Kafka', ['Priya Raghunathan', 'Kubernetes', 'Kafka']],
    [
        'takes a whole list, but not its label',
        'Skills: Kafka, Redis, Go\nTerraform, Ansible and Helm',
        ['Kafka', 'Redis', 'Go', 'Terraform', 'Ansible', 'Helm'],
    ],
    [
        'keeps the signs that belong to a term',
        'We use Node.js, C++, C#, CI/CD, AT&T, gRPC, S3 and Zerodha’s Kite.',
        ['Node.js', 'C++', 'C#', 'CI', 'CD', 'AT&T', 'gRPC', 'S3', 'Zerodha', 'Kite'],
    ],
    ['leaves out "I", numbers and what looks like a key', "So I think I'm 10x at 2024 with sk-abcDEF0123456789abcDEF0123456789abc", []],
    ['takes each name once, in any alphabet', 'with Zoë and Zoë, और Kafka, у Анны', ['Zoë', 'Kafka', 'Анны']],
    ['gives nothing without notes', '', []],
])('%s', (_, notes, names) => assert.deepStrictEqual(namesIn(notes), names));

it('stops at 100 names, and reads long notes at once', () => {
    const many = Array.from({ length: 150 }, (_, index) => `x Name${index}`).join(', ');
    assert.lengthOf(namesIn(many), 100);
    const start = performance.now();
    for (const sign of ['A', '-', '.', "'", 'A.', 'A ', '/', '@']) namesIn(sign.repeat(100_000 / sign.length));
    assert.isBelow(performance.now() - start, 2000);
});
