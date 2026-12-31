# Literal file and skill edits

**003 · 2026-12-29 · Proposed**

The built-in file editor and the skill library treat replacement text literally. For example, an edit that inserts `[$&]` must leave those four characters on disk. A string passed directly to JavaScript replacement can expand `$&` into the matched text. A callback returns the literal replacement, including any shell or regular expression syntax.

A single edit needs one possible starting position. The text `ana` in `banana` needs more context because the two matches overlap. Explicit `replaceAll` keeps left-to-right, non-overlapping replacement. An empty search has zero matches.

File edits compare LF-normalized text. For CRLF input, a forward cursor maps each matched range to its original offsets. Everything outside those ranges is copied intact. Replacement lines reuse each match's line endings in order. Extra lines repeat its last ending, or use the first ending in the file when the match had none. LF is the fallback. Skill documents keep their existing normalization and serialization rules.

The tool checks UTF-8 before decoding and refuses incomplete Unicode characters in either argument. A valid byte order mark or replacement character is ordinary text. Preview and execution use the same transformation, and tests compare each with independently specified bytes. Every execution rereads the target, including the authorship check for skill revisions. This change does not lock the file between preview and execution or alter permission decisions, whole-file writes or external editor behavior.
