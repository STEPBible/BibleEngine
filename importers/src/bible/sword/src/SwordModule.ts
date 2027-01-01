import { getStandardOsisId } from '../../../shared/helpers.functions.js';
import { ImporterBookMetadata } from '../../../shared/Importer.interface.js';
import BlobReader from './BlobReader.js';
import ModuleConfig from './ModuleConfig.js';
import ModuleIndex from './ModuleIndex.js';
import { BookXML, ChapterPosition, ChapterXML, VerseXML } from './types.js';
import verseKey from './VerseMetadata.js';
import VerseScheme from './VerseScheme.js';

/**
 * Set of files which encapsulates a Bible version.
 */
export default class SwordModule {
    rawPosOT: any;
    rawPosNT: any;
    binaryOT: Uint8Array;
    binaryNT: Uint8Array;
    config: ModuleConfig;
    constructor(index: ModuleIndex) {
        this.rawPosOT = index.rawPosOT;
        this.rawPosNT = index.rawPosNT;
        this.binaryOT = index.binaryOT;
        this.binaryNT = index.binaryNT;
        this.config = index.config;
    }

    static blobToBuffer(blob: Uint8Array) {
        const buffer = Buffer.alloc(blob.byteLength);
        const view = new Uint8Array(blob);
        for (let i = 0; i < buffer.length; i += 1) {
            buffer[i] = view[i]!;
        }
        return buffer;
    }

    public getXMLforChapter(verseRange: string): ChapterXML {
        const verseList = verseKey.parseVerseList(verseRange, this.config.versification);
        return this.getXMLforVerseList(verseList);
    }

    private getXMLforVerseList(verseList: any[]) {
        let bookPosition: ChapterPosition[];
        let binaryBlob: Uint8Array;

        if (this.rawPosOT.hasOwnProperty(verseList[0].book)) {
            bookPosition = this.rawPosOT[verseList[0].book];
            binaryBlob = this.binaryOT;
        } else if (this.rawPosNT.hasOwnProperty(verseList[0].book)) {
            bookPosition = this.rawPosNT[verseList[0].book];
            binaryBlob = this.binaryNT;
        } else {
            throw new Error(`
                Unable to retrieve book from module: ${verseList[0].book}
                available Old Testament books: ${JSON.stringify(Object.keys(this.rawPosOT))}
                available New Testament books: ${JSON.stringify(Object.keys(this.rawPosNT))}
            `);
        }
        return BlobReader.getXMLforChapter(
            binaryBlob,
            bookPosition,
            verseList,
            this.config.encoding
        );
    }

    public getXMLforChapterOsis(bookOsisId: string, chapterNum: number): ChapterXML {
        const verseList = verseKey.getVerseListForChapter(
            bookOsisId,
            chapterNum,
            this.config.versification
        );
        return this.getXMLforVerseList(verseList);
    }

    public getXMLForBook(bookOsisName: string): ChapterXML[] {
        const bookNum = VerseScheme.getBookNum(bookOsisName, this.config.versification);
        const maxChapter = VerseScheme.getChapterMax(bookNum, this.config.versification);
        const chapters: any = [];
        for (let chapterNum = 1; chapterNum <= maxChapter; chapterNum += 1) {
            const chapter: ChapterXML = this.getXMLforChapter(`${bookOsisName} ${chapterNum}`);
            chapters.push(chapter);
        }
        return chapters;
    }

    public getXMLForVersion(): BookXML[] {
        const { versification } = this.config;
        const bookOsisNames = VerseScheme.getAllBookOsisNames(versification);
        const bookFullNames = VerseScheme.getAllBookFullNames(versification);
        const versionXML: BookXML[] = bookOsisNames.map((bookName, i) => {
            const xmlResult = this.getXMLForBook(bookName);
            return {
                osisId: bookName,
                fullName: bookFullNames[i] || bookName,
                bookNum: i + 1,
                chapters: xmlResult,
            };
        });
        return versionXML;
    }

    public getBookMetadata(): ImporterBookMetadata {
        const { versification } = this.config;
        const bookOsisNames = this.getAvailableOsisBookNames();
        const osisToName = VerseScheme.getBookFullNamesIndexedByOsisName(versification);
        const map: ImporterBookMetadata = new Map();
        bookOsisNames.forEach((osisId, index) => {
            const title = osisToName.get(osisId);
            if (!title) {
                throw new Error(`no matching full book name found for OSIS ID: ${osisId}`);
            }
            const standardOsisId = getStandardOsisId(osisId);
            map.set(standardOsisId, {
                title,
                abbreviation: standardOsisId,
                number: index,
            });
        });
        return map;
    }

    public getAvailableOsisBookNames(): string[] {
        // Instead of using versification rules, can pull the actual available books,
        // that were decompressed from the Sword files
        return [...Object.keys(this.rawPosOT), ...Object.keys(this.rawPosNT)];
    }

