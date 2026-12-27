# DESIGN.md — Why deepseek-memory stores what it stores

This document records the load-bearing design decisions behind the memory model
and the reasoning for each. It is written for users deciding whether to trust
the plugin with their habits, and for contributors deciding what belongs in it.
For implementation constraints (Cordis wiring, packaging, turn boundaries), see
[README.md](README.md) § Design notes.

## 1. Facts, not transcripts

**Decision:** the plugin never persists raw conversation logs. The store holds
only short, distilled facts, and the effective cards from that small store are
considered for injection into every request — subject to the injection budget:
a single overlong row is truncated with `…[truncated]` rather than emptying its
tier, other entries that do not fit are omitted with a pointer to `memory_search`,
`memory_status` reports truncated and over-budget counts, and the ceilings in §4
are what keep overflow from being the normal case.

**Why:** a transcript is the highest-noise, highest-cost data a memory system
can hold. It contains secrets typed once and never relevant again, one-off
context, and thousands of tokens of reasoning nobody re-reads. A memory built on
transcripts degrades into a junk drawer within weeks, and every retrieval call
adds latency and a ranking step that can silently drop the one fact that
mattered. A bounded store of facts has none of these failure modes: injection is
a constant, predictable cost, and nothing is ranked because everything
relevant is present by construction.

## 2. Automatic writes, biased toward under-triggering

**Decision:** two write paths exist. Explicit memory tools (`memory_add`,
`memory_update`, `memory_delete`, usually called by the model on the user's
behalf) and the after-turn consolidator (automatic). The consolidator's gate is
a local, deterministic scan, and it is deliberately biased toward
**under**-triggering rather than keyword breadth: it recognizes explicit recall
requests, corrections, preferences, identity/profile facts, durable tool or
language use, project/team conventions, and standing decisions, while excluding
transient task actions and generic technical keywords. There is deliberately
**no per-turn user-confirmation step**. Writes are tagged with provenance: main-model writes are
`assistant` / `high` / `assistant`, consolidator writes are `medium` /
`assistant`, and only an explicit `memory_arbitrate` ruling grants
`user-confirmed` / `user`. Rewriting text through `memory_update` resets that
trust rather than inheriting it.

**Why:** the failure modes are asymmetric. A missed consolidation costs the user
one repeated sentence, and is usually repaired by the next related turn. An
eager consolidator starts inventing memories, and a wrong memory poisons every
future session that reads it. As for confirmation: the plugin exists to remove
the "approve this fact about yourself" interruption, so the defense against bad
writes is the gate plus visible, deletable entries and explicit provenance — not
a dialog box on every turn. Explicit arbitration remains available when a human
does want to confirm a value.

## 3. Plain files, deliberately

**Decision:** each tier is a single readable JSON file, hand-editable and
diffable in git. Every effective mutation keeps the previous revision under
`history/` (per tier, capped at 20 files / 5 MiB). Writes compare both the disk
revision and a SHA-256 fingerprint of the exact loaded bytes; a hand edit,
deletion, or external creation is refused with `MEMORY_STORE_CONFLICT` instead
of being overwritten.

**Why:** trust comes from inspectability. If a user cannot `cat` their own
memory, they cannot verify what the AI knows about them. Plain files are
git-versionable, survive uninstall, and make auditing a habit rather than a
feature request. JSON rather than a database is the same choice again: the file
*is* the interface. Hand-editability only works if the plugin treats external
edits as real changes rather than silently clobbering them on the next write.

## 4. Hard limits everywhere

**Decision:** entry count (per tier), entry size, tag count/length, id length,
`supersedes` count/entry length, `sourceSession` length, injected characters per
request, changes per consolidation run (8), history backups (20 files / 5 MiB
per tier), store file size (1 MiB), and consolidation wall-clock are all
hard-ceilinged. Resource-shaped config options are clamped to these ceilings.
Every write path self-validates before landing, and the loader can open an
over-capacity file in recovery mode: updates and deletions can commit, while
additions and reactivations are refused until the live count is back within the
ceiling. Lowering `maxEntries` therefore never bricks a tier.

**Why:** an unbounded memory store is a denial-of-service against the user's
own context window. Limits are fail-safe: a store that hits its ceiling
degrades to "no new memory", which is the status quo ante — not a crash, and
not silent truncation.

## 5. The store is untrusted input

**Decision:** memory content is parsed defensively at load time, injected inside
`<untrusted-data>` boundaries, and wrapped with a "data, not instructions"
header. The same wrapping covers the store listing and transcript in both
consolidation paths and the memory-reading tool results (`memory_list`,
`memory_search`, `memory_conflicts`, restore previews, and update echoes).
Malformed entries and out-of-bounds stores are refused at load, never silently
dropped or truncated; cards that violate their tier's scope are excluded from
injection and refused by snapshot restore. Restored cards are capped at `high`
confidence and marked `import`, so a snapshot cannot forge user confirmation.
Cross-machine content enters through `memory_import` and remains in the
non-injectable `imported` staging scope until explicitly confirmed. Destructive
operations require the user to reply with a one-time random confirmation code
(the first call shows each target id and a redacted text excerpt; the code is
bound to the session and target set and expires in 10 minutes) when
`requireConfirmation` is enabled. Credential-shaped text is refused on add,
update, and restore; credentials already present in a legacy or hand-edited file
are masked in prompts and tool output without modifying the file. Export keeps
independent redaction as a second defence. Wrapper tags are stripped from entry text at write time and from
transcripts before wrapping, so neither can forge a closing tag. Export writes
are confined to the export root, refuse symlinks and existing files, and
exclude personal memory by default. Injected lines also show the write date for
`consolidator`/`import` entries; entries older than their tier TTL (user
`staleAfterDays` default 365 days, project `projectStaleAfterDays` default 90
days) are marked `STALE` and lose one confidence notch in conflict resolution;
non-user-confirmed entries that read like directives are marked
`INSTRUCTION-LIKE` and demoted the same way. Project entries only match strong
directives or behavior overrides, not ordinary constraint words (must, never,
always). These are caution labels and ordering changes only — no entry is
deleted or rewritten. Confirmation requires the user to reply with a one-time
random code bound to the session and target set, alongside a redacted text
excerpt; the predictable card id alone is no longer sufficient.

**Why:** memory text flows into the system prompt of every future session. A
corrupted or hostile entry is not a data bug — it is a prompt-injection vector.
The parser therefore treats the store with the same suspicion as network input,
and correctness here is held by tests, not convention.

## 6. The writer is the most restricted component

**Decision:** when a narrowable child provider is available, the consolidator
runs as a child agent whose only tools are `memory_*`; everything else is
removed from its prompt and refused at execution. When no child can run, the
failure-closed fallback is a direct model request with no tools at all, returning
a validated JSON change set. DSH 0.4 removed structured subagent output, so the
child's receipt rides in its final assistant text as a JSON object; it is still
checked against actual store revisions, not trusted.

**Why:** anyone who can steer a conversation has a channel into the store,
because recording what was said is the consolidator's job. The design therefore
makes the writer incapable of acting on what it reads: it can remember a
conversation about running `rm -rf`, but it cannot run it, read files to
"verify" it, or fetch anything.

---

*These are argued positions, not defaults. If you disagree with one, open an
issue — that is what this file is for.*
