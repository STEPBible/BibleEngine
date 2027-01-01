import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Kysely, Migrator, ParseJSONResultsPlugin, SqliteDialect } from 'kysely';
import { beMigrationProvider } from '@bible-engine/db-schema';
import { BibleEngine, generatePhraseId } from '@bible-engine/core';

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

const versionInput = { uid: 'SYN', title: 'Synthetic version', language: 'en', chapterVerseSeparator: ':', hasStrongs: true };
const bookInput = { osisId: 'Gen', abbreviation: 'Gen', title: 'Genesis', number: 1, type: 'ot' };

const createEngine = async () => {
    const db = createTestDb();
    const migration = await new Migrator({ db, provider: beMigrationProvider }).migrateToLatest();
    assert.ifError(migration.error);
    return { db, engine: new BibleEngine(db, { dbType: 'sqlite', fts: true }) };
};

// one phrase per word; a Strong's number keeps the importer from merging them
const words = (verse, count, subverse = 1) =>
    Array.from({ length: count }, (_, index) => ({
        type: 'phrase',
        content: `v${verse}s${subverse}w${index + 1}`,
        strongs: ['G1'],
        versionChapterNum: 1,
        versionVerseNum: verse,
        versionSubverseNum: subverse,
    }));

const collectPhrases = (contents) =>
    contents.flatMap((item) => (item.contents ? collectPhrases(item.contents) : [item]));

test('a verse with more phrases than fit in a subverse keeps its text, order and notes', { timeout: 10000 }, async () => {
    const source = await createEngine();
    const copy = await createEngine();
    try {
        const input = [...words(1, 2), ...words(2, 99), ...words(3, 250), ...words(4, 2)];
        const expected = input.map((phrase) => phrase.content);
        const noted = input.find((phrase) => phrase.content === 'v3s1w150');
        noted.notes = [{ key: '1', content: { type: 'root', contents: [{ type: 'phrase', content: 'A note' }] } }];
        const version = await source.engine.addVersion({ ...versionInput });
        await source.engine.addBookWithContent(version, {
            book: { ...bookInput },
            contents: [
                { type: 'group', groupType: 'paragraph', contents: input.slice(0, 201) },
                { type: 'group', groupType: 'paragraph', contents: input.slice(201) },
            ],
        });

        const assertReads = async ({ db, engine }) => {
            const rows = await db.selectFrom('bible_phrase').selectAll().orderBy('id').execute();
            assert.deepEqual(rows.map((row) => row.content), expected);
            assert.ok(rows.every((row) => Math.floor(row.id / 1e13) === 1));
            const subverses = (verse) => [
                ...new Set(
                    rows
                        .filter((row) => row.versionVerseNum === verse)
                        .map((row) => Math.floor(row.id / 1e5) % 100)
                ),
            ];
            assert.deepEqual([1, 2, 3, 4].map(subverses), [[1], [1], [1, 2, 3], [1]]);

            const range = { versionUid: 'SYN', bookOsisId: 'Gen', versionChapterNum: 1 };
            const chapter = await engine.getFullDataForReferenceRange({ ...range }, true);
            assert.equal(chapter.content.contents.length, 2);
            const read = collectPhrases(chapter.content.contents);
            assert.deepEqual(read.map((phrase) => phrase.content), expected);
            assert.deepEqual(
                read.filter((phrase) => phrase.notes?.length).map((phrase) => phrase.content),
                ['v3s1w150']
            );
            // the continuation must not look like the start of another verse
            const verseStarts = (item) => [
                ...(item.numbering?.versionVerseIsStarting ? [item.numbering.versionVerseIsStarting] : []),
                ...(item.contents ?? []).flatMap(verseStarts),
            ];
            assert.deepEqual(chapter.content.contents.flatMap(verseStarts), [1, 2, 3, 4]);

            const verse = await engine.getFullDataForReferenceRange({ ...range, versionVerseNum: 3 }, true);
            assert.deepEqual(
                collectPhrases(verse.content.contents).map((phrase) => phrase.content),
                expected.filter((content) => content.startsWith('v3'))
            );
            const found = await engine.search({ versionUid: 'SYN', query: 'v3s1w250' });
            assert.deepEqual(found.map((result) => [result.versionChapter, result.versionVerse]), [[1, 3]]);
        };
        await assertReads(source);

        // exported data has normalized numbers and is imported with them
        const exported = await source.engine.getVersionFullData('SYN');
        const copyVersion = await copy.engine.addVersion(exported.version);
        for (const book of exported.bookData)
            await copy.engine.addBookWithContent(copyVersion, book);
        await assertReads(copy);
    } finally {
        await source.db.destroy();
        await copy.db.destroy();
    }
});

