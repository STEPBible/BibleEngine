import { preferLongerBookAliases } from '../../shared/preferLongerBookAliases.js';
import { bcv_parser } from 'bible-passage-reference-parser/esm/bcv_parser.js';
import { readFileSync } from 'fs';
import path from 'path';
import { SAXParser } from 'sax-ts';
import { getCurrentSection, startNewSection } from './functions/sections.functions.js';

import {
    DocumentGroup,
    DocumentPhrase,
    DocumentRoot,
    generateVersionReferenceId,
    IBibleContentGroup,
    IBibleContentPhrase,
    IBibleCrossReference,
    IBibleNote,
} from '@bible-engine/core';

import {
    endsWithNoSpaceAfterChar,
    getBibleReferenceFromParsedReference,
    getBibleReferenceParserCustomBooks,
    getPhrasesFromParsedReferences,
    getReferencesFromText,
    getStandardOsisId,
    isApocryphalBook,
    isOnlyCrossReferenceWordOrPunctuation,
    startsWithNoSpaceBeforeChar,
} from '../../shared/helpers.functions.js';
import { BibleEngineImporter, IImporterOptions } from '../../shared/Importer.interface.js';
import Logger from '../../shared/Logger.js';
import {
    OsisXmlNode,
    OsisXmlNodeName,
    OsisXmlNodeSubType,
    OsisXmlNodeType,
} from '../../shared/osisTypes.js';
import { ParserContext } from './entities/ParserContext.js';
import { OsisParseError } from './errors/OsisParseError.js';
import {
    getCurrentContainer,
    getParsedBookChapterVerseRef,
    hasPhrase,
    isBeginningOfSection,
    isInsideDocumentHeader,
    isInsideIgnoredContent,
} from './functions/helpers.functions.js';
import {
    closeCurrentParagraph,
    createParagraph,
    isBeginningOfParagraph,
    sourceTextHasParagraphs,
    startNewParagraph,
} from './functions/paragraphs.functions.js';
import { parseStrongsNums } from './functions/strongs.functions.js';
import { updateContextWithTitleText } from './functions/titles.functions.js';
import { stackHasParagraph, validateGroup } from './functions/validators.functions.js';
import { ITagWithType, OsisSection, TagType } from './types.js';

const __dirname = new URL('.', import.meta.url).pathname;
const STRICT_MODE_ENABLED = true;

export class OsisImporter extends BibleEngineImporter {
    context = new ParserContext();

    async import() {
        const xml = await this.getXmlFromOptions(this.options);
        const context = await this.getContextFromXml(xml);
        return this.saveContextToDatabase(context);
    }

    async getXmlFromOptions(options: IImporterOptions) {
        let xml;
        if (options.sourceData) xml = options.sourceData;
        else {
            const sourcePath = options.sourcePath || path.resolve(__dirname) + '/data/osis.xml';
            xml = options.sourceEncoding
                ? new TextDecoder(options.sourceEncoding).decode(readFileSync(sourcePath))
                : readFileSync(sourcePath, 'utf8');
        }
        return xml;
    }

    async getContextFromXml(xml: string): Promise<ParserContext> {
        let language = this.options.versionMeta?.language;
        if (!language) {
            const match = xml.match(/xml:lang=['"]([^'"]+)['"]/);
            language = match ? match[1] : 'en';
        }
        let langMod;
        try {
            langMod = await import(`bible-passage-reference-parser/esm/lang/${language}.js`);
        } catch (e) {
            langMod = await import('bible-passage-reference-parser/esm/lang/en.js');
        }
        const bcv = new bcv_parser(langMod);

        bcv.set_options({
            punctuation_strategy:
                this.options.versionMeta?.chapterVerseSeparator === ',' ? 'eu' : 'us',
            invalid_passage_strategy: 'include',
            invalid_sequence_strategy: 'include',
            passage_existence_strategy: 'bc',
            consecutive_combination_strategy: 'separate',
            non_latin_digits_strategy: 'replace',
            case_sensitive: 'books',
            grammar: {
                // there seems to be a bug when matching the next-verse pattern
                // https://github.com/openbibleinfo/Bible-Passage-Reference-Parser/issues/33
                next: /^(?:\x1f\x1f\x1f)/i,
            },
        });

        if (this.options.bookMeta) {
            // the parser ignores apocryphal books by default, also as the context of "verse 3"
            if ([...this.options.bookMeta.keys()].some(isApocryphalBook))
                bcv.set_options({ testaments: 'ona' });
            bcv.add_books({
                books: getBibleReferenceParserCustomBooks(this.options.bookMeta),
            });
            preferLongerBookAliases(bcv);
        }

        // Since the stream can't be canceled, we need to wrap events in a guard
        let encounteredError = false;
        const pParsing = new Promise<ParserContext>((resolve, reject) => {
            this.context = new ParserContext();
            this.context.bcv = bcv;
            this.context.hasSectionsInSourceText = xml.includes(`type="section"`);
            this.context.hasParagraphsInSourceText = sourceTextHasParagraphs(xml);
            this.context.autoGenMissingParagraphs = this.options.autoGenMissingParagraphs;
            const xmlStream = new SAXParser(STRICT_MODE_ENABLED, {});
            xmlStream.ontext = (text: string) => {
                if (encounteredError) {
                    return;
                }
                this.joinToPreviousWord(text, this.context);
                this.parseTextNode(text, this.context);
                // a word that ends in a space is complete, whatever comes next
                if (/\s$/.test(text)) delete this.context.wordPhrase;
            };
            xmlStream.onopentag = (tag: any) => {
                if (encounteredError) {
                    return;
                }
                const { joinableWord } = this.context;
                delete this.context.joinableWord;
                if (tag.name === OsisXmlNodeName.WORD) this.context.wordToJoin = joinableWord;
                else delete this.context.wordToJoin;
                this.parseOpeningTag(tag, this.context);
            };
            xmlStream.onclosetag = (tagName: OsisXmlNodeName) => {
                if (encounteredError) {
                    return;
                }
                this.parseClosingTag(tagName, this.context);
                const { wordPhrase } = this.context;
                delete this.context.wordPhrase;
                if (tagName === OsisXmlNodeName.WORD) this.context.joinableWord = wordPhrase;
                else delete this.context.joinableWord;
                delete this.context.wordToJoin;
            };
            xmlStream.onerror = (error: any) => {
                encounteredError = true;
                reject(error);
            };
            xmlStream.onend = () => {
                if (encounteredError) {
                    return;
                }
                resolve(this.context);
            };
            xmlStream.write(xml);
            xmlStream.close();
        });

        let context;
        try {
            context = await pParsing;
            return context;
        } catch (error) {
            encounteredError = true;
            throw error;
        }
    }

    /** Marks a word that the next one follows without any whitespace, see `joinAdjacentWords`. */
    private joinToPreviousWord(nextText: string, context: ParserContext) {
        const previous = context.wordToJoin;
        delete context.wordToJoin;
        delete context.joinableWord;
        if (!previous || !this.options.joinAdjacentWords || /^\s/.test(nextText)) return;
        previous.skipSpace =
            previous.skipSpace === 'before' || previous.skipSpace === 'both' ? 'both' : 'after';
    }

    async saveContextToDatabase(context: ParserContext) {
        if (!context.version) throw new Error(`can't find version id`);

        Logger.info(`importing version ${context.version.uid}`, context);
        const version = await this.bibleEngine.addVersion(context.version);
        for (const book of context.books) {
            Logger.verbose(`importing book ${book.book.title}`, context);
            await this.bibleEngine.addBookWithContent(version, book, {
                skipCrossRefs: this.options.skip?.crossRefs,
                skipNotes: this.options.skip?.notes,
                skipStrongs: this.options.skip?.strongs,
                ignoreSectionsWithoutTitle: this.options.ignoreSectionsWithoutTitle,
            });
        }

        return this.bibleEngine.finalizeVersion(version.id);
    }

