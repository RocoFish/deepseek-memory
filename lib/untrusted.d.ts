/** Remove any attempt to open or close our wrapper tags from untrusted text. */
export declare function sanitizeUntrusted(value: string): string;
/** Prepare stored memory text for display: redact credentials, then strip forged tags. */
export declare function redactForModel(value: string): string;
/** Wrap one labelled untrusted block with an explicit data-not-instructions note. */
export declare function wrapUntrusted(label: string, content: string, note: string): string;
