import {
    IBibleVersion,
    BookWithContentForInput,
    IBibleBook,
    IBibleContentPhrase,
    IBibleContentSection,
    IBibleCrossReference,
    IBibleReference,
    BibleReferenceParser,
} from '@bible-engine/core';
import { OsisXmlNodeType } from '../../../shared/osisTypes.js';
import { ParserStackItem, TagType, ITagWithType } from './../types.js';

export class ParserContext {
    version?: IBibleVersion;
    books: BookWithContentForInput[] = [];
    currentBook?: IBibleBook;
    currentChapter?: number;
    currentVerse?: number;
    isCurrentVerseImplicit?: boolean;
    currentSubverse?: number;
    crossRefBuffer?: {
        key?: string;
        refs: IBibleCrossReference[];
        /** the phrase the references belong to, unless they belong to a section or the next phrase */
        phrase?: IBibleContentPhrase;
    };
    strongsBuffer?: string[];
    /** the phrase of the `<w>` being read */
    wordPhrase?: IBibleContentPhrase;
    /** the phrase of the `<w>` that just closed, until anything else is read */
    joinableWord?: IBibleContentPhrase;
    /** that phrase once the next `<w>` has opened, until its text shows whether they touch */
    wordToJoin?: IBibleContentPhrase;
    /** the last phrase of the Bible text, which may be in a paragraph that has ended */
    lastPhrase?: IBibleContentPhrase;
    /** the phrase that holds the note being read */
    notePhrase?: IBibleContentPhrase;
    contentContainerStack: ParserStackItem[] = [];
    hierarchicalTagStack: ITagWithType[] = [];
    currentVerseJoinToVersionRef?: IBibleReference;
    openedSelfClosingTag?: ITagWithType;
    skipClosingTags: TagType[] = [];
    sectionStack: (
        | OsisXmlNodeType.SECTION_MAJOR
        | OsisXmlNodeType.SECTION
        | OsisXmlNodeType.SECTION_SUB
    )[] = [];
    /** the last section that was started for a title outside of the source's section elements */
    titleSection?: IBibleContentSection;
    hasSectionsInSourceText: boolean;
    hasParagraphsInSourceText: boolean;
    autoGenMissingParagraphs?: boolean;
    bcv?: BibleReferenceParser;
}