    toString() {
        return 'OSIS';
    }

    parseOpeningTag(tag: OsisXmlNode, context: ParserContext) {
        let elementType: TagType = tag.name;
        // the following also means that only `div` tags without a type will
        // have the `DIVISION` type
        if (elementType === 'div' && tag.attributes.type) elementType = tag.attributes.type;
        if (
            (elementType === 'note' && tag.attributes.type === OsisXmlNodeType.CROSS_REFERENCE) ||
            (elementType === 'title' && tag.attributes.type === OsisXmlNodeType.PARALLEL)
        )
            elementType = OsisXmlNodeType.CROSS_REFERENCE;
        // a subtitle inside of a canonical title is part of its text
        const isPartOfCanonicalTitle = elementType === 'title' && this.isInsideCanonicalTitle();
        if (isPartOfCanonicalTitle) tag.attributes.canonical = 'true';
        const stackTag: ITagWithType = { ...tag, type: elementType };

        if (tag.isSelfClosing) {
            context.openedSelfClosingTag = stackTag;
            // stop if this is actually a closing tag
            if (tag.attributes.eID) return;
        } else {
            context.hierarchicalTagStack.push(stackTag);
        }

        if (isInsideIgnoredContent(context)) {
            return;
        }
        if (isPartOfCanonicalTitle || this.isFormattingInCrossReferenceNote(elementType)) return;

        switch (elementType) {
            case OsisXmlNodeName.CATCH_WORD:
            case OsisXmlNodeName.WORK: {
                // is handled in parseTextNode
                break;
            }
            case OsisXmlNodeName.REFERENCE: {
                // references in document-nodes are handled in `parseTextNode`
                if (this.isInsideNoteOrIntroduction()) return;

                if (tag.attributes.osisRef === this.getCurrentOsisVerse()) {
                    Logger.verbose('Ignoring self-referencing cross reference', context);
                    return;
                }
                if (!context.crossRefBuffer) {
                    Logger.verbose('Reference found outside cross ref block', context);
                    return;
                }

                const crossRef: IBibleCrossReference = {
                    key: context.crossRefBuffer?.key,
                    range: tag.attributes.osisRef
                        ? getParsedBookChapterVerseRef(tag.attributes.osisRef)
                        : { bookOsisId: '' },
                };

                context.crossRefBuffer.refs.push(crossRef);
                break;
            }
            case OsisXmlNodeName.OSIS_ROOT: {
                if (!tag.attributes.osisIDWork || !tag.attributes['xml:lang'])
                    throw new OsisParseError(`missing osisIDWork or xml:lang attribute`, context);

                context.version = {
                    uid: tag.attributes.osisIDWork,
                    language: tag.attributes['xml:lang'],
                    title: tag.attributes.osisIDWork,
                    chapterVerseSeparator: ':',
                    ...this.options.versionMeta,
                };

                // we add this special case for the ESV to make the addition of `crossRefBeforePhrase`
                // backwards compatible. we didn't make it the default because most versions put
                // both cross references and notes after the phrase
                if (
                    context.version.uid === 'ESV' &&
                    !this.options.versionMeta?.crossRefBeforePhrase
                )
                    context.version.crossRefBeforePhrase = true;

                break;
            }
            case OsisXmlNodeType.BOOK: {
                const sourceOsisId = tag.attributes.osisID;
                if (sourceOsisId) tag.attributes.osisID = getStandardOsisId(sourceOsisId);
                const bookMeta =
                    sourceOsisId &&
                    (this.options.bookMeta?.get(tag.attributes.osisID!) ||
                        this.options.bookMeta?.get(sourceOsisId));
                // currently we force bookMeta to be provided by the user (since the osis
                // file we are currently working on doesn't have the data in the file)
                if (!bookMeta) {
                    throw new OsisParseError(
                        `book metadata missing for ${tag.attributes.osisID}`,
                        context
                    );
                }

                if (
                    context.books.find((book) => book.book.abbreviation === tag.attributes.osisID)
                ) {
                    throw new OsisParseError(
                        `Duplicate book: book already exists in stack: ${tag.attributes.osisID}`,
                        context
                    );
                }

                if (context.currentBook) {
                    Logger.verbose(
                        `Manually closing book: ${context.currentBook.abbreviation}`,
                        context
                    );
                    this.closeCurrentBook(context, tag);
                }

                const bookNr = context.books.length + 1;

                context.currentBook = {
                    osisId: tag.attributes.osisID!,
                    type: bookNr < 40 ? 'ot' : 'nt',
                    ...bookMeta,
                };

                context.contentContainerStack = [{ type: 'root', contents: [] }];
                context.sectionStack = [];
                delete context.lastPhrase;
                context.currentChapter = 0;
                context.currentVerse = 0;
                break;
            }
            case OsisXmlNodeName.CHAPTER: {
                if (typeof context.currentChapter !== 'number')
                    throw new OsisParseError(`chapter outside a book`, context);
                if (!tag.attributes.osisID)
                    throw new OsisParseError('chapter tag without osisID', context);
                const numbers = tag.attributes.osisID.split('.');
                if (!numbers[1])
                    throw new OsisParseError(
                        `missing chapter in osisId ${tag.attributes.osisID}`,
                        context
                    );
                context.currentChapter++;
                if (+numbers[1] !== context.currentChapter)
                    throw new OsisParseError(
                        `chapter number mismatch ${tag.attributes.osisID}`,
                        context
                    );
                // sometimes there is a verse 1 tag, sometimes not
                context.currentVerse = 1;
                context.currentSubverse = 1;
                context.isCurrentVerseImplicit = true;
                // create paragraph for each chapter for sources without paragraphs and sections
                if (
                    !this.context.hasParagraphsInSourceText &&
                    !this.context.hasSectionsInSourceText &&
                    this.options.autoGenChapterParagraphs
                )
                    startNewParagraph(context);
                break;
            }
            case OsisXmlNodeName.VERSE: {
                context.isCurrentVerseImplicit = false;
                if (typeof context.currentVerse !== 'number') {
                    throw new OsisParseError(`verse outside a chapter`, context);
                }
                if (!tag.attributes.osisID)
                    throw new OsisParseError('verse tag without osisID', context);

                const refs = tag.attributes.osisID.split(' ');
                const numbers = refs[0]!.split('.');
                if (!numbers[1] || !numbers[2])
                    throw new OsisParseError(
                        `missing chapter or verse in osisId ${refs[0]}`,
                        context
                    );

                // sometimes there is a verse 1 tag, sometimes not. sometimes the same verse number
                // has two verse tags when a section splits a verse
                if (+numbers[2] !== 1 && +numbers[2] !== context.currentVerse)
                    context.currentVerse++;
                // sometimes there are skipped verses in versions
                // TODO: does this cause issues when requesting a verse?
                if (context.currentVerse + 1 === +numbers[2]) context.currentVerse++;

                if (+numbers[1] !== context.currentChapter || +numbers[2] !== context.currentVerse)
                    throw new OsisParseError(
                        `numbering mismatch: ${tag.attributes.osisID}`,
                        context
                    );

                if (refs.length > 1) {
                    const numbersEnd = refs[refs.length - 1]!.split('.');
                    if (!numbersEnd[1] || !numbersEnd[2])
                        throw new OsisParseError(
                            `missing chapter in osisId ${refs[refs.length - 1]}`,
                            context
                        );
                    if (+numbersEnd[1] !== context.currentChapter)
                        throw new OsisParseError(
                            `verse spans across chapters is currently not supported: ${tag.attributes.osisID}`,
                            context
                        );

                    // next verses are merged to this one => save information
                    // about this in context and create empty verse before next
                    // verse tag starts
                    context.currentVerseJoinToVersionRef = {
                        bookOsisId: context.currentBook!.osisId,
                        versionChapterNum: +numbersEnd[1],
                        versionVerseNum: +numbersEnd[2],
                    };
                }

                context.currentSubverse = 1;
                break;
            }
            case OsisXmlNodeType.SECTION_MAJOR:
            case OsisXmlNodeType.SECTION:
            case OsisXmlNodeType.SECTION_SUB: {
                startNewSection(context, elementType);
                break;
            }
            case OsisXmlNodeName.PARAGRAPH:
            case OsisXmlNodeType.PARAGRAPH:
            case OsisXmlNodeType.SWORD_PILCROW: {
                startNewParagraph(context);
                break;
            }
            case OsisXmlNodeName.LINE_GROUP:
            case OsisXmlNodeName.LIST:
            case OsisXmlNodeName.TABLE: {
                this.startNewLineGroup();
                break;
            }
            case OsisXmlNodeName.ITEM:
            case OsisXmlNodeName.LINE:
            case OsisXmlNodeName.ROW: {
                // milestone lines (`<l sID/>`) outside any `<lg>` can start before a paragraph does
                const currentContainer = this.getContainerForInlineGroup(context);
                let lineNr =
                    currentContainer.type === 'group' && currentContainer.groupType === 'lineGroup'
                        ? currentContainer.contents.length + 1
                        : 1;
                const lineGroup: IBibleContentGroup<'line'> = {
                    type: 'group',
                    groupType: 'line',
                    modifier: lineNr,
                    contents: [],
                };
                // RADAR: currently only taking into account a second level of indentation here
                //        (the first level is already taken care of by the linegroup)
                if (tag.attributes.level && +tag.attributes.level > 1) {
                    const indentGroup: IBibleContentGroup<'indent'> = {
                        type: 'group',
                        groupType: 'indent',
                        contents: [lineGroup],
                    };

                    currentContainer.contents.push(indentGroup);
                } else currentContainer.contents.push(lineGroup);
                context.contentContainerStack.push(lineGroup);
                break;
            }
            case OsisXmlNodeName.LINEBREAK: {
                if (isBeginningOfSection(context) || isBeginningOfParagraph(context)) {
                    // Ignore unnecessary line breaks at beginning of section,
                    // that occur immediately after a title
                    return;
                }
                switch (tag.attributes.type) {
                    case undefined:
                    case OsisXmlNodeType.NEWLINE:
                    case OsisXmlNodeType.NEWLINE_POETRY: {
                        // without text before it on its line (e.g. after an empty paragraph or line,
                        // or at the start of a chapter) there is nothing to break
                        const phrase = this.getPhraseBeforeLinebreak(context);
                        if (phrase) phrase.linebreak = true;
                        break;
                    }
                    case OsisXmlNodeType.OPTIONAL: {
                        // ignore
                        break;
                    }
                    default:
                        throw new OsisParseError(
                            `unknown lb-tag type: ${tag.attributes.type}`,
                            context
                        );
                }
                break;
            }
            case OsisXmlNodeType.BOOK_INTRODUCTION: {
                if (!context.currentBook || context.currentBook.introduction)
                    throw new OsisParseError(
                        `can't add book introduction: no book or duplicate introduction`,
                        context
                    );
                const content: DocumentRoot = { type: 'root', contents: [] };
                context.currentBook.introduction = content;
                context.contentContainerStack.push(content);
                break;
            }
            case OsisXmlNodeName.NOTE: {
                const content: DocumentRoot = { type: 'root', contents: [] };
                const currentContainer = getCurrentContainer(context);
                if (
                    currentContainer.type === OsisXmlNodeType.SECTION &&
                    tag.attributes.type !== OsisXmlNodeType.EXPLANATION &&
                    currentContainer.contents.length === 0
                ) {
                    Logger.info('saving note as section description', context);
                    currentContainer.description = content;
                } else {
                    const currentPhrase = this.getPhraseForNote(context);
                    context.notePhrase = currentPhrase;
                    const note: IBibleNote = {
                        key: tag.attributes.n,
                        content,
                    };
                    currentPhrase.notes = [...(currentPhrase.notes || []), note];
                }
                context.contentContainerStack.push(content);
                break;
            }
            case OsisXmlNodeType.CROSS_REFERENCE: {
                if (context.crossRefBuffer) {
                    Logger.verbose(
                        `
                            cross reference buffer not cleared, combining with next ref
                            existing refs: ${JSON.stringify(context.crossRefBuffer.refs)}
                            new refs found: ${JSON.stringify(tag.attributes)}
                            `,
                        context
                    );
                    break;
                }
                // the references are collected here and added to their phrase or section at the end, so
                // that they don't get mixed up with those of a previous block
                context.crossRefBuffer = { key: tag.attributes.n, refs: [] };

                if (this.isInsideSectionCrossRefs()) {
                    // a book without sections can still name its parallels
                    if (!getCurrentSection(context))
                        this.startSectionForStandaloneTitle(tag, context);
                } else if (
                    !context.version?.crossRefBeforePhrase &&
                    // references in a note are part of its content
                    !this.isInsideNoteOrIntroduction()
                ) {
                    context.crossRefBuffer.phrase = this.getPhraseForNote(context);
                }
                break;
            }
            case OsisXmlNodeName.WORD: {
                if (tag.isSelfClosing) {
                    // Strongs tags with no inner content are ignored
                    // For example: <w lemma="strong:H3588"/>
                    return;
                }
                if (context.strongsBuffer) {
                    throw new OsisParseError(
                        `
                        Strongs reference buffer was not cleared.
                        existing contents: ${JSON.stringify(context.strongsBuffer)}
                        new strongs tag: ${JSON.stringify(tag.attributes)}
                        `,
                        context
                    );
                }
                if (!tag.attributes.lemma) {
                    // There are some cases where an original language word,
                    // does not have corresponding strongs tags
                    return;
                }
                context.strongsBuffer = parseStrongsNums(tag.attributes.lemma);
                break;
            }
            case OsisXmlNodeName.TITLE: {
                if (isInsideDocumentHeader(context)) {
                    break;
                }
                if (tag.attributes.canonical === 'true') {
                    // if the canonical title is outside of verse 1 (i.e. we set the verse number implicitly on chapter start), we number it as `1.0`
                    if (context.isCurrentVerseImplicit) context.currentSubverse = 0;
                    const titleGroup: IBibleContentGroup<'title'> = {
                        type: 'group',
                        groupType: 'title',
                        contents: [],
                    };
                    const currentContainer = getCurrentContainer(context);
                    if (
                        currentContainer.type !== 'group' ||
                        currentContainer.groupType !== 'paragraph'
                    ) {
                        const paragraph = createParagraph([titleGroup]);
                        currentContainer.contents.push(paragraph);
                    } else currentContainer.contents.push(titleGroup);
                    context.contentContainerStack.push(titleGroup);
                } else if (
                    tag.attributes.type === OsisXmlNodeType.CHAPTER &&
                    tag.attributes.subType === OsisXmlNodeSubType.CHAPTER_LABEL
                ) {
                    const sectionType =
                        tag.attributes.level === 'sub'
                            ? OsisXmlNodeType.SECTION_SUB
                            : OsisXmlNodeType.SECTION;
                    startNewSection(context, sectionType, true);
                } else if (
                    !context.hasSectionsInSourceText &&
                    tag.attributes.type !== OsisXmlNodeType.SCOPE
                ) {
                    // Since titles should always be attached to a section,
                    // versions with titles but not sections need artifical sections
                    const sectionType =
                        tag.attributes.level === 'sub'
                            ? OsisXmlNodeType.SECTION_SUB
                            : OsisXmlNodeType.SECTION;

                    // DISABLED: subsequent titles will now just replace the previous title. the
                    //           concatenated titles looked weird, especially when passages are
                    //           viewed in isolation (if we don't create a new section, a
                    //           subsequent title tag will just be added to the exising title of
                    //           the current section). if we always create a new section on title,
                    //           the higher level sections in the source will be ignored since they
                    //           don't have content. we leave the code here, in case the previous
                    //           behavior is needed in the future.
                    //
                    // const currentSection = getCurrentSection(context);
                    // // we only create a new section if there is no current section or the current one already has content
                    // // (this way subsequent title tags will be concatenated instead of closing and reopening sections)
                    // if (!currentSection || currentSection.contents.length) {
                    startNewSection(context, sectionType);
                    // }
                } else if (this.isStandaloneTitle(tag, context)) {
                    this.startSectionForStandaloneTitle(tag, context);
                }

                // section title is handled in parseTextNode
                break;
            }
            // RADAR: currently only styling selah (type "x-selah") in italic
            case OsisXmlNodeName.FOREIGN_WORD: {
                const currentContainer = this.getContainerForInlineGroup(context);

                const groupItalic: IBibleContentGroup<'italic'> = {
                    type: 'group',
                    groupType: 'italic',
                    contents: [],
                };

                currentContainer.contents.push(groupItalic);
                context.contentContainerStack.push(groupItalic);
                break;
            }
            case OsisXmlNodeName.TRANS_CHANGE: {
                const currentContainer = this.getContainerForInlineGroup(context);
                const groupTransChange: IBibleContentGroup<'translationChange'> = {
                    type: 'group',
                    groupType: 'translationChange',
                    contents: [],
                };
                currentContainer.contents.push(groupTransChange);
                context.contentContainerStack.push(groupTransChange);
                break;
            }
            case OsisXmlNodeName.QUOTE: {
                if (tag.attributes.marker) {
                    const currentContainer = getCurrentContainer(context);
                    const markerPhrase: IBibleContentPhrase = {
                        type: 'phrase',
                        content: tag.attributes.marker,
                        skipSpace: 'after',
                        versionChapterNum: context.currentChapter,
                        versionVerseNum: context.currentVerse,
                        versionSubverseNum: context.currentSubverse,
                    };
                    currentContainer.contents.push(markerPhrase);
                }

                // since some quote span over multiple chapters, opening a quote group leads to a
                // corrupted document structure in a lot of cases. Because of that we currently only
                // create phrases for the quote markers.
                // RADAR: Since having proper quote groups would be preferred to retain the
                // semantic information in BibleEngine we leave the code for creating a group here
                // in case this can be implemented properly at a later stage
                //
                // const quoteGroup: IBibleContentGroup<'quote'> = {
                //     type: 'group',
                //     groupType: 'quote',
                //     // use quoteMarker text as a phrase
                //     contents: [markerPhrase]
                // };
                // currentContainer.contents.push(quoteGroup);
                // context.contentContainerStack.push(quoteGroup);

                break;
            }
            case OsisXmlNodeName.HIGHLIGHT: {
                // An empty `<hi/>` (the ESV_th module puts `<hi type="normal"/>` before notes) has
                // nothing to emphasise; an empty group would hide the phrase a following note
                // attaches to. Its closing event is skipped the same way.
                // Section titles are plain text, a group would end up empty in the section's contents.
                if (tag.isSelfClosing || this.isInsideSectionTitleText()) break;
                const currentContainer = this.getContainerForInlineGroup(context);

                const groupEmphasis: IBibleContentGroup<'emphasis'> = {
                    type: 'group',
                    groupType: 'emphasis',
                    contents: [],
                };

                currentContainer.contents.push(groupEmphasis);
                context.contentContainerStack.push(groupEmphasis);
                break;
            }
            case OsisXmlNodeName.DIVINE_NAME: {
                if (!this.isInsideNonCanonicalTitle()) {
                    const currentContainer = this.getContainerForInlineGroup(context);
                    const groupDivineName: IBibleContentGroup<'divineName'> = {
                        type: 'group',
                        groupType: 'divineName',
                        contents: [],
                    };
                    currentContainer.contents.push(groupDivineName);
                    context.contentContainerStack.push(groupDivineName);
                }
                break;
            }
            case OsisXmlNodeType.BOOK_GROUP:
            case OsisXmlNodeName.CELL:
            case OsisXmlNodeName.DATE:
            case OsisXmlNodeName.DESCRIPTION:
            case OsisXmlNodeName.DIVISION:
            case OsisXmlNodeName.IDENTIFIER:
            case OsisXmlNodeName.INSCRIPTION:
            case OsisXmlNodeName.LANGUAGE:
            case OsisXmlNodeName.MILESTONE:
            case OsisXmlNodeName.NAME:
            case OsisXmlNodeName.OSIS_HEADER:
            case OsisXmlNodeName.PUBLISHER:
            case OsisXmlNodeName.REF_SYSTEM:
            case OsisXmlNodeName.RIGHTS:
            case OsisXmlNodeName.SALUTE:
            case OsisXmlNodeName.SPEAKER:
            case OsisXmlNodeType.SWORD_MILESTONE:
            case OsisXmlNodeName.TEXTUAL_VARIATION:
            case OsisXmlNodeName.TYPE:
            case OsisXmlNodeName.REVISION_DESC:
            case OsisXmlNodeName.VERSION_SCOPE:
            case OsisXmlNodeName.WORD_SEGMENT:
            case OsisXmlNodeName.XML_ROOT: {
                // ignore (until needed)
                break;
            }
            default: {
                if (!elementType || elementType.indexOf('disabled') === -1) {
                    Logger.warning(`unrecognized opening osis xml tag: ${elementType}`, context);
                }
            }
        }
    }

