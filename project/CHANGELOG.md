# Project changelog

## Unreleased

- Add `thgnt` and `thot` targets (Greek New Testament, Hebrew Old Testament) to
  `buildMobileDatabases.mts`, built from OSIS source. Verified verse for verse against it.
- Add the opt-in `joinAdjacentWords` importer option: `<w>` elements with no whitespace between
  them (Hebrew prefixes) get `skipSpace`.
- OSIS parsing: keep every note on a phrase (a later one replaced the earlier), and set Greek
  ano teleia and question mark against the preceding word.
- Verses of 100 or more phrases are imported correctly. Phrase ids have two digits for the phrase
  number, so the phrases after the 99th got ids in another book and were missing when the verse was
  read. They now continue in the next normalized subverse; version numbers and the id format stay the
  same, so released readers can use the databases. `generatePhraseId` throws for a number that doesn't
  fit. Databases with such verses need to be built again.
- OSIS parsing, for STEP's Biblica and ULB modules, which use an empty `<p/>` as a paragraph break:
  - Generate a missing paragraph before emphasis, divine names, translation changes and foreign
    words open, not from their first text, inside them.
  - Keep a parallel title that is no readable reference ("Psalms 1–41", or a book name in a
    language the parser doesn't know) as the section's subtitle, and ignore punctuation around
    `<reference>` elements, instead of failing.
  - Keep a note in its own verse when it opens the verse or is all there is of it. It failed the
    import, or was silently attached to the previous verse. Such a note gets an empty phrase.
  - Of 216 local modules, 199 now import instead of 46, with no text missing from the verses compared.
- Apocryphal books:
  - Import Greek Esther (`EsthGr`, `AddEsth`) as `AddEsth` and the additional Psalm (`AddPs`) as
    `Ps151`, also in references. The reference parser rejected these ids, which failed the import.
  - Recognize references to and within apocryphal books in versions that have them.
  - Their chapters can be read: `getFullDataForReferenceRange` failed for all of them, as there are no
    normalized chapters for these books. This needs a release of `core`; 2.0.3 can't open them.
  - Add the missing `PrMan` to `AP_BOOKS`. Ids of it and the three books after it led to an error.
- Read a SWORD module with the versification file it brings along (`step/versification/*.json`), for
  that module only. Registering it is no longer needed. STEP's KJVA has its own book order under a
  standard name, so its apocryphal books would have been imported with each other's text.
- `chaptersCount` is stored by chapter number. In a book that lacks chapters, later ones were read up
  to the verse count of another chapter.
- Reading a chapter includes a canonical title before its first verse without a v11n rule for it.
- SWORD: read lists that cross verses, and verses that share one entry (e.g. 15-16). OSIS parsing: a
  subtitle inside of a canonical title is part of its text.
- OSIS parsing of cross references and line breaks:
  - Cross references that open a verse stay in it. They failed the import, or were silently attached
    to the previous verse.
  - A second cross reference note on a phrase, or parallel title on a section, adds its references
    instead of replacing the first ones. Parallels in a book without sections start one, untitled.
  - Formatted words in a cross reference note were added to the Bible text, and the references after
    them dropped. Only the references of such a note are kept.
  - Ignore a line break that has no text before it on its line, instead of failing.
- OSIS parsing: a title outside of the source's section elements, like the speakers in Song of Songs,
  starts its own section: a subsection if there is a section before it. It failed the import when there
  was none, and was added to the title of that section otherwise ("Others He" in the ESV). Highlighting
  in a section title no longer leaves an empty group in the text.
- SQLite imports from SWORD modules work end to end: load jszip in ESM, inflate whole
  compressed blocks, default a version's `dataLocation`, read v11n rules through the
  import transaction (it deadlocked on single-connection SQLite), and fill the FTS
  search index without `executeSqlSetOverride`.
- Keep the chapter's part of each SWORD chapter intro, so headings and line groups that open
  before verse 1 survive. Book-level content before the chapter start is left out (book titles
  come from metadata), and chapter labels stay opt-in.
- OSIS parsing: drop strongs of empty `<w>` elements, ignore empty `<hi/>`, open generated
  paragraphs before milestone lines, and add a new paragraph next to the one it closes
  instead of inside it.
- Reject unknown versifications instead of reading them as KJV, and allow registering
  custom ones, including JSword's JSON format (`VerseScheme` is exported).
- Read 32-bit SWORD index values correctly (the highest byte was scaled by 2^20).
- Read each SWORD verse from its own compressed block. Verses were read from the block of the
  chapter's first verse, which truncated or replaced text where a chapter continues in the
  next block or its first verse is empty.
- Add `importers/scripts/buildMobileDatabases.mts`. Verified by importing 15 local SWORD
  modules: 9 (KJV, ChiUn, ChiUns, ESV_th, OSHB, THOT, SBLG_th and both ABP modules) match their
  source verse for verse and every chapter loads; the other 6 fail identically with or without
  these changes (single-testament modules, parser gaps, modules that need a key).
- Add `yarn test:sword-osis`, `yarn test:sqlite-import` and `yarn test:node`; the SWORD
  suite generates a synthetic module, so no licensed data is needed.

## 2.0.3 — 2026-11-18

- Preserve version-numbered cross-reference endpoints before normalization, so
  finalization, full output, and offline export retain complete ranges and labels.
- Add synthetic SQLite integration coverage for phrase and section references,
  same-chapter and cross-chapter ranges, chapter-only ranges, and single verses.

## 2.0.2 — 2026-11-18

- Preserve resolved single-chapter verses and verse ranges when generating links;
  chapter-only references stay chapter-only. Keep ambiguous sequence parsing unchanged.
- Resolve overlapping custom and built-in book aliases by actual matched length,
  retaining registration priority for equal spans and existing language boundaries.
- Replace the accidental wildcard suffix with a literal optional period and an
  explicit letter/combining-mark compatibility fallback; chapter digits stay intact.
- Expand reference regressions for OSIS/USX notes, custom prefix/suffix collisions,
  compact references, metadata overrides, Unicode suffixes, and repeated parsing.
- Document the corpus-comparison workflow and the isolated BCV matcher integration.

## 2.0.1 — 2026-11-16

- Fixed numbered custom book alias precedence in automatic note references.
  Eight regression tests pass, including OSIS mixed-format notes; the original
  reported source verse was verified read-only without retaining its content.
- Verified the full build, package file lists, and all five ESM entry points.
  The same eight regressions pass against packed artifacts in an isolated install.
- Added `yarn test:references` to build and run the focused Node test suite.
- Removed obsolete local import scripts coupled to external checkout paths.
- Added public-repository agent guidance, architecture notes, parser investigation,
  and release workflows. Documented the legacy test/CI limitations.

## 2.0.0 — 2026-11-16

- Promoted the Kysely/ESM refactor to master with synchronized stable package versions.
- Completed native ESM imports, JSON loading, and API client generation.
- Restricted published package contents and replaced obsolete setup instructions.
- Verified the full build and all five package entry points in Node.js.
