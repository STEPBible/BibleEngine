import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { ModuleIndex, SwordModule, VerseScheme } from '../lib/bible/sword/index.js';

// A tiny versification in JSword's JSON format, with the quirks of real files: `//` comments,
// an empty sentinel book closing each testament, and `//` inside a string that must survive.
const TINY_V11N = `{
    "v11nName": "Tiny", // a synthetic scheme
    "otbooks": [
        { "name": "Genesis // not a comment", "osis": "Gen", "prefAbbrev": "Gen", "chapmax": 3 },
        { "name": "Exodus", "osis": "Exod", "prefAbbrev": "Exo", "chapmax": 1 },
        { "name": "", "osis": "", "prefAbbrev": "", "chapmax": 0 }
    ],
    "ntbooks": [
        { "name": "Matthew", "osis": "Matt", "prefAbbrev": "Mat", "chapmax": 1 },
        { "name": "", "osis": "", "prefAbbrev": "", "chapmax": 0 }
    ],
    "vm": [
        // Genesis
        2, 1, 1,
        // Exodus
        1,
        // Matthew
        1
    ]
}`;

const tiny = VerseScheme.parseJswordVersification(TINY_V11N);
VerseScheme.registerVersification(tiny.name, tiny.versification);

/**
 * Builds a zipped zText module (BlockType=BOOK, CompressType=ZIP) for `v11n`. `books` maps an
 * OSIS book id to `{ chapters: [{ intro, verses: [text, ...], newBlockAt }] }`; each book is one
 * compressed block holding every chapter's intro followed by its verses, as SWORD stores them,
 * unless a chapter's `newBlockAt` names a verse from which the book continues in another block.
 */
async function buildModule(v11n, books, { name = 'Synthetic', confVersification = v11n, ownVersification } = {}) {
    const bookCount = VerseScheme.getBooksInOT(v11n) + VerseScheme.getBooksInNT(v11n);
    const testaments = { ot: { blocks: [], index: [] }, nt: { blocks: [], index: [] } };
    const entry = (block = 0, offset = 0, size = 0) => {
        const record = Buffer.alloc(10);
        record.writeUInt32LE(block, 0);
        record.writeUInt32LE(offset, 4);
        record.writeUInt16LE(size, 8);
        return record;
    };
    for (const testament of Object.values(testaments)) {
        // module, testament, book and first chapter headings precede the first verse entry
        for (let i = 0; i < 4; i++) testament.index.push(entry());
    }
    for (let b = 0; b < bookCount; b++) {
        const book = VerseScheme.getBook(b, v11n);
        const testament = b < VerseScheme.getBooksInOT(v11n) ? testaments.ot : testaments.nt;
        const content = books[book.abbrev];
        let text = '';
        for (let c = 1; c <= book.maxChapter; c++) {
            const chapter = content?.chapters[c - 1];
            text += chapter?.intro || '';
            const verseCount = VerseScheme.getVersesInChapter(b, c, v11n);
            for (let v = 1; v <= verseCount; v++) {
                const verseText = chapter?.verses[v - 1];
                if (chapter?.newBlockAt === v) {
                    testament.blocks.push(Buffer.from(text));
                    text = '';
                }
                if (verseText) {
                    const bytes = Buffer.byteLength(verseText);
                    testament.index.push(entry(testament.blocks.length, Buffer.byteLength(text), bytes));
                    text += verseText;
                } else testament.index.push(entry());
            }
            testament.index.push(entry()); // the next chapter's heading entry
        }
        testament.index.push(entry()); // the next book's heading entry
        if (content) testament.blocks.push(Buffer.from(text));
    }
    const zip = new JSZip();
    const dataPath = `modules/texts/ztext/${name.toLowerCase()}/`;
    for (const [key, testament] of Object.entries(testaments)) {
        const compressed = testament.blocks.map((block) => deflateSync(block));
        const positions = [];
        let offset = 0;
        compressed.forEach((block, i) => {
            const record = Buffer.alloc(12);
            record.writeUInt32LE(offset, 0);
            record.writeUInt32LE(block.length, 4);
            record.writeUInt32LE(testament.blocks[i].length, 8);
            positions.push(record);
            offset += block.length;
        });
        zip.file(`${dataPath}${key}.bzs`, Buffer.concat(positions));
        zip.file(`${dataPath}${key}.bzv`, Buffer.concat(testament.index));
        zip.file(`${dataPath}${key}.bzz`, Buffer.concat(compressed));
    }
    if (ownVersification)
        zip.file(`step/versification/${confVersification}.json`, ownVersification);
    zip.file(
        `mods.d/${name.toLowerCase()}.conf`,
        [
            `[${name}]`,
            `DataPath=./${dataPath}`,
            'ModDrv=zText',
            'BlockType=BOOK',
            'CompressType=ZIP',
            'SourceType=OSIS',
            'Encoding=UTF-8',
            `Versification=${confVersification}`,
            'Lang=en',
            'Description=Synthetic module',
        ].join('\n')
    );
    return zip.generate({ type: 'nodebuffer' });
}