    parseClosingTag(tagName: OsisXmlNodeName, context: ParserContext) {
        if (context.skipClosingTags.length && context.skipClosingTags[0] === tagName) {
            context.skipClosingTags.shift();
            if (context.openedSelfClosingTag) delete context.openedSelfClosingTag;
            return;
        }

        let currentTag: ITagWithType | undefined;
        if (context.openedSelfClosingTag) {
            if (context.openedSelfClosingTag.name !== tagName) {
                throw new OsisParseError(`invalid self closing end tag`, context);
            }
            currentTag = context.openedSelfClosingTag;
            delete context.openedSelfClosingTag;
            // stop if this is actually a starting tag
            if (currentTag.attributes.sID) return;
        } else {
            currentTag = context.hierarchicalTagStack.pop();
        }

        if (!currentTag)
            throw new OsisParseError(`can't find matching tag for closing tag ${tagName}`, context);

        if (isInsideIgnoredContent(context)) {
            return;
        }

        if (this.isFormattingInCrossReferenceNote(currentTag.type)) return;

        let closeTagsAtEnd: OsisXmlNodeName[] = [];
        let startTagsAtEnd: OsisXmlNode[] = [];

        if (currentTag.name !== tagName) {
            // an unclosed quote group?
            // RADAR: since some quote span over multiple chapters, opening a quote group leads to a
            //     corrupted document structure in a lot of cases. The following code blocks try to
            //     fix this automatically. However since this doesn't work reliably, we currently
            //     only create phrases for the quote markers, not groups.
            //     Since having proper quote groups would be preferred (to retain the
            //     semantic information in BibleEngine) we leave this code here
            //     in case this can be implemented properly at a later stage
            if (currentTag.name === OsisXmlNodeName.QUOTE) {
                const quoteContainer = getCurrentContainer(context);
                if (
                    !quoteContainer ||
                    quoteContainer.type !== 'group' ||
                    quoteContainer.groupType !== 'quote'
                )
                    throw new OsisParseError(`expected quote group on top of stack`, context);

                const outerTag = context.hierarchicalTagStack.pop();
                if (!outerTag || outerTag.name !== tagName)
                    throw new OsisParseError(
                        `invalid closing tag: ${tagName} (after second level)`,
                        context
                    );

                const outerContainer =
                    context.contentContainerStack[context.contentContainerStack.length - 2];
                if (
                    !outerContainer ||
                    outerContainer.contents.length !== 1 ||
                    outerContainer.type !== 'group' ||
                    outerContainer.contents[0] !== quoteContainer
                ) {
                    Logger.verbose('closing and reopening quote group', context);
                    // close and restart quote group
                    currentTag = {
                        name: OsisXmlNodeName.QUOTE,
                        type: OsisXmlNodeName.QUOTE,
                        isSelfClosing: false,
                        attributes: {},
                    };
                    context.hierarchicalTagStack.push({
                        name: tagName,
                        type: tagName,
                        isSelfClosing: false,
                        attributes: {},
                    });
                    closeTagsAtEnd.push(tagName);
                    startTagsAtEnd.push({
                        name: OsisXmlNodeName.QUOTE,
                        isSelfClosing: false,
                        attributes: {},
                    });
                } else {
                    Logger.verbose('switching up quote group', context);
                    context.contentContainerStack.pop();
                    context.contentContainerStack.pop();

                    // switch tags in tagStack
                    context.hierarchicalTagStack.push(currentTag);
                    currentTag = outerTag;

                    // switch containers
                    outerContainer.contents = quoteContainer.contents;
                    quoteContainer.contents = [outerContainer];
                    context.contentContainerStack.push(quoteContainer);
                    context.contentContainerStack.push(outerContainer);
                }
            } else if (tagName === OsisXmlNodeName.QUOTE) {
                // closing a quote group with another group still open?
                Logger.verbose('manually closing quote group', context);
                closeTagsAtEnd.push(OsisXmlNodeName.QUOTE);

                context.skipClosingTags.push(currentTag.name);
            } else {
                throw new OsisParseError(`invalid closing tag: ${tagName}`, context);
            }
        }

        switch (currentTag.type) {
            case OsisXmlNodeType.BOOK: {
                if (currentTag.isSelfClosing) {
                    // SWORD modules have self-closing book marker tags
                    return;
                }
                this.closeCurrentBook(context, currentTag);
                break;
            }
            case OsisXmlNodeName.VERSE: {
                if (context.currentVerseJoinToVersionRef) {
                    if (
                        !context.currentVerseJoinToVersionRef.versionVerseNum ||
                        !context.currentVerse
                    )
                        throw new OsisParseError(
                            `can't create verse span, verse number missing`,
                            context
                        );

                    const currentContainer = getCurrentContainer(context);
                    for (
                        let emptyVerse = context.currentVerse + 1;
                        emptyVerse <= context.currentVerseJoinToVersionRef.versionVerseNum;
                        emptyVerse++
                    ) {
                        const emptyPhrase: IBibleContentPhrase = {
                            type: 'phrase',
                            content: '',
                            versionChapterNum:
                                context.currentVerseJoinToVersionRef.versionChapterNum,
                            versionVerseNum: emptyVerse,
                            versionSubverseNum: 1,
                            joinToVersionRefId: generateVersionReferenceId({
                                bookOsisId: context.currentBook!.osisId,
                                versionChapterNum: context.currentChapter,
                                versionVerseNum: context.currentVerse,
                            }),
                        };
                        currentContainer.contents.push(emptyPhrase);
                    }
                    context.currentVerse = context.currentVerseJoinToVersionRef.versionVerseNum;
                    context.currentVerseJoinToVersionRef = undefined;
                }
                break;
            }
            case OsisXmlNodeName.CHAPTER: {
                if (
                    !this.context.hasParagraphsInSourceText &&
                    !this.context.hasSectionsInSourceText &&
                    this.options.autoGenChapterParagraphs
                ) {
                    const paragraph = getCurrentContainer(context);
                    if (
                        paragraph &&
                        paragraph.type === 'group' &&
                        paragraph.groupType === 'paragraph'
                    )
                        closeCurrentParagraph(context);
                }
                break;
            }
            case OsisXmlNodeName.OSIS_ROOT:
            case OsisXmlNodeName.LINEBREAK: {
                // nothing to do
                break;
            }
            case OsisXmlNodeType.SECTION:
            case OsisXmlNodeType.SECTION_MAJOR:
            case OsisXmlNodeType.SECTION_SUB: {
                // we don't end sections from here since there is a bug in one of our
                // files where subSections are ended too early - we now close sections
                // when the next one is started
                break;
            }
            case OsisXmlNodeName.PARAGRAPH:
            case OsisXmlNodeType.PARAGRAPH:
            case OsisXmlNodeType.SWORD_PILCROW: {
                closeCurrentParagraph(context);
                break;
            }
            case OsisXmlNodeName.ITEM:
            case OsisXmlNodeName.LINE:
            case OsisXmlNodeName.ROW: {
                const lineGroup = context.contentContainerStack.pop();
                if (!lineGroup || lineGroup.type !== 'group' || lineGroup.groupType !== 'line') {
                    throw new OsisParseError(`unclean container stack while closing line`, context);
                }
                break;
            }
            case OsisXmlNodeName.LINE_GROUP:
            case OsisXmlNodeName.LIST:
            case OsisXmlNodeName.TABLE: {
                this.closeCurrentLineGroup(context);
                break;
            }
            case OsisXmlNodeType.BOOK_INTRODUCTION:
            case OsisXmlNodeName.NOTE: {
                const note = context.contentContainerStack.pop() as DocumentRoot | undefined;
                if (!note || note.type !== 'root') {
                    throw new OsisParseError(
                        `
                        unclean container stack while closing note or introduction.
                        Found this node type on top of stack: ${JSON.stringify(note)}
                        Tag name to close: ${currentTag.name}
                        Tag attributes: ${JSON.stringify(currentTag.attributes)}
                        Current book introduction: ${JSON.stringify(
                            context.currentBook?.introduction
                        )}
                        `,
                        context
                    );
                }
                // check if note is just a list of reference and if so, convert it to a crossref
                if (
                    // we only convert notes if crossrefs are not shown before the phrase in this
                    // version (otherwise the crossref would look out of place in a lot of cases)
                    !context.version?.crossRefBeforePhrase &&
                    note.contents.length &&
                    // tests the non-existance of anything other than a bible-reference-phrase or a
                    // phrase that is just a punctuation character
                    note.contents.findIndex(
                        (_content) =>
                            !(
                                // any phrase that is a bible reference or just a punctuation character
                                (
                                    (_content.type === 'phrase' || !_content.type) &&
                                    (_content.bibleReference ||
                                        isOnlyCrossReferenceWordOrPunctuation(_content.content))
                                )
                            )
                    ) === -1
                ) {
                    const currentPhrase = context.notePhrase;
                    if (!currentPhrase) {
                        throw new OsisParseError('note without a phrase', context);
                    }
                    const noteIndex = currentPhrase.notes?.findIndex(
                        (noteContainer) => noteContainer.content === note
                    );
                    if (noteIndex === undefined || noteIndex === -1)
                        throw new OsisParseError('note-phrase mismatch', context);

                    const crossRefs = note.contents
                        .filter((_content) => !!(_content as DocumentPhrase).bibleReference)
                        .map((_content) => ({
                            label: (_content as DocumentPhrase).content,
                            range: (_content as DocumentPhrase).bibleReference!,
                        }));

                    if (currentPhrase.crossReferences)
                        currentPhrase.crossReferences.push(...crossRefs);
                    else currentPhrase.crossReferences = crossRefs;

                    currentPhrase.notes!.splice(noteIndex, 1);
                }

                break;
            }
            case OsisXmlNodeType.CROSS_REFERENCE: {
                const buffer = context.crossRefBuffer;
                if (!buffer) break;
                const target =
                    currentTag.name === OsisXmlNodeName.TITLE
                        ? getCurrentSection(context)
                        : buffer.phrase;
                if (target) {
                    target.crossReferences = [...(target.crossReferences || []), ...buffer.refs];
                    delete context.crossRefBuffer;
                } else if (!buffer.refs.length) {
                    Logger.verbose(
                        'Ignoring cross reference block with no actual references',
                        context
                    );
                    delete context.crossRefBuffer;
                }
                // else: `crossRefBeforePhrase`, the references are added to the next phrase
                break;
            }
            case OsisXmlNodeName.TITLE: {
                if (isInsideDocumentHeader(context)) {
                    return;
                }
                if (this.isInsideCanonicalTitle()) return;
                if (currentTag.attributes.canonical === 'true') {
                    const title = context.contentContainerStack.pop();
                    if (!title || title.type !== 'group' || title.groupType !== 'title') {
                        throw new OsisParseError(
                            `unclean container stack while closing title`,
                            context
                        );
                    }
                    if (context.isCurrentVerseImplicit) context.currentSubverse = 1;
                }
                break;
            }
            case OsisXmlNodeName.QUOTE: {
                // since some quote span over multiple chapters, opening a quote group leads to a
                // corrupted document structure in a lot of cases. Because of that we currently only
                // create phrases for the quote markers.
                // RADAR: Since having proper quote groups would be preferred to retain the
                // semantic information in BibleEngine we leave the code for creating a group here
                // in case this can be implemented properly at a later stage

                // const quoteGroup = context.contentContainerStack.pop();
                // if (
                //     !quoteGroup ||
                //     quoteGroup.type !== 'group' ||
                //     quoteGroup.groupType !== 'quote'
                // ) {
                //     if (DEBUG_OUTPUT_ENABLED) console.log(context, quoteGroup);
                //     throw new OsisParseError(`unclean container stack while closing quote`);
                // }

                const currentContainer = getCurrentContainer(context);
                if (currentTag.attributes.marker)
                    currentContainer.contents.push({
                        type: 'phrase',
                        content: currentTag.attributes.marker,
                        versionChapterNum: context.currentChapter,
                        versionVerseNum: context.currentVerse,
                        versionSubverseNum: context.currentSubverse,
                        skipSpace: 'before',
                    });
                break;
            }
            case OsisXmlNodeName.FOREIGN_WORD: {
                const italicGroup = context.contentContainerStack.pop();
                validateGroup(italicGroup, 'italic', context);
                break;
            }
            case OsisXmlNodeName.TRANS_CHANGE: {
                const groupTransChange = context.contentContainerStack.pop();
                validateGroup(groupTransChange, 'translationChange', context);
                break;
            }
            case OsisXmlNodeName.HIGHLIGHT: {
                // an empty `<hi/>` and one in a section title opened no group (see the opening tag)
                if (currentTag.isSelfClosing || this.isInsideSectionTitleText()) break;
                const emphasisGroup = context.contentContainerStack.pop();
                validateGroup(emphasisGroup, 'emphasis', context);
                break;
            }
            case OsisXmlNodeName.DIVINE_NAME: {
                if (!this.isInsideNonCanonicalTitle()) {
                    const divineNameGroup = context.contentContainerStack.pop();
                    validateGroup(divineNameGroup, 'divineName', context);
                }
                break;
            }
            case OsisXmlNodeType.BOOK_GROUP:
            case OsisXmlNodeName.CATCH_WORD:
            case OsisXmlNodeName.COLOPHON:
            case OsisXmlNodeName.REFERENCE:
            case OsisXmlNodeName.WORK: {
                // is handled in parseTextNode
                break;
            }
            case OsisXmlNodeName.WORD: {
                // An empty `<w lemma="..."></w>` (an original-language word with no counterpart in
                // the translation) gets no text node, so nothing consumed its strongs. Drop them,
                // as is already done for self-closing and whitespace-only word tags.
                delete context.strongsBuffer;
                break;
            }
            case OsisXmlNodeName.CELL:
            case OsisXmlNodeName.DATE:
            case OsisXmlNodeName.DESCRIPTION:
            case OsisXmlNodeName.DIVISION:
            case OsisXmlNodeName.IDENTIFIER:
            case OsisXmlNodeName.INSCRIPTION:
            case OsisXmlNodeName.LANGUAGE:
            case OsisXmlNodeName.MILESTONE:
            case OsisXmlNodeName.NAME:
            case OsisXmlNodeName.OSIS_HEADER:
            case OsisXmlNodeName.PUBLISHER:
            case OsisXmlNodeName.REF_SYSTEM:
            case OsisXmlNodeName.RIGHTS:
            case OsisXmlNodeName.SALUTE:
            case OsisXmlNodeName.SPEAKER:
            case OsisXmlNodeType.SWORD_MILESTONE:
            case OsisXmlNodeName.TEXTUAL_VARIATION:
            case OsisXmlNodeName.TYPE:
            case OsisXmlNodeName.REVISION_DESC:
            case OsisXmlNodeName.VERSION_SCOPE:
            case OsisXmlNodeName.WORD_SEGMENT:
            case OsisXmlNodeName.XML_ROOT: {
                // currently ignored
                break;
            }
            default: {
                if (!currentTag.type || currentTag.type.indexOf('disabled') === -1) {
                    Logger.warning(
                        `unrecognized closing osis xml tag: ${currentTag.type}`,
                        context
                    );
                }
            }
        }

        for (const closeTag of closeTagsAtEnd) {
            Logger.verbose(`manually closing ${closeTag}`, context);
            this.parseClosingTag(closeTag, context);
        }
        for (const startTag of startTagsAtEnd) {
            Logger.verbose(`manually starting ${startTag.name}`, context);
            this.parseOpeningTag(startTag, context);
        }
    }

