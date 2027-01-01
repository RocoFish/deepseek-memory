/** Per-kind counts of masked secrets. */
export type SecretReport = readonly {
    label: string;
    count: number;
}[];
/** Mask credential-shaped substrings in one text, counting per kind. */
export declare function redactSecrets(text: string): {
    text: string;
    report: SecretReport;
};
/** Whether one text contains a credential-shaped substring. */
export declare function containsSecret(text: string): boolean;
/** Label of the first credential shape found, for a teaching error message. */
export declare function firstSecretKind(text: string): string | undefined;
/** Every string field of a memory card that could carry a credential. */
export interface SecretScanFields {
    readonly id?: string;
    readonly subject?: string;
    readonly key?: string;
    readonly text?: string;
    readonly tags?: readonly string[];
    readonly supersedes?: readonly string[];
    readonly sourceSession?: string;
}
/**
 * Find the first credential-shaped value among every string field of a card.
 *
 * Scanning only `text` leaves subject, key, tags, supersedes ids, sourceSession,
 * and id as plaintext channels into the store file and local exports.
 */
export declare function firstSecretField(entry: SecretScanFields): {
    field: string;
    label: string;
} | undefined;