// Text that deflate can't shrink, so a book's compressed block is larger than the decompressed
// offsets of its early chapters: slicing the block at those offsets truncates the zlib stream.
const incompressible = Array.from({ length: 4000 }, (_, i) => ((i * 7919) % 9973).toString(36)).join(
    ''
);

const books = {
    Gen: {
        chapters: [
            {
                intro:
                    '<div type="book" sID="b1" osisID="Gen"/><title>GENESIS</title>' +
                    '<chapter sID="c1" osisID="Gen.1"/><title>First Heading</title>',
                verses: ['In the beginning.', 'And the earth.'],
            },
            {
                intro:
                    '<chapter sID="c2" osisID="Gen.2"/><title type="chapter">CHAPTER 2.</title>' +
                    '<title>Second Heading</title>',
                verses: ['Thus the heavens.'],
            },
            { verses: [`Late text ${incompressible}`] },
        ],
    },
    Exod: { chapters: [{ intro: '<title>Exodus Heading</title>', verses: ['These are the names.'] }] },
};

test('parseJswordVersification reads books, verse counts and comments', () => {
    const { name, versification } = tiny;
    assert.equal(name, 'Tiny');
    assert.deepEqual(
        versification.ot.map((book) => [book.abbrev, book.maxChapter]),
        [
            ['Gen', 3],
            ['Exod', 1],
        ]
    );
    assert.equal(versification.ot[0].name, 'Genesis // not a comment');
    assert.deepEqual(versification.versesInChapter, [[2, 1, 1], [1], [1]]);
    assert.deepEqual(versification.osisToBookNum, { Gen: 0, Exod: 1, Matt: 2 });
});

test('parseJswordVersification rejects verse counts that do not match the chapters', () => {
    assert.throws(
        () => VerseScheme.parseJswordVersification(TINY_V11N.replace('2, 1, 1,', '2, 1,')),
        /4 chapter verse counts for 5 chapters/
    );
});

test('registered versifications are matched case-insensitively', () => {
    assert.ok(VerseScheme.hasVersification('tiny'));
    assert.ok(VerseScheme.hasVersification('TINY'));
    assert.ok(VerseScheme.hasVersification('KJV'));
    assert.ok(!VerseScheme.hasVersification('Calvin'));
});

test('a module with an unknown versification is rejected instead of read as KJV', async () => {
    const zip = await buildModule('tiny', books, { confVersification: 'Calvin' });
    assert.throws(() => ModuleIndex.fromNodeBuffer(zip), /unknown versification "calvin"/);
});