    parseTextNode(text: string, context: ParserContext) {
        if (isInsideIgnoredContent(context)) {
            return;
        }
        const trimmedText = text.trim();
        if (!trimmedText) {
            // Some strongs tags have empty content, since they represent
            // original-language words not present in the translation
            delete context.strongsBuffer;
            return;
        }
        const currentTag = this.getCurrentTag(context);
        const versionUid = this.options.versionMeta?.uid || context.version?.uid;

        if (
            context.hierarchicalTagStack.find((tag) => tag.name === OsisXmlNodeName.REVISION_DESC)
        ) {
            return;
        }
        if (context.hierarchicalTagStack.find((tag) => tag.name === OsisXmlNodeName.WORK)) {
            if (currentTag.name === OsisXmlNodeName.TITLE) {
                if (!context.version)
                    throw new OsisParseError(
                        `can't add version title: version meta missing`,
                        context
                    );
                if (!this.options.versionMeta?.title) context.version.title = text;
            }
            return;
        }
        const isInDocumentNode = this.isInsideNoteOrIntroduction();
        if (
            currentTag.type === OsisXmlNodeType.CROSS_REFERENCE ||
            (!isInDocumentNode &&
                context.crossRefBuffer &&
                currentTag.name === OsisXmlNodeName.REFERENCE) ||
            (!isInDocumentNode && this.isInsideCrossReferenceNote())
        ) {
            // Fix missing osisRefs of the last added reference
            if (
                // the text can be in formatting inside of the reference
                context.hierarchicalTagStack.some(
                    (tag) => tag.name === OsisXmlNodeName.REFERENCE
                ) ||
                (currentTag.name === OsisXmlNodeName.TITLE &&
                    currentTag.attributes.type === OsisXmlNodeType.PARALLEL)
            ) {
                const currentCrossRefContainer = context.crossRefBuffer?.refs;
                if (
                    currentCrossRefContainer &&
                    (this.isInsideSectionCrossRefs() || currentCrossRefContainer?.length)
                ) {
                    const currentCrossRef = currentCrossRefContainer[
                        currentCrossRefContainer.length - 1
                    ]!;
                    // we check if the label was already set. this can happen if we ignored a reference tag earlier
                    // however the parser will still come to this text node which would
                    // overwrite the label of the previous reference in this cross ref group
                    if (!currentCrossRef?.label) {
                        if (currentCrossRef) currentCrossRef.label = trimmedText;
                        if (!currentCrossRef?.range.bookOsisId) {
                            // we remove the ref with the missing range and create new ones (since there can be multiple)
                            currentCrossRefContainer.pop();
                            if (context.bcv && versionUid && context.currentBook?.osisId) {
                                const crossRefs = getReferencesFromText(context.bcv, trimmedText, {
                                    bookOsisId: context.currentBook.osisId,
                                    chapterNum: context.currentChapter,
                                });
                                for (const crossRef of crossRefs) {
                                    currentCrossRefContainer.push({
                                        label: trimmedText.slice(
                                            crossRef.indices[0],
                                            crossRef.indices[1]
                                        ),
                                        range: getBibleReferenceFromParsedReference(
                                            crossRef,
                                            versionUid
                                        ),
                                    });
                                }
                                if (!crossRefs.length) {
                                    if (this.isInsideSectionCrossRefs()) {
                                        this.keepUnparsedSectionRef(trimmedText, context);
                                        return;
                                    }
                                    throw new OsisParseError(
                                        `can't parse references in "${trimmedText}"`,
                                        context
                                    );
                                }
                            }
                        }
                    }
                }
            }
            // else: we ignore content in cross-reference blocks that are not a reference
            return;
        }
        if (currentTag.attributes.type === OsisXmlNodeType.PSALM_BOOK_TITLE) {
            // ignore psalm book titles for now, e.g., 'Book One'
            return;
        }

        let currentContainer = getCurrentContainer(context);

        if (isInDocumentNode) {
            const phrase: DocumentPhrase = {
                type: 'phrase',
                content: trimmedText,
            };
            if (startsWithNoSpaceBeforeChar(trimmedText)) phrase.skipSpace = 'before';
            if (endsWithNoSpaceAfterChar(trimmedText))
                phrase.skipSpace = phrase.skipSpace === 'before' ? 'both' : 'after';

            // Strongs numbers inside notes are not supported
            delete context.strongsBuffer;

            if (currentTag && currentTag.name === OsisXmlNodeName.CATCH_WORD) {
                const group: DocumentGroup<'bold'> = {
                    type: 'group',
                    groupType: 'bold',
                    contents: [phrase],
                };
                currentContainer.contents.push(group);
                return;
            }

            if (
                currentTag &&
                currentTag.name === OsisXmlNodeName.REFERENCE &&
                currentTag.attributes.osisRef
            ) {
                // at this point the UID should be known, either by `versionMeta` or by parsing the xml header
                if (!versionUid) throw new OsisParseError("can't determin version uid", context);
                phrase.bibleReference = {
                    ...getParsedBookChapterVerseRef(currentTag.attributes.osisRef),
                    versionId: undefined,
                    versionUid,
                };
            } else {
                if (context.bcv && context.currentBook) {
                    // at this point the UID should be known, either by `versionMeta` or by parsing the xml header
                    if (!versionUid)
                        throw new OsisParseError("can't determin version uid", context);

                    const refs = getReferencesFromText(context.bcv, trimmedText, {
                        bookOsisId: context.currentBook.osisId,
                        chapterNum: context.currentChapter,
                        language: context.version?.language,
                    });
                    if (refs.length) {
                        currentContainer.contents.push(
                            ...getPhrasesFromParsedReferences(trimmedText, refs, versionUid)
                        );
                        return;
                    }
                }
            }

            currentContainer.contents.push(phrase);

            return;
        }

        if (this.isInsideNonCanonicalTitle()) {
            updateContextWithTitleText(context, currentTag.type, trimmedText);
            return;
        }

        if (!stackHasParagraph(context, currentContainer)) {
            if (this.context.hasParagraphsInSourceText && !context.autoGenMissingParagraphs) {
                throw new OsisParseError(`text outside of paragraph: "${text}"`, context);
            }
            if (!this.context.hasParagraphsInSourceText || context.autoGenMissingParagraphs) {
                currentContainer = startNewParagraph(context);
            }
        }

        if (!context.currentChapter || !context.currentVerse) {
            throw new OsisParseError(`phrase without chapter or verse: ${text}`, context);
        }

        const phrase: IBibleContentPhrase = {
            type: 'phrase',
            content: trimmedText,
            versionChapterNum: context.currentChapter,
            versionVerseNum: context.currentVerse,
            versionSubverseNum: context.currentSubverse,
        };
        if (startsWithNoSpaceBeforeChar(trimmedText)) phrase.skipSpace = 'before';
        if (endsWithNoSpaceAfterChar(trimmedText))
            phrase.skipSpace = phrase.skipSpace === 'before' ? 'both' : 'after';
        if (context.crossRefBuffer) {
            if (context.version?.crossRefBeforePhrase && context.crossRefBuffer.refs.length)
                phrase.crossReferences = context.crossRefBuffer.refs;
            delete context.crossRefBuffer;
        }
        if (context.strongsBuffer) {
            phrase.strongs = context.strongsBuffer;
            delete context.strongsBuffer;
        }
        if (context.currentVerseJoinToVersionRef) {
            phrase.joinToVersionRefId = generateVersionReferenceId(
                context.currentVerseJoinToVersionRef
            );
        }
        if (currentTag?.name === OsisXmlNodeName.WORD) context.wordPhrase = phrase;
        currentContainer.contents.push(phrase);
        context.lastPhrase = phrase;
    }

