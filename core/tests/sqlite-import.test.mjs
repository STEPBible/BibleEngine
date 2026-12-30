import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Kysely, Migrator, ParseJSONResultsPlugin, SqliteDialect } from 'kysely';
import { beMigrationProvider } from '@bible-engine/db-schema';
import { BibleEngine } from '@bible-engine/core';

// Adapt Node's built-in SQLite API to Kysely's synchronous SQLite interface: like the dialects
// apps use, it has a single connection, so a query outside a running transaction waits for it.
function createTestDb() {
    const sqlite = new DatabaseSync(':memory:');
    return new Kysely({
        plugins: [new ParseJSONResultsPlugin()],
        dialect: new SqliteDialect({
            database: {
                close: () => sqlite.close(),
                prepare(sql) {
                    const statement = sqlite.prepare(sql);
                    return {
                        reader: statement.columns().length > 0,
                        all: (parameters) => statement.all(...parameters),
                        run: (parameters) => statement.run(...parameters),
                        iterate: (parameters) => statement.iterate(...parameters),
                    };
                },
            },
        }),
    });
}

const phrases = [
    ['In the beginning God created the heaven and the earth.', 1],
    ['And the earth was without form, and void.', 2],
].map(([content, verse]) => ({
    type: 'phrase',
    content,
    versionChapterNum: 1,
    versionVerseNum: verse,
    versionSubverseNum: 1,
}));

// Imports the way a caller without special setup does: no `dataLocation` on the version and no
// outer transaction, with the full-text index enabled.
test('a SQLite import adds the version, imports the book and fills the search index', { timeout: 10000 }, async () => {
    const db = createTestDb();
    try {
        const migration = await new Migrator({ db, provider: beMigrationProvider }).migrateToLatest();
        assert.ifError(migration.error);
        const engine = new BibleEngine(db, { dbType: 'sqlite', fts: true });

        const version = await engine.addVersion({
            uid: 'SYN',
            title: 'Synthetic version',
            language: 'en',
            chapterVerseSeparator: ':',
        });
        const stored = await db.selectFrom('bible_version').selectAll().executeTakeFirst();
        assert.equal(stored.dataLocation, 'db');

        await engine.addBookWithContent(version, {
            book: { osisId: 'Gen', abbreviation: 'Gen', title: 'Genesis', number: 1, type: 'ot' },
            contents: [{ type: 'group', groupType: 'paragraph', contents: phrases }],
        });

        const results = await engine.search({ versionUid: 'SYN', query: 'void' });
        assert.deepEqual(
            results.map((result) => [result.versionChapter, result.versionVerse]),
            [[1, 2]]
        );
    } finally {
        await db.destroy();
    }
});
