import catholicJson from '../data/catholic.json' with { type: 'json' };
import catholic2Json from '../data/catholic2.json' with { type: 'json' };
import germanJson from '../data/german.json' with { type: 'json' };
import kjvJson from '../data/kjv.json' with { type: 'json' };
import kjvaJson from '../data/kjva.json' with { type: 'json' };
import leningradJson from '../data/leningrad.json' with { type: 'json' };
import lutherJson from '../data/luther.json' with { type: 'json' };
import lxxJson from '../data/lxx.json' with { type: 'json' };
import mtJson from '../data/mt.json' with { type: 'json' };
import nrsvJson from '../data/nrsv.json' with { type: 'json' };
import nrsvaJson from '../data/nrsva.json' with { type: 'json' };
import orthodoxJson from '../data/orthodox.json' with { type: 'json' };
import synodalJson from '../data/synodal.json' with { type: 'json' };
import synodalprotJson from '../data/synodalprot.json' with { type: 'json' };
import vulgJson from '../data/vulg.json' with { type: 'json' };

const versificationMgr: any = {};

versificationMgr.kjv = kjvJson;
versificationMgr.german = germanJson;
versificationMgr.catholic = catholicJson;
versificationMgr.catholic2 = catholic2Json;
versificationMgr.kjva = kjvaJson;
versificationMgr.leningrad = leningradJson;
versificationMgr.luther = lutherJson;
versificationMgr.lxx = lxxJson;
versificationMgr.mt = mtJson;
versificationMgr.nrsv = nrsvJson;
versificationMgr.nrsva = nrsvaJson;
versificationMgr.orthodox = orthodoxJson;
versificationMgr.synodal = synodalJson;
versificationMgr.synodalprot = synodalprotJson;
versificationMgr.vulg = vulgJson;

type Versification = {
    ot: { name: string; abbrev: string; maxChapter: number }[];
    nt: { name: string; abbrev: string; maxChapter: number }[];
    osisToBookNum: Record<string, number>;
    versesInChapter: number[][];
};

function hasVersification(v11n: string) {
    return !!versificationMgr[v11n.toLowerCase()];
}

/** Adds a versification under `name` (matched case-insensitively against a module's conf). */
function registerVersification(name: string, versification: Versification) {
    versificationMgr[name.toLowerCase()] = versification;
}

/** Whether two versifications number the same books, in the same order, in the same way. */
function isSameNumbering(a: Versification, b: Versification) {
    const numbering = ({ ot, nt, versesInChapter }: Versification) =>
        JSON.stringify([
            [ot, nt].map((books) => books.map((book) => [book.abbrev, book.maxChapter])),
            versesInChapter,
        ]);
    return numbering(a) === numbering(b);
}

/**
 * Registers the versification a module brings along, and returns the name to read the module with.
 * When another numbering has the same name (e.g. a STEP module's own order of the KJVA books), the
 * module's one gets a name of its own, so that other modules are still read with the former.
 */
function registerModuleVersification(name: string, text: string, moduleName: string) {
    const { versification } = parseJswordVersification(text);
    const key = name.toLowerCase();
    const existing = versificationMgr[key];
    if (existing && isSameNumbering(existing, versification)) return key;
    const ownKey = existing ? `${key}@${moduleName.toLowerCase()}` : key;
    versificationMgr[ownKey] = versification;
    return ownKey;
}

/** Removes `// …` line comments outside JSON strings, so `//` inside a string survives. */
function stripLineComments(text: string) {
    let result = '';
    let inString = false;
    for (let index = 0; index < text.length; index++) {
        const char = text[index]!;
        if (inString) {
            result += char;
            if (char === '\\') result += text[++index] ?? '';
            else if (char === '"') inString = false;
        } else if (char === '"') {
            inString = true;
            result += char;
        } else if (char === '/' && text[index + 1] === '/') {
            while (index < text.length && text[index] !== '\n') index++;
            result += '\n';
        } else {
            result += char;
        }
    }
    return result;
}

/**
 * Converts a versification in JSword's JSON format (as STEP ships custom ones, e.g. ESV_th):
 * `otbooks`/`ntbooks` with `osis` and `chapmax`, plus a flat `vm` list of verse counts per
 * chapter in book order. The file may contain `//` comments.
 */
