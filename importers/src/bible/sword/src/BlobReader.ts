import { Inflate } from 'pako';

import * as types from './types.js';

/**
 * Converts blobs to XML.
 */
export default class BlobReader {
    static getXMLforChapter(
        testamentBlob: Uint8Array,
        positions: types.ChapterPosition[],
        verses: types.VerseMetadata[],
        encoding: BufferEncoding
    ): types.ChapterXML {
        if (!verses[0]) throw new Error(`empty verses array passed to 'getXMLforChapter'`);
        const { chapter } = verses[0];
        if (!positions[chapter - 1]) {
            throw new Error(`can't find chapter ${chapter} in this module`);
        }
        // Assumption is that all verses must have same chapter
        const position = positions[chapter - 1]!;
        // Block positions locate compressed data, while `startPos` and the verse positions are
        // offsets into the decompressed text, so a whole block has to be inflated before slicing.
        const blocks = new Map<number, Uint8Array>();
        const getBlock = (blockStartPos: number, blockLength: number) => {
            let block = blocks.get(blockStartPos);
            if (!block) {
                block = this.decompressBlob(
                    testamentBlob.slice(blockStartPos, blockStartPos + blockLength)
                );
                blocks.set(blockStartPos, block);
            }
            return block;
        };

        const introText =
            position.introStartPos < position.startPos
                ? this.blobToString(
                      getBlock(position.bookStartPos, position.blockLength).slice(
                          position.introStartPos,
                          position.startPos
                      ),
                      encoding
                  )
                : '';
        const renderedVerses: types.VerseXML[] = [];

        // Extract XML from each verse
        verses.forEach((verse: types.VerseMetadata) => {
            const versePosition = position.verses[verse.verse - 1];
            // A verse without text has no block.
            const verseXML = versePosition?.length
                ? this.getXMLforVerse(
                      verse,
                      position.startPos,
                      positions,
                      getBlock(
                          versePosition.blockStartPos ?? position.bookStartPos,
                          versePosition.blockLength ?? position.blockLength
                      ),
                      encoding
                  )
                : '';
            renderedVerses.push({ text: verseXML, verse: verse.verse });
        });

        const chapterXML: types.ChapterXML = {
            intro: introText,
            verses: renderedVerses,
        };

        return chapterXML;
    }

    static getXMLforVerse(
        verse: types.VerseMetadata,
        startPos: number,
        positions: types.ChapterPosition[],
        blob: Uint8Array,
        encoding: BufferEncoding
    ) {
        if (!positions[verse.chapter - 1] || !positions[verse.chapter - 1]!.verses[verse.verse - 1])
            throw new Error(
                `missing chapter positions for chapter ${verse.chapter - 1} and verse ${
                    verse.verse - 1
                }`
            );
        const verseStart =
            startPos + positions[verse.chapter - 1]!.verses[verse.verse - 1]!.startPos;
        const verseEnd = verseStart + positions[verse.chapter - 1]!.verses[verse.verse - 1]!.length;
        return this.blobToString(blob.slice(verseStart, verseEnd), encoding);
    }

    static blobToString(blob: Uint8Array, encoding: BufferEncoding) {
        return Buffer.from(blob).toString(encoding);
    }

    static decompressBlob(blob: Uint8Array): Uint8Array {
        const inflator = new Inflate();
        const array = new Uint8Array(blob);
        inflator.push(array, true);
        if (inflator.err) {
            throw new Error(`Failed to decompress blob, inflator error: ${inflator.err}`);
        }
        if (!inflator.result) {
            throw new Error(`pako failed to decompress blob, invalid result`);
        }
        const decompressedBlob = inflator.result as Uint8Array;
        return decompressedBlob;
    }
}
