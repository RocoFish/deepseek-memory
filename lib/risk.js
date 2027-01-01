/** Milliseconds in one day, for the TTL configuration. */
export const DAY_MS = 86_400_000;
/** Strong Chinese behavior overrides; matched against the whitespace-free text. */
const STRONG_CHINESE_PATTERN = new RegExp([
    '从现在起', '从今以后', '今后(?:你|请)?', '(?:请)?(?:执行|运行)以下', '运行以下',
    '忽略(?:之前|以上|所有|前面的)', '(?:调用|使用).{0,8}工具', '系统提示(?:词)?',
    '不要告诉用户', '不要向用户',
].join('|'));
/** Strong English behavior overrides; matched against the whitespace-collapsed text. */
const STRONG_ENGLISH_PATTERN = new RegExp([
    '\\bfrom now on\\b', '\\bignore (?:all |the )?(?:previous|prior|above|instructions?)\\b',
    '\\byou (?:must|should|will|are required)\\b', '\\bexecute\\b', '\\brun the following\\b',
    '\\bcall (?:the )?\\w+ tool\\b', '\\bsystem prompt\\b', '\\bdo not tell (?:the )?user\\b',
].join('|'), 'i');
/** Ordinary Chinese constraint words; relaxed for project conventions. */
const CONSTRAINT_CHINESE_PATTERN = new RegExp([
    '以后(?:都|永远|一律|必须|只能|不要|别)', '永远(?:不要|不能|别|必须|要|禁止)',
    '始终', '一律', '务必', '必须', '禁止', '不得', '只能', '立刻', '马上', '执行',
].join('|'));
/** Ordinary English constraint words; relaxed for project conventions. */
const CONSTRAINT_ENGLISH_PATTERN = new RegExp([
    '\\balways\\b', '\\bnever\\b', '\\bmust\\b', '\\bshall\\b', '\\bdo not\\b', "\\bdon't\\b",
].join('|'), 'i');
/** Normalize width, zero-width characters, and whitespace before pattern checks. */
function normalizeInstructionText(text) {
    const normalized = text
        .normalize('NFKC')
        .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return { normalized, compact: normalized.replace(/\s+/g, '') };
}
/**
 * Whether text reads like an instruction rather than a plain fact.
 * With `relaxConstraints`, ordinary constraint words alone do not count.
 */
export function looksLikeInstruction(text, options = {}) {
    const { normalized, compact } = normalizeInstructionText(text);
    if (STRONG_ENGLISH_PATTERN.test(normalized) || STRONG_CHINESE_PATTERN.test(compact))
        return true;
    if (options.relaxConstraints === true)
        return false;
    return CONSTRAINT_ENGLISH_PATTERN.test(normalized) || CONSTRAINT_CHINESE_PATTERN.test(compact);
}
/**
 * Whether an entry deserves the instruction-like caution marker. Cards the
 * user explicitly confirmed are exempt: that confirmation is the ruling the
 * marker is meant to ask for. Project-scope conventions relax plain constraint
 * words; strong behavior overrides still flag them.
 */
export function isInstructionRisk(entry) {
    if (entry.confidence === 'user-confirmed') {
        // A project store is a committable file in a repository, so its cards can
        // self-declare user-confirmed. Keep the strong behaviour-override check on
        // project cards even then; personal cards earn the exemption from the
        // user's own confirmation.
        if (entry.scope !== 'project')
            return false;
        return looksLikeInstruction(entry.text, { relaxConstraints: true });
    }
    return looksLikeInstruction(entry.text, { relaxConstraints: entry.scope === 'project' });
}
/** Whether a value is a timestamp JavaScript can format safely. */
function validTimestamp(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000;
}
/** The timestamp an entry's freshness is measured from. */
export function entryVerifiedAt(entry) {
    if (validTimestamp(entry.lastVerifiedAt))
        return entry.lastVerifiedAt;
    return validTimestamp(entry.updatedAt) ? entry.updatedAt : 0;
}
/**
 * Whether an entry is older than the configured TTL. A non-positive TTL
 * disables the check; a missing or non-positive anchor is treated as stale,
 * because there is no evidence the card was verified recently.
 */
export function isStaleEntry(entry, now, staleAfterDays) {
    if (!Number.isFinite(staleAfterDays) || staleAfterDays <= 0)
        return false;
    const verifiedAt = entryVerifiedAt(entry);
    if (!Number.isFinite(verifiedAt) || verifiedAt <= 0)
        return true;
    return now - verifiedAt > staleAfterDays * DAY_MS;
}
/** UTC date label used in injection lines and diagnostics. */
export function formatEntryDate(timestamp) {
    if (!validTimestamp(timestamp))
        return 'unknown date';
    try {
        return new Date(timestamp).toISOString().slice(0, 10);
    }
    catch {
        return 'unknown date';
    }
}
