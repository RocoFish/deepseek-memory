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
