# Architecture and local verification

| Package | Responsibility |
| --- | --- |
| `db-schema` | Kysely schema types and migration provider (MySQL/SQLite) |
| `core` | Database access, verse normalization, references, document models |
| `importers` | OSIS, USX, SWORD and other source adapters; database/file creation |
| `server` | Koa API and generated client contract |
| `client` | Database/server access and remote fallback |

The root package is private. The five workspaces are released together. Database
construction uses Kysely; do not reintroduce TypeORM connection options or entities.
Preserve verse IDs, versification rules, document ordering, and existing database
contracts. Review both MySQL and SQLite paths before changing database behavior.
Do not regenerate `db-schema/generated/db.d.ts` from an unknown database.

Use Node.js 22+ and Yarn 1.22.x. `yarn install --frozen-lockfile` installs dependencies.
`yarn buildAll` builds schema, core, importers, regenerates `client/src/Bible.api.ts`
from server controllers, then builds server and client. Edit the generator or API
contract, not the generated client. `lib/` is generated and ignored.

Packages ship ESM. Relative imports include `.js`; JSON module imports require the
JSON import attribute. Verify package entry points in plain Node, not only through
TypeScript or a development loader. Package `files` allowlists limit npm contents.

The legacy Jest 24 / ts-jest 24 suite predates the ESM migration and currently fails
at config loading (`module is not defined`). Do not present it as a green suite.
New focused regressions can use Node's built-in test runner against compiled output;
record their commands and build dependencies. `yarn test:references` builds the
required packages and runs the automatic-reference regressions. Modernizing the legacy suite is a
separate effort. The existing CircleCI Node 14 configuration is also historical,
not evidence of compatibility with current dependencies.

`yarn test:cross-references` builds the schema, core, and importers and tests database
range round-trips, finalization, full output, and offline JSON export. It uses an
isolated in-memory SQLite database with the shipped migrations and Node
`node:sqlite` (Node 22.16+ or 24+); no external database is required.

`yarn test:sword-osis` builds the same packages and tests the SWORD reader against a
synthetic zText module generated in the test (block decompression, chapters that span
blocks, chapter intros,
32-bit index values, JSword-format and unknown versifications) plus OSIS parser
structure: empty `<w>`/`<hi/>`, milestone lines and paragraph nesting.
`yarn test:sqlite-import` imports a book into in-memory SQLite the way a caller without
special setup does (no `dataLocation`, no outer transaction, `fts` on) and searches it.
`yarn test:node` builds once and runs every Node test above.

Cross-reference version endpoints must survive database reads even when
`normalizedRefIdEnd` is null: finalization needs the complete version range to
calculate normalized endpoints. For existing affected databases whose version
endpoints remain stored, rerunning `finalizeVersion(versionId)` with the fixed core
can restore normalized endpoints; regenerate offline exports afterward. An upgrade
alone does not rewrite rows or existing exports. Run repairs only with explicit
authorization for the target database.
