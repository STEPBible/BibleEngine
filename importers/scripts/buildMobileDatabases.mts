/**
 * Builds the SQLite databases bundled by the STEP Bible mobile app: one database per Bible
 * version plus a shared lexicon database.
 *
 * Usage (from the importers directory, after `yarn buildAll`):
 *   node scripts/buildMobileDatabases.mts [--v11n <file> ...] <swordZipDir> <outputDir> [targets...]
 *
 * `swordZipDir` holds zipped SWORD modules (`<name>.zip` containing `mods.d/<name>.conf` and the
 * module's data directory). With no targets, every database is built.
 *
 * `--v11n` registers a versification in JSword's JSON format for modules that use one the
 * importer doesn't ship. The `esv` target needs STEP's ESV_th versification, which a STEP
 * install keeps at `<JSword data dir>/step/versification/ESV_th.json`.
 *
 * Runs directly on Node 24+ (or 22.18+): Node strips the TypeScript types, and its built-in SQLite
 * means no native addon has to be compiled.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Kysely, ParseJSONResultsPlugin, SqliteDialect, sql } from 'kysely';
import {
    BeDatabaseCreator,
    StepLexiconImporter,
    SwordImporter,
    V11nImporter,
    VerseScheme,
} from '../lib/index.js';
import { enBookMetadata, esBookMetdata, zhsBookMetadata } from '../lib/metadata/index.js';

const args = process.argv.slice(2);
const positional: string[] = [];
for (let index = 0; index < args.length; index++) {
    if (args[index] === '--v11n') {
        const { name, versification } = VerseScheme.parseJswordVersification(
            readFileSync(args[++index]!, 'utf8')
        );
        VerseScheme.registerVersification(name, versification);
        console.log(`registered versification ${name}`);
    } else {
        positional.push(args[index]!);
    }
}
const [swordZipDir, outputDir, ...requestedTargets] = positional;
if (!swordZipDir || !outputDir) {
    console.error(
        'usage: buildMobileDatabases.mts [--v11n <file> ...] <swordZipDir> <outputDir> [targets...]'
    );
    process.exit(1);
}

type Target = {
    filename: string;
    configure: (creator: BeDatabaseCreator) => void;
};

const bibleTarget = (
    module: string,
    filename: string,
    bookMeta: typeof enBookMetadata,
    versionMeta: Record<string, unknown>,
    extra: Record<string, unknown> = {}
): Target => ({
    filename,
    configure: (creator) => {
        creator.addImporter(SwordImporter, {
            sourcePath: join(resolve(swordZipDir), `${module}.zip`),
            bookMeta,
            versionMeta: { isPlaintext: false, hasStrongs: true, ...versionMeta },
            // SWORD modules usually mark paragraphs with milestones rather than containers.
            autoGenMissingParagraphs: true,
            ...extra,
        });
        creator.addImporter(V11nImporter);
    },
});

const TARGETS: Record<string, Target> = {
    kjv: bibleTarget('kjv', 'kjv_v3.db', enBookMetadata, {
        uid: 'KJV',
        abbreviation: 'KJV',
        title: 'King James Version',
        language: 'en',
    }),
    // STEP's ESV module (ESV_th); needs `--v11n` with STEP's ESV_th versification. The ESV is
    // licensed to STEPBible: fine for local testing, check the licence before shipping it.
    esv: bibleTarget(
        'esv_th',
        'esv_v3.db',
        enBookMetadata,
        { uid: 'ESV', abbreviation: 'ESV', title: 'English Standard Version', language: 'en' }
    ),
    chiuns: bibleTarget('chiuns', 'cuvs_v3.db', zhsBookMetadata, {
        uid: '和合本 (简)',
        abbreviation: '和合本 (简)',
        title: '和合本 (简体字)',
        language: 'zh-Hans',
    }),
    // eBible.org's public-domain module (https://eBible.org/sword/zip/spaRV1909eb.zip). CrossWire's
    // SpaRV1909 is enciphered, which the SWORD importer can't read.
    sparv1909: bibleTarget('spaRV1909eb', 'spaRV1909_v3.db', esBookMetdata, {
        uid: 'RV1909',
        abbreviation: 'RV1909',
        title: 'Reina-Valera 1909',
        language: 'es',
    }),
    lexicon: {
        filename: 'lexicons_v2.db',
        configure: (creator) => creator.addImporter(StepLexiconImporter),
    },
};

// Adapt Node's synchronous SQLite API to the interface Kysely's SqliteDialect expects.
function openDb(path: string) {
    const sqlite = new DatabaseSync(path);
    const db = new Kysely<any>({
        plugins: [new ParseJSONResultsPlugin()],
        dialect: new SqliteDialect({
            database: {
                close: () => sqlite.close(),
                prepare(query: string) {
                    const statement = sqlite.prepare(query);
                    return {
                        reader: statement.columns().length > 0,
                        all: (parameters: any[]) => statement.all(...parameters),
                        run: (parameters: any[]) => {
                            const { changes, lastInsertRowid } = statement.run(...parameters);
                            return { changes, lastInsertRowid };
                        },
                        iterate: (parameters: any[]) => statement.iterate(...parameters),
                    };
                },
            } as any,
        }),
    });
    return { db, sqlite };
}

async function build(name: string, target: Target) {
    const path = join(resolve(outputDir), target.filename);
    rmSync(path, { force: true });
    const { db, sqlite } = openDb(path);
    // Bulk import: journaling and fsync only slow this one-off build down.
    sqlite.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    console.time(name);
    // `fts` fills the bible_search FTS5 index that `BibleEngine.search` queries offline.
    const creator = new BeDatabaseCreator(db, { dbType: 'sqlite', fts: name !== 'lexicon' });
    target.configure(creator);
    await creator.createDatabase();
    // Ship a compact file with a rollback journal the app can open read/write.
    await sql`PRAGMA journal_mode = DELETE`.execute(db);
    await sql`VACUUM`.execute(db);
    await db.destroy();
    console.timeEnd(name);
    console.log(`wrote ${path}`);
}

mkdirSync(outputDir, { recursive: true });
const names = requestedTargets.length
    ? requestedTargets
    : Object.keys(TARGETS).filter((name) => name !== 'esv' || VerseScheme.hasVersification('esv_th'));
for (const name of names) {
    const target = TARGETS[name];
    if (!target) throw new Error(`unknown target "${name}"; known: ${Object.keys(TARGETS)}`);
    await build(name, target);
}
