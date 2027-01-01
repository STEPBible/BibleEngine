import assert from 'node:assert/strict';
import test from 'node:test';
import { BOOK_DATA, getOsisIdFromBookGenericId } from '@bible-engine/core';

test('every book id leads back to its book', () => {
    for (const [osisId, { genericId }] of Object.entries(BOOK_DATA))
        assert.equal(getOsisIdFromBookGenericId(genericId), osisId);
});
