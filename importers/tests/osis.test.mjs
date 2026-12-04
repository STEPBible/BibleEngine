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
