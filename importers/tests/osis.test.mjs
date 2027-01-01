import assert from 'node:assert/strict';
import test from 'node:test';
import { OsisImporter } from '../lib/bible/osis/index.js';

const bookMeta = new Map([['Gen', { abbreviation: 'Gen', title: 'Genesis', number: 1 }]]);

/** Parses one chapter of Genesis (synthetic text) and returns the book's content tree. */
async function parse(chapterXml, options = {}) {
    const xml = `<osis><osisText osisIDWork="TEST" xml:lang="en">
        <div type="book" osisID="Gen"><chapter osisID="Gen.1">${chapterXml}</chapter></div>
        </osisText></osis>`;
    const importer = new OsisImporter(undefined, {
        bookMeta,
        versionMeta: { uid: 'TEST', chapterVerseSeparator: ':' },
        ...options,
    });
    const context = await importer.getContextFromXml(xml);
    return context.books[0].contents;
}

function phrases(items, found = []) {
    for (const item of items || []) {
        if (typeof item.content === 'string') found.push(item);
        phrases(item.contents, found);
    }
    return found;
}

function groups(items, type, found = [], ancestors = []) {
    for (const item of items || []) {
        if (item.groupType === type) found.push({ item, ancestors });
        groups(item.contents, type, found, [...ancestors, item]);
    }
    return found;
}

test('an empty word element keeps its strongs from the next word', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1"><w lemma="strong:H0001 strong:H0002"></w>` +
            `<w lemma="strong:H0003">created</w> the earth.</verse></p>`
    );
    const created = phrases(contents).find((phrase) => phrase.content === 'created');
    assert.deepEqual(created.strongs, ['H0003']);
});

test("a milestone inside a word does not drop the word's strongs", async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1"><w lemma="strong:H0003"><milestone type="x-extra-p"/>created</w>` +
            ` the earth.</verse></p>`
    );
    const created = phrases(contents).find((phrase) => phrase.content === 'created');
    assert.deepEqual(created.strongs, ['H0003']);
});

test('a note after an empty highlight attaches to the phrase before it', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1">In the beginning<hi type="normal"/>` +
            `<note n="a" type="explanation">A note.</note> God created.</verse></p>`
    );
    const beginning = phrases(contents).find((phrase) => phrase.content === 'In the beginning');
    assert.equal(beginning.notes?.length, 1);
    assert.equal(groups(contents, 'emphasis').length, 0);
});

test('milestone poetry lines outside a line group get a paragraph around them', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1"><l level="1" sID="l1"/>Give ear, O heavens,<l eID="l1" level="1"/>` +
            `<l level="2" sID="l2"/>and let the earth hear.<l eID="l2" level="2"/></verse>`,
        { autoGenMissingParagraphs: true }
    );
    const lines = groups(contents, 'line');
    assert.equal(lines.length, 2);
    for (const { ancestors } of lines) {
        assert.ok(ancestors.some((group) => group.groupType === 'paragraph'), 'line inside a paragraph');
        assert.ok(!ancestors.some((group) => group.groupType === 'line'), 'line not nested in a line');
    }
});

test('a paragraph after a section heading is not nested in the generated one', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1"><div type="section" sID="s1"/><title>Heading</title>` +
            `<div type="paragraph" sID="p1"/>First paragraph.<div type="paragraph" eID="p1"/>` +
            `<div type="paragraph" sID="p2"/>Second paragraph.<div type="paragraph" eID="p2"/>` +
            `<div type="section" eID="s1"/></verse>`,
        { autoGenMissingParagraphs: true }
    );
    const paragraphs = groups(contents, 'paragraph');
    assert.ok(paragraphs.length >= 2);
    for (const { ancestors } of paragraphs) {
        assert.ok(!ancestors.some((group) => group.groupType === 'paragraph'), 'paragraphs not nested');
    }
});

