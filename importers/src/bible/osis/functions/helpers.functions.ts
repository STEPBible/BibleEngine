import { getStandardOsisId } from '../../../shared/helpers.functions.js';
import { IBibleContent, IBibleReferenceRange } from '@bible-engine/core';
import { OsisXmlNodeName, OsisXmlNodeType } from '../../../shared/osisTypes.js';
import { ParserContext } from '../entities/ParserContext.js';
import { OsisParseError } from '../errors/OsisParseError.js';

export function getParsedBookChapterVerseRef(osisRef: string): IBibleReferenceRange {
    const firstVerse = osisRef.split('-')[0]!.split('.');
    const bookOsisId = getStandardOsisId(firstVerse[0]!);
    const versionChapterNum = Number(firstVerse[1]);
    const range: IBibleReferenceRange = {
        bookOsisId,
        versionChapterNum,
    };
    if (firstVerse[2]) range.versionVerseNum = +firstVerse[2];
    const hasMultipleVerses = osisRef.split('-').length === 2;
    if (hasMultipleVerses) {
        const secondVerse = osisRef.split('-')[1]!.split('.');
        if (secondVerse[1]) range.versionChapterEndNum = Number(secondVerse[1]);
        if (secondVerse[2]) range.versionVerseEndNum = Number(secondVerse[2]);
    }
    return range;
}

export function getCurrentContainer(context: ParserContext) {
    if (!context.contentContainerStack.length) {
        throw new OsisParseError(`missing root container`, context);
    }
    return context.contentContainerStack[context.contentContainerStack.length - 1]!;
}

export function isBeginningOfSection(context: ParserContext) {
    const currentContainer = getCurrentContainer(context);
    return currentContainer.type === 'section' && !currentContainer.contents.length;
}

export function hasPhrase(contents: IBibleContent[]): boolean {
    return contents.some(
        (item) => !('contents' in item) || hasPhrase(item.contents)
    );
}

export function isInsideDocumentHeader(context: ParserContext) {
    return context.hierarchicalTagStack.find((tag) => tag.name === OsisXmlNodeName.OSIS_HEADER);
}

export function isInsideIgnoredContent(context: ParserContext) {
    const IGNORED_METADATA_TAGS = [OsisXmlNodeName.REVISION_DESC];
    return !!context.hierarchicalTagStack.find(
        (tag) =>
            IGNORED_METADATA_TAGS.includes(tag.name) ||
            // since we display notes/crossRefs links directly at the text, we don't need to display the reference at the beginning of the note
            (tag.name === OsisXmlNodeName.REFERENCE && (
                (tag.attributes.type === OsisXmlNodeType.ANNOTATE_REF && !tag.attributes.osisRef) ||
                tag.attributes.type === OsisXmlNodeType.SOURCE
            ))
    );
}
