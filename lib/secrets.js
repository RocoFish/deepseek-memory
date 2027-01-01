/**
 * Credential-shaped text detection shared by the write path and export.
 *
 * Patterns are deliberately conservative: a false positive blocks a legitimate
 * memory write, while a missed credential leaks into disk and exports.
 */
const SECRET_PATTERNS = [
    { label: 'github-token', pattern: /ghp_[A-Za-z0-9]{36}/g },
    { label: 'github-oauth-token', pattern: /gh[ousr]_[A-Za-z0-9]{36}/g },
    { label: 'github-fine-grained-token', pattern: /github_pat_[A-Za-z0-9_]{22,}/g },
    { label: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
    { label: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
    { label: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
    { label: 'openai-style-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
    { label: 'stripe-key', pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
    { label: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
    { label: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
    {
        label: 'private-key-block',
        pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    },
];
/** Mask credential-shaped substrings in one text, counting per kind. */
export function redactSecrets(text) {
    let output = text;
    const report = [];
    for (const { label, pattern } of SECRET_PATTERNS) {
        let count = 0;
        output = output.replace(pattern, () => {
            count += 1;
            return `[REDACTED:${label}]`;
        });
        if (count > 0)
            report.push({ label, count });
    }
    return { text: output, report };
}
/** Whether one text contains a credential-shaped substring. */
export function containsSecret(text) {
    return SECRET_PATTERNS.some(({ pattern }) => {
        pattern.lastIndex = 0;
        const found = pattern.test(text);
        pattern.lastIndex = 0;
        return found;
    });
}
/** Label of the first credential shape found, for a teaching error message. */
export function firstSecretKind(text) {
    for (const { label, pattern } of SECRET_PATTERNS) {
        pattern.lastIndex = 0;
        const found = pattern.test(text);
        pattern.lastIndex = 0;
        if (found)
            return label;
    }
    return undefined;
}
/**
 * Find the first credential-shaped value among every string field of a card.
 *
 * Scanning only `text` leaves subject, key, tags, supersedes ids, sourceSession,
 * and id as plaintext channels into the store file and local exports.
 */
export function firstSecretField(entry) {
    const fields = [
        ['id', entry.id],
        ['subject', entry.subject],
        ['key', entry.key],
        ['text', entry.text],
        ...(entry.tags ?? []).map((tag, index) => [`tags[${index}]`, tag]),
        ...(entry.supersedes ?? []).map((id, index) => [`supersedes[${index}]`, id]),
        ['sourceSession', entry.sourceSession],
    ];
    for (const [field, value] of fields) {
        if (value === undefined)
            continue;
        const label = firstSecretKind(value);
        if (label !== undefined)
            return { field, label };
    }
    return undefined;
}