test('words written together are joined only with joinAdjacentWords', async () => {
    const verse =
        `<p><verse osisID="Gen.1.1"><w lemma="strong:H0001">pre</w><w lemma="strong:H0002">fix</w> ` +
        `<w lemma="strong:H0003">alone</w>\n<w lemma="strong:H0004">end</w><w> mark</w>.</verse></p>`;
    const spacing = async (options) =>
        phrases(await parse(verse, options)).map((phrase) => [phrase.content, phrase.skipSpace]);

    assert.deepEqual(await spacing({ joinAdjacentWords: true }), [
        ['pre', 'after'],
        ['fix', undefined],
        ['alone', undefined],
        ['end', undefined],
        ['mark', undefined],
        ['.', 'before'],
    ]);
    assert.equal((await spacing({}))[0][1], undefined);
});

test('two notes on the same words are both kept', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1">In the beginning<note n="a" type="explanation">One.</note>` +
            `<note n="b" type="explanation">Two.</note> God created.</verse></p>`
    );
    const beginning = phrases(contents).find((phrase) => phrase.content === 'In the beginning');
    assert.deepEqual(
        beginning.notes.map((note) => note.key),
        ['a', 'b']
    );
});

for (const [tag, type] of [
    ['<divineName>', 'divineName'],
    ['<hi type="italic">', 'emphasis'],
    ['<transChange type="added">', 'translationChange'],
    ['<foreign>', 'italic'],
]) {
    test(`a ${type} group after an empty paragraph break gets a paragraph around it`, async () => {
        const close = tag.replace(/<(\w+).*/, '</$1>');
        const contents = await parse(
            `<verse osisID="Gen.1.1">Before.<p/> ${tag}Inside${close} after.</verse>`,
            { autoGenMissingParagraphs: true }
        );
        const [{ item, ancestors }] = groups(contents, type);
        assert.deepEqual(item.contents.map((phrase) => phrase.content), ['Inside']);
        assert.equal(ancestors.at(-1).groupType, 'paragraph');
        assert.deepEqual(
            phrases(contents).map((phrase) => phrase.content),
            ['Before.', 'Inside', 'after.']
        );
    });
}

test('formatting inside a note does not start a paragraph in it', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1">Text.<p/><note n="a" type="explanation"><hi type="italic">Or</hi> other.</note></verse>`,
        { autoGenMissingParagraphs: true }
    );
    const [note] = phrases(contents).find((phrase) => phrase.content === 'Text.').notes;
    assert.deepEqual(note.content.contents.map((item) => item.groupType || item.content), [
        'emphasis',
        'other.',
    ]);
});

test('notes that open a verse, or are all of it, stay in that verse', async () => {
    const note = (key) => `<note n="${key}" type="explanation">A note.</note>`;
    const contents = await parse(
        `<verse osisID="Gen.1.1"><p/>${note('a')} One.</verse>` +
            `<verse osisID="Gen.1.2">${note('b')}</verse>` +
            `<verse osisID="Gen.1.3">${note('c')} Three.${note('d')}<p/>${note('e')}</verse>`,
        { autoGenMissingParagraphs: true }
    );
    assert.deepEqual(
        phrases(contents)
            .filter((phrase) => phrase.versionVerseNum)
            .map((phrase) => [
                phrase.versionVerseNum,
                phrase.content,
                (phrase.notes || []).map((item) => item.key).join(),
            ]),
        [
            [1, '', 'a'],
            [1, 'One.', ''],
            [2, '', 'b'],
            [3, '', 'c'],
            [3, 'Three.', 'd,e'],
        ]
    );
});

test('a note of only references that opens a verse becomes its cross references', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1">One.</verse>` +
            `<verse osisID="Gen.1.2"><note n="a" type="explanation">Genesis 2:11</note> Two.</verse>`,
        { autoGenMissingParagraphs: true }
    );
    const [one, opening] = phrases(contents);
    assert.equal(one.crossReferences, undefined);
    assert.equal(opening.versionVerseNum, 2);
    assert.equal(opening.crossReferences.length, 1);
    assert.equal(opening.notes.length, 0);
});

test('parallel titles keep their references without the punctuation around them', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1"><div type="section" sID="s1"/><title>Heading</title>` +
            `<title type="parallel">(<reference osisRef="Gen.2.1-Gen.2.3">Gen 2:1-3</reference>; ` +
            `<reference osisRef="Gen.3.1">Gen 3:1</reference>)</title>Text.</verse>`,
        { autoGenMissingParagraphs: true }
    );
    const [section] = contents;
    assert.deepEqual(section.crossReferences.map((ref) => ref.label), ['Gen 2:1-3', 'Gen 3:1']);
    assert.equal(section.subTitle, undefined);
});