test('a long verse fails the import instead of overwriting a subverse of the source', { timeout: 10000 }, async () => {
    const { db, engine } = await createEngine();
    try {
        const version = await engine.addVersion({ ...versionInput });
        await assert.rejects(
            engine.addBookWithContent(version, {
                book: { ...bookInput },
                contents: [
                    { type: 'group', groupType: 'paragraph', contents: [...words(1, 100), ...words(1, 2, 2)] },
                ],
            }),
            /duplicate reference/
        );
    } finally {
        await db.destroy();
    }
});

test('a phrase number that does not fit is refused, not written into the other digits', () => {
    const reference = { isNormalized: true, bookOsisId: 'Exod', versionId: 1, normalizedChapterNum: 3, normalizedVerseNum: 1, normalizedSubverseNum: 1 };
    assert.equal(generatePhraseId({ ...reference, phraseNum: 99 }), 20030010100199);
    assert.throws(() => generatePhraseId({ ...reference, phraseNum: 100 }), /phrase number 100/);
});

test('an apocryphal book that lacks its first chapters is read whole, with its titles', async () => {
    const db = createTestDb();
    try {
        const migration = await new Migrator({ db, provider: beMigrationProvider }).migrateToLatest();
        assert.ifError(migration.error);
        const engine = new BibleEngine(db, { dbType: 'sqlite' });
        const version = await engine.addVersion({ ...versionInput, dataLocation: 'db' });
        const phrase = (content, chapter, verse, subverse = 1) => ({
            type: 'phrase',
            content,
            versionChapterNum: chapter,
            versionVerseNum: verse,
            versionSubverseNum: subverse,
        });
        await engine.addBookWithContent(version, {
            book: { osisId: 'AddEsth', abbreviation: 'AddEsth', title: 'Esther (Greek)', number: 1, type: 'ot' },
            contents: [
                {
                    type: 'group',
                    groupType: 'paragraph',
                    contents: [
                        phrase('Then Mardocheus said.', 10, 4),
                        phrase('For I remember.', 10, 5),
                        phrase('A title.', 11, 1, 0),
                        phrase('In the fourth year.', 11, 1),
                        phrase('In the second year.', 11, 2),
                    ],
                },
            ],
        });
        const book = await db.selectFrom('bible_book').selectAll().executeTakeFirst();
        assert.equal(book.chaptersCount, '0,0,0,0,0,0,0,0,0,5,2');

        const read = async (versionChapterNum) => {
            const { content, contextRanges } = await engine.getFullDataForReferenceRange(
                { versionUid: 'SYN', bookOsisId: 'AddEsth', versionChapterNum },
                true
            );
            const flat = (items) => items.flatMap((item) => (item.contents ? flat(item.contents) : [item.content]));
            return [flat(content.contents), contextRanges.versionChapter.nextRange?.versionChapterNum];
        };
        assert.deepEqual(await read(10), [['Then Mardocheus said.', 'For I remember.'], 11]);
        assert.deepEqual(await read(11), [['A title.', 'In the fourth year.', 'In the second year.'], undefined]);
    } finally {
        await db.destroy();
    }
});