test('every compressed book block is read whole, wherever its text sits', async () => {
    const module = new SwordModule(ModuleIndex.fromNodeBuffer(await buildModule('tiny', books)));
    const xml = module.getSingleXMLDocumentForVersion();
    for (const text of ['In the beginning.', 'And the earth.', 'Thus the heavens.', 'These are the names.']) {
        assert.ok(xml.includes(text), text);
    }
    assert.ok(xml.includes(incompressible));
});

test("each chapter's own heading is kept, without book-level content, milestones or labels", async () => {
    const module = new SwordModule(ModuleIndex.fromNodeBuffer(await buildModule('tiny', books)));
    const gen = module.getSingleXMLDocumentForBook('Gen');
    assert.match(
        gen,
        /<chapter osisID="Gen\.2"><title>Second Heading<\/title><verse osisID="Gen\.2\.1">/
    );
    assert.match(gen, /<chapter osisID="Gen\.1"><title>First Heading<\/title><verse osisID="Gen\.1\.1">/);
    assert.ok(!gen.includes('GENESIS'), 'book-level heading before the chapter start dropped');
    assert.ok(!gen.includes('CHAPTER 2.'), 'chapter label dropped');
    assert.ok(!/<chapter [^>]*\bsID=/.test(gen), 'module chapter start milestones dropped');
    assert.ok(!/<div [^>]*type="book"[^>]*\bsID=/.test(gen), 'module book start milestone dropped');
    assert.match(module.getSingleXMLDocumentForBook('Exod'), /<title>Exodus Heading<\/title>/);
});

test('a chapter that continues in another compressed block is read whole', async () => {
    const zip = await buildModule('tiny', {
        Gen: {
            chapters: [
                { verses: ['First block.', 'Second block, which is longer.'], newBlockAt: 2 },
                { intro: '<title>Next Heading</title>', verses: ['Next chapter.'] },
            ],
        },
    });
    const gen = new SwordModule(ModuleIndex.fromNodeBuffer(zip)).getSingleXMLDocumentForBook('Gen');
    assert.match(gen, /osisID="Gen\.1\.1">First block\.<\/verse>/);
    assert.match(gen, /osisID="Gen\.1\.2">Second block, which is longer\.<\/verse>/);
    assert.match(gen, /osisID="Gen\.2"><title>Next Heading<\/title><verse osisID="Gen\.2\.1">Next chapter\./);
});

test('empty verses at the edges of a chapter do not displace its text', async () => {
    const zip = await buildModule('tiny', {
        Gen: { chapters: [{ verses: ['Genesis.', undefined] }, { verses: ['Two.'] }] },
        Exod: { chapters: [{ verses: ['Exodus.'] }] },
    });
    const xml = new SwordModule(ModuleIndex.fromNodeBuffer(zip)).getSingleXMLDocumentForBook('Gen');
    assert.match(xml, /<chapter osisID="Gen\.2"><verse osisID="Gen\.2\.1">Two\./);

    // first verse empty, in a book that is not stored in block 0
    const shifted = VerseScheme.parseJswordVersification(
        TINY_V11N.replace('"Tiny"', '"Tiny2"').replace('// Exodus\n        1,', '2,')
    );
    VerseScheme.registerVersification(shifted.name, shifted.versification);
    const second = await buildModule('tiny2', {
        Gen: { chapters: [{ verses: ['Genesis.', 'More.'] }] },
        Exod: { chapters: [{ intro: '<title>Heading</title>', verses: [undefined, 'Verse two.'] }] },
    });
    const exod = new SwordModule(ModuleIndex.fromNodeBuffer(second)).getSingleXMLDocumentForBook('Exod');
    assert.match(exod, /osisID="Exod\.1"><title>Heading<\/title><verse[^>]*><\/verse><verse[^>]*>Verse two\./);
});

test('32-bit values in the module index keep their highest byte', () => {
    const blockIndex = Buffer.alloc(12);
    blockIndex.writeUInt32LE(0x12345678, 0);
    blockIndex.writeUInt32LE(0x01020304, 4);
    blockIndex.writeUInt32LE(0xff000000, 8);
    const [block] = Object.create(ModuleIndex.prototype).getBookPositions(new Uint8Array(blockIndex));
    assert.deepEqual(block, { startPos: 0x12345678, length: 0x01020304, unused: 0xff000000 });
});