function parseJswordVersification(text: string): { name: string; versification: Versification } {
    const data = JSON.parse(stripLineComments(text));
    const toBooks = (books: any[]) =>
        books
            .filter((book) => book.osis && book.chapmax > 0)
            .map((book) => ({ name: book.name, abbrev: book.osis, maxChapter: book.chapmax }));
    const ot = toBooks(data.otbooks);
    const nt = toBooks(data.ntbooks);
    const versesInChapter: number[][] = [];
    let offset = 0;
    for (const book of [...ot, ...nt]) {
        versesInChapter.push(data.vm.slice(offset, offset + book.maxChapter));
        offset += book.maxChapter;
    }
    if (offset !== data.vm.length) {
        throw new Error(
            `versification ${data.v11nName}: ${data.vm.length} chapter verse counts for ${offset} chapters`
        );
    }
    const osisToBookNum = Object.fromEntries([...ot, ...nt].map((book, index) => [book.abbrev, index]));
    return { name: data.v11nName, versification: { ot, nt, osisToBookNum, versesInChapter } };
}

function getBooksInOT(v11n = 'kjv') {
    if (v11n !== undefined && versificationMgr[v11n]) {
        return versificationMgr[v11n].ot.length;
    }
    return versificationMgr.kjv.ot.length;
}

function getBooksInNT(v11n = 'kjv') {
    if (v11n !== undefined && versificationMgr[v11n]) {
        return versificationMgr[v11n].nt.length;
    }
    return versificationMgr.kjv.nt.length;
}

function getChapterMax(inBookNum: number, v11n = 'kjv'): number {
    inBookNum = inBookNum < 0 ? 0 : inBookNum;
    const booksOT = getBooksInOT(v11n);
    const testament = inBookNum < booksOT ? 'ot' : 'nt';
    inBookNum = inBookNum < booksOT ? inBookNum : inBookNum - booksOT;
    if (v11n !== undefined && versificationMgr[v11n]) {
        return versificationMgr[v11n][testament][inBookNum].maxChapter;
    }
    return versificationMgr.kjv[testament][inBookNum].maxChapter;
}

function getVersesInChapter(inBookNum: number, inChapter: number, v11n = 'kjv') {
    if (v11n !== undefined && versificationMgr[v11n]) {
        return versificationMgr[v11n].versesInChapter[inBookNum][inChapter - 1];
    }
    return versificationMgr.kjv.versesInChapter[inBookNum][inChapter - 1];
}

function getBook(inBookNum: number, v11n = 'kjv') {
    inBookNum = inBookNum < 0 ? 0 : inBookNum;
    const booksOT = getBooksInOT(v11n);
    const testament = inBookNum < booksOT ? 'ot' : 'nt';
    inBookNum = inBookNum < booksOT ? inBookNum : inBookNum - booksOT;
    if (v11n !== undefined && versificationMgr[v11n]) {
        return versificationMgr[v11n][testament][inBookNum];
    }
    return versificationMgr.kjv[testament][inBookNum];
}

function getAllBookOsisNames(v11n = 'kjv'): string[] {
    const otNames = getOTBookOsisNames(v11n);
    const ntNames = getNTBookOsisNames(v11n);
    return [...otNames, ...ntNames];
}

function getOTBookOsisNames(v11n = 'kjv'): string[] {
    return versificationMgr[v11n].ot.map((book: any) => book.abbrev);
}

function getNTBookOsisNames(v11n = 'kjv'): string[] {
    return versificationMgr[v11n].nt.map((book: any) => book.abbrev);
}

function getAllBookFullNames(v11n = 'kjv'): string[] {
    const otNames = versificationMgr[v11n].ot.map((book: any) => book.name);
    const ntNames = versificationMgr[v11n].nt.map((book: any) => book.name);
    return [...otNames, ...ntNames];
}

function getBookFullNamesIndexedByOsisName(v11n = 'kjv'): Map<string, string> {
    const osisToBookName = new Map<string, string>();
    const books = [...versificationMgr[v11n].ot, ...versificationMgr[v11n].nt];
    for (const book of books) {
        osisToBookName.set(book.abbrev, book.name);
    }
    return osisToBookName;
}

function getBookNum(inOsis: string, v11n = 'kjv') {
    const otNames = versificationMgr[v11n].ot.map((book: any) => book.abbrev);
    const ntNames = versificationMgr[v11n].nt.map((book: any) => book.abbrev);
    const names = [...otNames, ...ntNames];
    const bookNum = names.indexOf(inOsis);
    return bookNum;
}

export default {
    hasVersification,
    registerVersification,
    registerModuleVersification,
    parseJswordVersification,
    getAllBookFullNames,
    getAllBookOsisNames,
    getOTBookOsisNames,
    getNTBookOsisNames,
    getBookFullNamesIndexedByOsisName,
    getBooksInOT,
    getBooksInNT,
    getChapterMax,
    getVersesInChapter,
    getBook,
    getBookNum,
};