test('a parallel title that is no readable reference becomes the subtitle', async () => {
    for (const title of ['ಕೀರ್ತನೆಗಳು 1–41', '<reference>(ଲୂକ 3:23 -38)</reference>']) {
        const contents = await parse(
            `<verse osisID="Gen.1.1"><div type="section" sID="s1"/><title>Heading</title>` +
                `<title type="parallel">${title}</title>Text.</verse>`,
            { autoGenMissingParagraphs: true }
        );
        const [section] = contents;
        assert.equal(section.title, 'Heading');
        assert.equal(section.subTitle, title.replace(/<[^>]+>/g, ''));
        assert.equal(section.crossReferences.length, 0);
    }
});

/** [level, title, text] of all sections, nested ones after the section they are in */
const outline = (items) =>
    (items || []).flatMap((item) =>
        item.type === 'section'
            ? [
                  [
                      item.level,
                      item.title,
                      phrases(item.contents.filter((content) => content.type !== 'section'))
                          .map((phrase) => phrase.content)
                          .join(' '),
                  ],
                  ...outline(item.contents),
              ]
            : outline(item.contents)
    );
const sectionElement = (title, type = 'section') =>
    `<div type="${type}" sID="${title}"/><title>${title}</title><div type="${type}" eID="${title}"/>`;
const speaker = (name) => `<title><hi type="italic">${name}</hi></title>`;
const line = (text) => `<l level="1" sID="${text}"/>${text}<l level="1" eID="${text}"/>`;

test('a title outside of section elements starts its own section, without one before it', async () => {
    const contents = await parse(
        `<p/><verse osisID="Gen.1.1">One.<lb/> ${speaker('She')}</verse>` +
            `<verse osisID="Gen.1.2">${line('Two')} ${speaker('Friends')} ${line('two b')}</verse>` +
            `<verse osisID="Gen.1.3">${sectionElement('Heading')}<p/>Three.</verse>`,
        { autoGenMissingParagraphs: true }
    );
    assert.deepEqual(phrases(contents).map((phrase) => phrase.content), ['One.', 'Two', 'two b', 'Three.']);
    assert.deepEqual(outline(contents), [
        [0, 'She', 'Two'],
        [0, 'Friends', 'two b'],
        [0, 'Heading', 'Three.'],
    ]);
    // the formatting of a title must not leave an empty group in the text
    assert.equal(groups(contents, 'emphasis').length, 0);
});

test('titles outside of section elements become subsections of the section they are in', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1">${sectionElement('First song', 'majorSection')} ${speaker('She')}One.</verse>` +
            `<verse osisID="Gen.1.2">${sectionElement('Heading')}<p/>Two.${speaker('He')}two b` +
            `${speaker('She')}two c</verse>` +
            `<verse osisID="Gen.1.3">${sectionElement('Next')}<p/>Three.</verse>`,
        { autoGenMissingParagraphs: true }
    );
    assert.deepEqual(outline(contents), [
        [0, 'First song', ''],
        [1, 'She', 'One.'],
        [1, 'Heading', 'Two.'],
        [2, 'He', 'two b'],
        [2, 'She', 'two c'],
        [1, 'Next', 'Three.'],
    ]);
});

test('a title in the middle of a paragraph and line group continues both', async () => {
    const contents = await parse(
        `<div type="section"><title>Heading</title><p><verse osisID="Gen.1.1">One.</verse><lg>` +
            `<verse osisID="Gen.1.2"><l>Two</l><title>He</title><l>two b</l></verse></lg></p></div>`
    );
    assert.deepEqual(outline(contents), [
        [0, 'Heading', 'One. Two'],
        [1, 'He', 'two b'],
    ]);
    assert.equal(groups(contents, 'lineGroup').length, 2);
});

test('several titles in one section element stay together', async () => {
    const contents = await parse(
        `<div type="section"><title>Heading</title><title>continued</title>` +
            `<p><verse osisID="Gen.1.1">One.</verse></p></div>`
    );
    assert.deepEqual(outline(contents), [[0, 'Heading continued', 'One.']]);
});