    /**
     * The container for a group inside the text (a line, emphasis, a divine name). Where no
     * paragraph is open, e.g. after an empty `<p/>` that only marks a break, one is generated now so
     * that it wraps the group: generated later, from the group's first text, it would sit inside the
     * group and break closing it.
     */
    private getContainerForInlineGroup(context: ParserContext) {
        return this.isInsideNoteOrIntroduction() || this.isInsideNonCanonicalTitle()
            ? getCurrentContainer(context)
            : this.getContainerInParagraph(context);
    }

    private getContainerInParagraph(context: ParserContext) {
        const currentContainer = getCurrentContainer(context);
        const canGenerate = !context.hasParagraphsInSourceText || context.autoGenMissingParagraphs;
        return canGenerate && !stackHasParagraph(context, currentContainer)
            ? startNewParagraph(context)
            : currentContainer;
    }

    /**
     * Whether a title in a source with sections is not the title of a section element, like the
     * speakers in Song of Songs. It needs a section of its own: otherwise it has none, or would be
     * added to the title of the section before it.
     */
    private isStandaloneTitle(tag: OsisXmlNode, context: ParserContext) {
        if (
            tag.attributes.type === OsisXmlNodeType.SCOPE ||
            tag.attributes.type === OsisXmlNodeType.PARALLEL ||
            tag.attributes.type === OsisXmlNodeType.PSALM_BOOK_TITLE ||
            this.isInsideNoteOrIntroduction()
        )
            return false;
        const section = getCurrentSection(context);
        if (!section || hasPhrase(section.contents)) return true;
        // in SWORD modules the section element often ends after its title, before its text
        const isInsideSectionElement = context.hierarchicalTagStack.some(
            ({ type }) =>
                type === OsisXmlNodeType.SECTION_MAJOR ||
                type === OsisXmlNodeType.SECTION ||
                type === OsisXmlNodeType.SECTION_SUB
        );
        return !!section.title && !isInsideSectionElement && section !== context.titleSection;
    }

