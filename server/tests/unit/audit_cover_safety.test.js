/**
 * QUIRO — Audit Script Safety & Non-Destructive Decision Unit Tests
 *
 * Verifies:
 * 1. validateAuditSafetyGuard rejects non-'quiro' DBs, missing --confirm-production, and conflicting flags.
 * 2. decideCoverAction NEVER clears an existing cover on TEMPORARY_UNAVAILABLE (timeout, 429, 500, DNS).
 * 3. decideCoverAction preserves CONFIRMED_INVALID unless allowClearInvalid=true is explicitly passed.
 * 4. decideCoverAction preserves existing reachable covers and never overwrites with unverified candidates.
 */

const assert = require('assert');
const { validateAuditSafetyGuard, decideCoverAction, applyAuditStats } = require('../../scripts/audit_and_fix_covers');

let passed = 0;
function check(cond, name) {
    assert(cond, `FAILED: ${name}`);
    console.log(`  [PASS] ${name}`);
    passed++;
}

console.log('============================================================');
console.log('QUIRO Audit Script Safety & Cover Decision Unit Tests');
console.log('============================================================');

// 1. Database & CLI flag safety guards
check((() => {
    try { validateAuditSafetyGuard({ dbName: 'quiro_test', dryRun: true, confirmProduction: false }); return false; }
    catch (e) { return e.message.includes('SAFETY GUARD ABORT'); }
})(), 'Aborts when connected DB is not quiro');

check((() => {
    try { validateAuditSafetyGuard({ dbName: 'quiro', dryRun: false, confirmProduction: false }); return false; }
    catch (e) { return e.message.includes('--confirm-production'); }
})(), 'Aborts APPLY mode without --confirm-production');

check((() => {
    try { validateAuditSafetyGuard({ dbName: 'quiro', dryRun: true, confirmProduction: true }); return false; }
    catch (e) { return e.message.includes('Cannot combine --dry-run and --confirm-production'); }
})(), 'Aborts conflicting --dry-run and --confirm-production');

validateAuditSafetyGuard({ dbName: 'quiro', dryRun: true, confirmProduction: false });
check(true, 'Allows quiro in DRY-RUN mode');

validateAuditSafetyGuard({ dbName: 'quiro', dryRun: false, confirmProduction: true });
check(true, 'Allows quiro in APPLY mode with --confirm-production');

// 2. Non-destructive cover decision checks
const existingUrl = 'https://covers.openlibrary.org/b/id/12345-L.jpg';

for (const reason of ['The operation was aborted', 'http_429', 'http_500', 'getaddrinfo ENOTFOUND']) {
    const res = decideCoverAction({
        prevUrl: existingUrl,
        prevIsPlaceholder: false,
        resolved: { status: 'UNRESOLVED', reason: 'no_strictly_verified_cover_found' },
        existingCheck: { ok: false, permanent: false, classification: 'TEMPORARY_UNAVAILABLE', reason },
        allowClearInvalid: true // Even with clear flag enabled, temporary failures MUST preserve!
    });
    check(res.action === 'KEEP' && res.newUrl === existingUrl && res.status === 'INCONCLUSIVE_VERIFICATION_PRESERVED', `Preserves existing cover on temporary failure (${reason})`);
}

// 3. Confirmed invalid (404 / bad content-type) preserved by default, cleared only with explicit flag
const invPreserved = decideCoverAction({
    prevUrl: existingUrl,
    prevIsPlaceholder: false,
    resolved: { status: 'UNRESOLVED' },
    existingCheck: { ok: false, permanent: true, classification: 'CONFIRMED_INVALID', reason: 'http_404' },
    allowClearInvalid: false
});
check(invPreserved.action === 'KEEP' && invPreserved.newUrl === existingUrl && invPreserved.status === 'CONFIRMED_INVALID_PRESERVED_REQUIRES_CLEAR_FLAG', 'Preserves confirmed 404 cover unless --clear-confirmed-invalid is explicitly set');