test("a module's own versification is used for that module only", async () => {
    // Exodus first, under the name of a registered versification that starts with Genesis
    const exodusFirst = {
        v11nName: 'Tiny',
        otbooks: [
            { name: 'Exodus', osis: 'Exod', chapmax: 1 },
            { name: 'Genesis', osis: 'Gen', chapmax: 3 },
        ],
        ntbooks: [{ name: 'Matthew', osis: 'Matt', chapmax: 1 }],
        vm: [1, 2, 1, 1, 1],
    };
    const { versification } = VerseScheme.parseJswordVersification(JSON.stringify(exodusFirst));
    VerseScheme.registerVersification('exodusfirst', versification);
    const contents = {
        Gen: { chapters: [{ verses: ['Genesis.', 'More.'] }, { verses: ['Two.'] }] },
        Exod: { chapters: [{ verses: ['Exodus.'] }] },
    };
    const own = await buildModule('exodusfirst', contents, {
        confVersification: 'tiny',
        ownVersification: JSON.stringify(exodusFirst),
    });
    const module = new SwordModule(ModuleIndex.fromNodeBuffer(own));
    assert.match(module.getSingleXMLDocumentForBook('Gen'), /osisID="Gen\.1\.1">Genesis\./);
    assert.match(module.getSingleXMLDocumentForBook('Exod'), /osisID="Exod\.1\.1">Exodus\./);

    const other = new SwordModule(ModuleIndex.fromNodeBuffer(await buildModule('tiny', contents)));
    assert.equal(other.config.versification, 'tiny');
    assert.match(other.getSingleXMLDocumentForBook('Gen'), /osisID="Gen\.1\.1">Genesis\./);

    // a name that isn't registered yet needs no registration by the caller
    const unregistered = await buildModule('exodusfirst', contents, {
        confVersification: 'brought',
        ownVersification: JSON.stringify({ ...exodusFirst, v11nName: 'Brought' }),
    });
    const brought = new SwordModule(ModuleIndex.fromNodeBuffer(unregistered));
    assert.match(brought.getSingleXMLDocumentForBook('Exod'), /osisID="Exod\.1\.1">Exodus\./);
});

test('Greek Esther and the additional Psalm get the ids of BibleEngine', async () => {
    const nrsva = await buildModule('nrsva', {
        EsthGr: { chapters: [{ verses: ['Esther.', 'More.'] }] },
        AddPs: { chapters: [{ verses: ['Psalm.', 'More.'] }] },
    });
    const meta = new SwordModule(ModuleIndex.fromNodeBuffer(nrsva)).getBookMetadata();
    assert.equal(meta.get('AddEsth').title, 'Esther (Greek)');
    assert.equal(meta.get('AddEsth').abbreviation, 'AddEsth');
    assert.ok(meta.has('Ps151'));
    assert.ok(!meta.has('EsthGr') && !meta.has('AddPs'));
});

test('a list that crosses verses and the repeated end of a joined verse stay well-formed', () => {
    const list =
        '<verse osisID="Gen.1.1"><list><item>One, </verse>' +
        '<verse osisID="Gen.1.2">two.</item><item>Three.</item></list></verse>';
    assert.equal(
        SwordModule.splitListsAtVerses(list),
        '<verse osisID="Gen.1.1"><list sID="list-2"/><item sID="item-1"/>One, </verse>' +
            '<verse osisID="Gen.1.2">two.<item eID="item-1"/><item>Three.</item><list eID="list-2"/></verse>'
    );
    const joined = '<l sID="a"/>One.<l eID="a"/>';
    assert.equal(SwordModule.dropRepeatedEnds(`${joined}<l eID="a"/>${joined}`), joined + joined);
});
