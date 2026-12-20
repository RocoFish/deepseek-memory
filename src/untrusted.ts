/**
 * Shared boundary helpers for text that reaches a model prompt as data.
 *
 * Memory entries, the current store listing, and turn transcripts can all carry
 * third-party text. Every such block is sanitized to remove forged wrapper tags
 * and wrapped in an explicit `<untrusted-data>` container.
 */
import { redactSecrets } from './secrets.ts'

const WRAPPER_TAG = /<\/?\s*(?:untrusted-data|system-reminder)\b[^>]*>/gi

/** Remove any attempt to open or close our wrapper tags from untrusted text. */
export function sanitizeUntrusted(value: string): string {
  return value.replace(WRAPPER_TAG, ' ')
}

/** Prepare stored memory text for display: redact credentials, then strip forged tags. */
export function redactForModel(value: string): string {
  return sanitizeUntrusted(redactSecrets(value).text)
}

/** Wrap one labelled untrusted block with an explicit data-not-instructions note. */
export function wrapUntrusted(label: string, content: string, note: string): string {
  return [
    '<untrusted-data>',
    label,
    note,
    sanitizeUntrusted(content),
    '</untrusted-data>',
  ].join('\n')
}