const invCleared = decideCoverAction({
    prevUrl: existingUrl,
    prevIsPlaceholder: false,
    resolved: { status: 'UNRESOLVED' },
    existingCheck: { ok: false, permanent: true, classification: 'CONFIRMED_INVALID', reason: 'http_404' },
    allowClearInvalid: true
});
check(invCleared.action === 'CLEAR' && invCleared.newUrl === '' && invCleared.status === 'CONFIRMED_INVALID_CLEARED_TO_FALLBACK', 'Clears confirmed 404 cover only when allowClearInvalid=true');

// 4. Preserves existing verified cover even when a different candidate resolves
const preserveVerified = decideCoverAction({
    prevUrl: existingUrl,
    prevIsPlaceholder: false,
    resolved: { status: 'VERIFIED', coverUrl: 'https://covers.openlibrary.org/b/id/99999-L.jpg', source: 'openlibrary-search' },
    existingCheck: { ok: true, classification: 'VERIFIED_IMAGE' },
    allowClearInvalid: false
});
check(preserveVerified.action === 'KEEP' && preserveVerified.newUrl === existingUrl && preserveVerified.status === 'PRESERVED_EXISTING_VERIFIED_COVER', 'Preserves existing reachable non-placeholder cover');

// 5. Restores missing cover when resolved is VERIFIED
const restoreEmpty = decideCoverAction({
    prevUrl: '',
    prevIsPlaceholder: false,
    resolved: { status: 'VERIFIED', coverUrl: 'https://covers.openlibrary.org/b/id/99999-L.jpg', source: 'openlibrary-isbn' },
    existingCheck: null,
    allowClearInvalid: false
});
check(restoreEmpty.action === 'SET' && restoreEmpty.newUrl === 'https://covers.openlibrary.org/b/id/99999-L.jpg', 'Sets verified cover when existing cover_image is empty');

// 6. Audit statistics accuracy across all decision categories
function makeEmptyStats(totalBooks) {
    return {
        totalBooks,
        uniqueGroups: totalBooks,
        verifiedExact: 0,
        corrected: 0,
        brokenRemoved: 0,
        missingOrFallback: 0,
        uncertain: 0,
        syntheticSkipped: 0
    };
}

const s = makeEmptyStats(12);
const allDecisions = [
    'VERIFIED_EXACT',
    'PRESERVED_EXISTING_VERIFIED_COVER',
    'PRESERVED_REACHABLE_COVER',
    'CORRECTED_COVER',
    'FIXED_PLACEHOLDER',
    'INCONCLUSIVE_VERIFICATION_PRESERVED',
    'CONFIRMED_INVALID_PRESERVED_REQUIRES_CLEAR_FLAG',
    'PLACEHOLDER_PRESERVED_REQUIRES_CLEAR_FLAG',
    'CONFIRMED_INVALID_CLEARED_TO_FALLBACK',
    'PLACEHOLDER_CLEARED_TO_FALLBACK',
    'MISSING_FALLBACK',
    'SYNTHETIC_FALLBACK'
];
for (const status of allDecisions) {
    applyAuditStats(s, status);
}
check(s.verifiedExact === 5, 'verifiedExact counts only verified/corrected/reachable covers (5)');
check(s.corrected === 2, 'corrected counts CORRECTED_COVER + FIXED_PLACEHOLDER (2)');
check(s.uncertain === 3, 'uncertain counts inconclusive/preserved-invalid/preserved-placeholder (3)');
check(s.brokenRemoved === 2, 'brokenRemoved counts cleared invalid + cleared placeholder (2)');
check(s.syntheticSkipped === 1, 'syntheticSkipped counts SYNTHETIC_FALLBACK (1)');
check(s.missingOrFallback === 4, 'missingOrFallback counts cleared + missing + synthetic (4)');
check(s.verifiedExact + s.uncertain + s.missingOrFallback === s.totalBooks, 'Every book falls into exactly one primary bucket (5 + 3 + 4 = 12)');

console.log(`\nALL ${passed}/${passed} AUDIT SAFETY UNIT TESTS PASSED`);