test('a line break without text before it is ignored', async () => {
    const empty = {
        'an empty paragraph': '<div type="x-p" sID="a"/> <div type="x-p" eID="a"/> <lb/> <lb/>',
        'an empty line': '<l level="1" sID="a"/><l level="1" eID="a"/><lb/>',
        'the start of a line': '<l level="1" sID="a"/><lb/><l level="1" eID="a"/>',
        'the start of emphasis': '<p/><hi type="italic"><lb/></hi>',
    };
    for (const [name, xml] of Object.entries(empty)) {
        const contents = await parse(
            `<verse osisID="Gen.1.1">One.</verse><verse osisID="Gen.1.2"><p/>${xml}Two.</verse>`,
            { autoGenMissingParagraphs: true }
        );
        assert.deepEqual(
            phrases(contents).map((phrase) => [phrase.content, !!phrase.linebreak]),
            [['One.', false], ['Two.', false]],
            name
        );
    }
    const contents = await parse('<lb/><verse osisID="Gen.1.1">One.</verse>', { autoGenMissingParagraphs: true });
    assert.deepEqual(phrases(contents).map((phrase) => phrase.content), ['One.']);
});

test('a line break at the start of emphasis breaks the line before it', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1">One<hi type="italic"><lb/>two</hi></verse></p>`
    );
    assert.deepEqual(
        phrases(contents).map((phrase) => [phrase.content, !!phrase.linebreak]),
        [['One', true], ['two', false]]
    );
});

const crossReferenceNote = (key, ...refs) =>
    `<note n="${key}" type="crossReference">${refs
        .map((ref) => `<reference osisRef="${ref}">${ref}</reference>`)
        .join('; ')}</note>`;
const references = (item) => (item.crossReferences || []).map((ref) => `${ref.key || ''} ${ref.label}`.trim());

test('cross references stay in the verse they open', async () => {
    const contents = await parse(
        `<verse osisID="Gen.1.1"><p/>${crossReferenceNote('a', 'Gen.2.1')}One.</verse>` +
            `<verse osisID="Gen.1.2">${crossReferenceNote('b', 'Gen.2.2', 'Gen.2.3')}Two.${crossReferenceNote('c', 'Gen.2.4')}</verse>`,
        { autoGenMissingParagraphs: true }
    );
    assert.deepEqual(
        phrases(contents)
            .filter((phrase) => phrase.content || phrase.crossReferences)
            .map((phrase) => [phrase.versionVerseNum, phrase.content, references(phrase)]),
        [
            [1, '', ['a Gen.2.1']],
            [1, 'One.', []],
            [2, '', ['b Gen.2.2', 'b Gen.2.3']],
            [2, 'Two.', ['c Gen.2.4']],
        ]
    );
});

test('cross references are added to those already on the phrase or section', async () => {
    const parallel = (ref) => `<title type="parallel">(<reference osisRef="${ref}">${ref}</reference>)</title>`;
    const contents = await parse(
        `<div type="section"><title>Heading</title>${parallel('Gen.2.1')}${parallel('Gen.2.2')}` +
            `<title type="parallel">Genesis 2:3</title>` +
            `<p><verse osisID="Gen.1.1">One.${crossReferenceNote('a', 'Gen.3.1')}${crossReferenceNote('b', 'Gen.3.2')}</verse></p></div>`
    );
    assert.deepEqual(references(contents[0]), ['Gen.2.1', 'Gen.2.2', 'Genesis 2:3']);
    assert.deepEqual(references(phrases(contents)[0]), ['a Gen.3.1', 'b Gen.3.2']);
});

test('parallels in a book without sections start a section without a title', async () => {
    const parallel = (ref) => `<title type="parallel"><reference osisRef="${ref}">${ref}</reference></title>`;
    const contents = await parse(
        `<p/><verse osisID="Gen.1.1">Title. ${parallel('Gen.2.1')} ${parallel('Gen.2.2')}<p/>One.</verse>`,
        { autoGenMissingParagraphs: true }
    );
    assert.deepEqual(outline(contents), [[0, undefined, 'One.']]);
    const section = contents.find((item) => item.type === 'section');
    assert.deepEqual(references(section), ['Gen.2.1', 'Gen.2.2']);
});