    private startSectionForStandaloneTitle(tag: OsisXmlNode, context: ParserContext) {
        const section = getCurrentSection(context);
        const currentType = context.sectionStack[context.sectionStack.length - 1];
        let sectionType: OsisSection;
        if (section && currentType && section === context.titleSection) sectionType = currentType;
        else if (
            tag.attributes.level === 'sub' ||
            (section && currentType !== OsisXmlNodeType.SECTION_MAJOR)
        )
            sectionType = OsisXmlNodeType.SECTION_SUB;
        else sectionType = OsisXmlNodeType.SECTION;

        // starting a section closes all groups, but the source is still inside of these
        const openGroups = context.contentContainerStack.flatMap((container) =>
            container.type === 'group' ? [container.groupType] : []
        );
        startNewSection(context, sectionType);
        context.titleSection = getCurrentSection(context);
        if (
            openGroups.includes('paragraph') &&
            !stackHasParagraph(context, getCurrentContainer(context))
        )
            startNewParagraph(context);
        if (openGroups.includes('lineGroup')) this.startNewLineGroup();
    }

    /**
     * Keeps the text of a parallel title that is no reference we can read, such as the "Psalms 1–41"
     * under "Book I" or a book name in a language the parser doesn't know, as the section's subtitle.
     * The punctuation around `<reference>` elements is dropped.
     */
    private keepUnparsedSectionRef(text: string, context: ParserContext) {
        const section = getCurrentSection(context);
        if (!section || !/[\p{L}\p{N}]/u.test(text)) return;
        section.subTitle = section.subTitle ? `${section.subTitle} ${text}` : text;
    }

