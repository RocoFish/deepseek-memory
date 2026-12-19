/** Remove any attempt to open or close our wrapper tags from untrusted text. */
export declare function sanitizeUntrusted(value: string): string;
/** Wrap one labelled untrusted block with an explicit data-not-instructions note. */
export declare function wrapUntrusted(label: string, content: string, note: string): string;