test('cross references before the phrase are kept for the next one', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1">One ${crossReferenceNote('a', 'Gen.2.1')}two.</verse></p>`,
        { versionMeta: { uid: 'TEST', chapterVerseSeparator: ':', crossRefBeforePhrase: true } }
    );
    assert.deepEqual(phrases(contents).map(references), [[], ['a Gen.2.1']]);
});

test('formatted words in a cross reference note stay out of the Bible text', async () => {
    const contents = await parse(
        `<p><verse osisID="Gen.1.1">One <note n="a" type="crossReference">or <hi type="italic">uno</hi><lb/> ` +
            `see <reference osisRef="Gen.2.1"><hi type="bold">verse 1</hi></reference> <w lemma="strong:H0001">too</w></note>two.</verse></p>`
    );
    assert.deepEqual(
        phrases(contents).map((phrase) => [phrase.content, references(phrase), !!phrase.linebreak, phrase.strongs]),
        [
            ['One', ['a verse 1'], false, undefined],
            ['two.', [], false, undefined],
        ]
    );
    assert.equal(groups(contents, 'emphasis').length, 0);
});

test('a note or cross reference that opens a book gets a paragraph', async () => {
    for (const note of ['<note n="a" type="explanation">A note.</note>', crossReferenceNote('a', 'Gen.2.1')]) {
        const contents = await parse(`${note} Title <verse osisID="Gen.1.1"><p/>One.</verse>`, {
            autoGenMissingParagraphs: true,
        });
        assert.ok(contents.every((item) => item.groupType === 'paragraph'));
        const [opening] = phrases(contents);
        assert.equal(opening.content, '');
        assert.equal((opening.notes || opening.crossReferences).length, 1);
    }
});

test('Greek Esther and the additional Psalm are read with the ids of BibleEngine', async () => {
    for (const sourceId of ['EsthGr', 'AddEsth']) {
        const xml =
            `<osis><osisText osisIDWork="TEST" xml:lang="en">` +
            `<div type="book" osisID="${sourceId}"><chapter osisID="${sourceId}.1"><p>` +
            `<verse osisID="${sourceId}.1.1">One.<note n="a" type="explanation">See Esther (Greek) 4:2, verse 3 and ` +
            `<reference osisRef="${sourceId}.2.1">2:1</reference></note></verse></p></chapter></div>` +
            `<div type="book" osisID="AddPs"><chapter osisID="AddPs.1"><p>` +
            `<verse osisID="AddPs.1.1">Two.<note n="b" type="explanation">David recalls this in verse 3 at length.</note></verse></p></chapter></div>` +
            `</osisText></osis>`;
        const importer = new OsisImporter(undefined, {
            bookMeta: new Map([
                ['AddEsth', { number: 1, title: 'Esther (Greek)', abbreviation: 'AddEsth' }],
                ['Ps151', { number: 2, title: 'Additional Psalm', abbreviation: 'Ps151' }],
            ]),
            versionMeta: { uid: 'TEST', chapterVerseSeparator: ':' },
        });
        const { books } = await importer.getContextFromXml(xml);
        assert.deepEqual(books.map(({ book }) => book.osisId), ['AddEsth', 'Ps151']);
        const noteRefs = (book) =>
            phrases(phrases(book.contents)[0].notes[0].content.contents)
                .filter((phrase) => phrase.bibleReference)
                .map(({ bibleReference: ref }) =>
                    [ref.bookOsisId, ref.versionChapterNum, ref.versionVerseNum].join('.')
                );
        assert.deepEqual(noteRefs(books[0]), ['AddEsth.4.2', 'AddEsth.4.3', 'AddEsth.2.1']);
        assert.deepEqual(noteRefs(books[1]), ['Ps151.1.3']);
    }
});

test('a subtitle inside of a canonical title is part of its text', async () => {
    const contents = await parse(
        `<title canonical="true">The rest of Esther.<title type="sub"><hi type="italic">After the Greek.</hi></title> </title>` +
            `<p><verse osisID="Gen.1.1">Then he said.</verse></p>`
    );
    assert.deepEqual(phrases(contents).map((phrase) => [phrase.content, phrase.versionSubverseNum]), [
        ['The rest of Esther.', 0],
        ['After the Greek.', 0],
        ['Then he said.', 1],
    ]);
    assert.equal(groups(contents, 'title').length, 1);
});