    /**
     * The phrase a note belongs to: the text before it in the same verse. A note that opens its verse,
     * or is all there is of it, gets an empty phrase, since attaching it to the text before would put
     * it in the previous verse.
     */
    private getPhraseForNote(context: ParserContext): IBibleContentPhrase {
        const isInCurrentVerse = (phrase: IBibleContentPhrase) =>
            phrase.versionChapterNum === context.currentChapter &&
            phrase.versionVerseNum === context.currentVerse;

        // at the very start of a book or section the phrase needs a paragraph first
        const container = getCurrentContainer(context);
        const isStart =
            !container.contents.length &&
            (container.type === 'section' || context.contentContainerStack.length === 1);
        const currentPhrase =
            !isStart && (this.getCurrentPhrase(context) as IBibleContentPhrase | false);
        if (currentPhrase && isInCurrentVerse(currentPhrase)) return currentPhrase;
        // the text can be in a paragraph that has ended
        if (!currentPhrase && context.lastPhrase && isInCurrentVerse(context.lastPhrase))
            return context.lastPhrase;

        const emptyPhrase: IBibleContentPhrase = {
            type: 'phrase',
            content: '',
            versionChapterNum: context.currentChapter,
            versionVerseNum: context.currentVerse,
            versionSubverseNum: context.currentSubverse,
        };
        this.getContainerInParagraph(context).contents.push(emptyPhrase);
        return emptyPhrase;
    }