    /**
     * The part of a chapter's intro that belongs to the chapter. Content before the module's own
     * chapter start milestone is book-level (the book title, book and book group starts, table of
     * contents metadata): the importer gets book titles from metadata, and an untyped book title
     * outside any section can't be parsed. The milestones themselves are left out because
     * getSingleXMLDocumentForBook writes its own wrapping elements (the matching end milestones
     * in the verse text are tolerated), and chapter labels ("CHAPTER 2.") because the importer
     * would turn each into a section heading; chapter labels are opt-in (`enableChapterLabels`).
     */
    static chapterHeadingXML(intro: string): string {
        const chapterStarts = [...intro.matchAll(/<chapter\b[^>]*\bsID="[^"]*"[^>]*\/>/g)];
        const lastStart = chapterStarts[chapterStarts.length - 1];
        const heading = lastStart ? intro.slice(lastStart.index! + lastStart[0].length) : intro;
        return heading
            .replace(/<div\b(?=[^>]*\btype="book")(?=[^>]*\bsID=)[^>]*\/>/g, '')
            .replace(/<title\b[^>]*\btype="chapter"[^>]*>[\s\S]*?<\/title>/g, '');
    }

    /**
     * Modules mark what crosses a verse with milestones, except for some lists. As each verse is
     * wrapped in an element here, those lists need milestones as well.
     */
    static splitListsAtVerses(bookXML: string): string {
        let count = 0;
        const verses = bookXML.split(/(?=<\/?verse\b)/);
        const open: { name: string; verse: number; tag: number }[] = [];
        const tags = verses.map((verse) => verse.split(/(<\/?(?:list|item)\b[^>]*>)/));
        tags.forEach((parts, verse) => {
            parts.forEach((part, tag) => {
                const name = part.match(/^<\/?(list|item)\b/)?.[1];
                if (!name || part.endsWith('/>')) return;
                if (!part.startsWith('</')) {
                    open.push({ name, verse, tag });
                    return;
                }
                const start = open.pop();
                if (!start || start.name !== name || start.verse === verse) return;
                const id = `${name}-${++count}`;
                const startParts = tags[start.verse]!;
                startParts[start.tag] = startParts[start.tag]!.replace(/>$/, ` sID="${id}"/>`);
                parts[tag] = `<${name} eID="${id}"/>`;
            });
        });
        return tags.map((parts) => parts.join('')).join('');
    }

    /**
     * Verses that are joined in the source (e.g. 15-16) share one entry in the module, so the second
     * one repeats the milestones of the first: an element that has ended can't end again.
     */
    static dropRepeatedEnds(bookXML: string): string {
        const ended = new Set<string>();
        return bookXML.replace(/<(\w+)\b[^>]*\b([se])ID="([^"]+)"[^>]*\/>/g, (tag, name, type, id) => {
            const key = `${name} ${id}`;
            if (type === 's') ended.delete(key);
            else if (ended.has(key)) return '';
            else ended.add(key);
            return tag;
        });
    }

    public getSingleXMLDocumentForBook(osisId: string): string {
        const verseScheme = this.config.versification;
        const bookNum = VerseScheme.getBookNum(osisId, verseScheme);
        const maxChapter = VerseScheme.getChapterMax(bookNum, verseScheme);
        let combinedChapterXML = '';
        for (let chapterNum = 1; chapterNum <= maxChapter; chapterNum += 1) {
            const chapter: ChapterXML = this.getXMLforChapterOsis(osisId, chapterNum);
            const versesXML = chapter.verses.map(
                (verse: VerseXML) =>
                    `<verse osisID="${osisId}.${chapterNum}.${verse.verse}">${verse.text}</verse>`
            );
            const combinedVersesXML = versesXML.reduce(
                (combinedXML: string, verseXML: string) => combinedXML + verseXML,
                ''
            );
            // The chapter heading SWORD stores before verse 1 opens what the chapter's verses close
            // later: section headings, paragraphs, line groups. Dropping it left those unopened.
            const introXML = SwordModule.chapterHeadingXML(chapter.intro || '');
            const chapterXML = `<chapter osisID="${osisId}.${chapterNum}">${introXML}${combinedVersesXML}</chapter>\n`;
            combinedChapterXML += chapterXML;
        }
        const bookXML = `<div type="book" osisID="${osisId}">${combinedChapterXML}</div>\n`;
        return SwordModule.dropRepeatedEnds(SwordModule.splitListsAtVerses(bookXML));
    }

    public getSingleXMLDocumentForVersion(): string {
        const bookOsisNames = this.getAvailableOsisBookNames();
        const combinedBookXml = bookOsisNames
            .map((osisId) => this.getSingleXMLDocumentForBook(osisId))
            .join('');
        return `
            <?xml version="1.0" encoding="UTF-8"?>
            <osis>
                <osisText osisIDWork="${this.config.moduleName}" xml:lang="${this.config.language}">
                    ${combinedBookXml}
                </osisText>
            </osis>
        `;
    }
}
