import {
    IBibleVersion,
    BookWithContentForInput,
    IBibleBook,
    IBibleContentPhrase,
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
        refs?: IBibleCrossReference[];
    };
    strongsBuffer?: string[];
    /** the phrase of the `<w>` being read */
    wordPhrase?: IBibleContentPhrase;
    /** the phrase of the `<w>` that just closed, until anything else is read */
    joinableWord?: IBibleContentPhrase;
    /** that phrase once the next `<w>` has opened, until its text shows whether they touch */
    wordToJoin?: IBibleContentPhrase;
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
    hasSectionsInSourceText: boolean;
    hasParagraphsInSourceText: boolean;
    autoGenMissingParagraphs?: boolean;
    bcv?: BibleReferenceParser;
}