    startNewLineGroup() {
        let currentContainer = getCurrentContainer(this.context);

        const lineGroupGroup: IBibleContentGroup<'lineGroup'> = {
            type: 'group',
            groupType: 'lineGroup',
            contents: [],
        };

        if (currentContainer.type !== 'group' || currentContainer.groupType !== 'paragraph') {
            const paragraph = createParagraph([lineGroupGroup]);
            currentContainer.contents.push(paragraph);
        } else currentContainer.contents.push(lineGroupGroup);
        this.context.contentContainerStack.push(lineGroupGroup);
    }

    closeCurrentLineGroup(context: ParserContext) {
        const lineGroup = this.context.contentContainerStack.pop();
        if (!lineGroup || lineGroup.type !== 'group' || lineGroup.groupType !== 'lineGroup')
            throw new OsisParseError(`unclean container stack while closing lineGroup`, context);
    }

    closeCurrentBook(context: ParserContext, bookTag: OsisXmlNode) {
        if (!context.currentBook) {
            Logger.error(
                `can't close book: no content. Triggered by tag: ${JSON.stringify(
                    bookTag?.attributes
                )}`,
                context
            );
            return;
        }
        const rootContainer = context.contentContainerStack[0];
        if (rootContainer?.type !== 'root')
            throw new OsisParseError(`book content has no root`, context);
        context.books.push({
            book: context.currentBook,
            contents: rootContainer.contents,
        });
        delete context.currentBook;
    }

    getCurrentTag(context: ParserContext) {
        if (!context.hierarchicalTagStack.length) {
            throw new OsisParseError(`unexpected empty tag stack`, context);
        }
        return context.hierarchicalTagStack[context.hierarchicalTagStack.length - 1]!;
    }

    /** The text a line break comes after, if there is any on its line. */
    private getPhraseBeforeLinebreak(context: ParserContext) {
        const stack = context.contentContainerStack;
        for (let i = stack.length - 1; i >= 0; i--) {
            const { contents } = stack[i]!;
            // further out, the last content is the container we come from
            const before = i === stack.length - 1 ? contents : contents.slice(0, -1);
            let last = before[before.length - 1];
            if (last) {
                while (last && 'contents' in last) last = last.contents[last.contents.length - 1];
                return last as IBibleContentPhrase | undefined;
            }
            // only formatting can start in the middle of a line
            const container = stack[i]!;
            if (
                container.type !== 'group' ||
                ['paragraph', 'line', 'lineGroup', 'indent'].includes(container.groupType)
            )
                return undefined;
        }
        return undefined;
    }

    /** The last phrase of the current container. An empty container gets an empty phrase. */
    getCurrentPhrase(context: ParserContext) {
        const currentContainer = getCurrentContainer(context);
        if (
            currentContainer.type === 'section' ||
            currentContainer.type === 'group' ||
            currentContainer.type === 'root'
        ) {
            let lastContent = currentContainer.contents[currentContainer.contents.length - 1];
            if (!lastContent) {
                const containerType = (currentContainer as any).groupType || currentContainer.type;
                Logger.verbose(`creating empty phrase inside ${containerType}`, context);
                const emptyPhrase: IBibleContentPhrase = {
                    type: 'phrase',
                    content: '',
                    versionChapterNum: context.currentChapter,
                    versionVerseNum: context.currentVerse,
                    versionSubverseNum: context.currentSubverse,
                };
                currentContainer.contents.push(emptyPhrase);
                return emptyPhrase;
            }
            while (
                lastContent &&
                (lastContent.type === 'section' || lastContent.type === 'group')
            ) {
                lastContent = lastContent.contents[lastContent.contents.length - 1];
            }
            if (lastContent && (!lastContent.type || lastContent.type === 'phrase'))
                return lastContent;
        }

        return false;
    }

    private isInsideCanonicalTitle() {
        return this.context.hierarchicalTagStack.some(
            (tag) => tag.name === OsisXmlNodeName.TITLE && tag.attributes.canonical === 'true'
        );
    }

    private isInsideCrossReferenceNote() {
        return this.context.hierarchicalTagStack.some(
            (tag) =>
                tag.name === OsisXmlNodeName.NOTE &&
                tag.attributes.type === OsisXmlNodeType.CROSS_REFERENCE
        );
    }

    /**
     * Only the references of a cross reference note are kept. Formatting in it must not open groups,
     * since these would be added to the Bible text around the note.
     */
    private isFormattingInCrossReferenceNote(type: TagType) {
        return (
            type !== OsisXmlNodeType.CROSS_REFERENCE &&
            type !== OsisXmlNodeName.REFERENCE &&
            type !== OsisXmlNodeName.NOTE &&
            this.isInsideCrossReferenceNote() &&
            !this.isInsideNoteOrIntroduction()
        );
    }

    isInsideNoteOrIntroduction() {
        return this.context.hierarchicalTagStack.find(
            (tag) =>
                (tag.name === OsisXmlNodeName.NOTE &&
                    tag.attributes.type !== OsisXmlNodeType.CROSS_REFERENCE) ||
                tag.type === OsisXmlNodeType.BOOK_INTRODUCTION
        );
    }

    /** unlike the text of a note in a section title, which is content of its own */
    isInsideSectionTitleText() {
        return !!this.isInsideNonCanonicalTitle() && !this.isInsideNoteOrIntroduction();
    }

    isInsideNonCanonicalTitle() {
        return this.context.hierarchicalTagStack.find(
            (tag) =>
                tag.name === OsisXmlNodeName.TITLE &&
                (!tag.attributes.canonical || tag.attributes.canonical === 'false')
        );
    }

    isInsideSectionCrossRefs() {
        return this.context.hierarchicalTagStack.find(
            (tag) =>
                tag.name === OsisXmlNodeName.TITLE &&
                tag.attributes.type === OsisXmlNodeType.PARALLEL
        );
    }

    getCurrentOsisVerse() {
        return `${this.context.currentBook?.osisId}.${this.context.currentChapter}.${this.context.currentVerse}`;
    }
}
