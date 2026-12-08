/**
 * QUIRO — Automated Cover Verification Service Unit Tests
 *
 * Verifies:
 * 1. Exact title + author matching works.
 * 2. ISBN matches are prioritized over search fallback.
 * 3. Incorrect / mismatched API results (wrong author, wrong volume, study guides) are rejected.
 * 4. Missing covers return UNRESOLVED gracefully without assigning unrelated covers.
 * 5. Returned URLs are upgraded to HTTPS and validated as real images.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    CoverVerificationService,
    stripCandidateParentheticals,
    isTitleMatch,
    isAuthorMatch,
    isStrictBookMatch,
    hasConflictingVolume
} = require('../../services/coverVerificationService');

function makeMockResponse({ ok = true, status = 200, headers = {}, jsonData = null }) {
    return {
        ok,
        status,
        headers: {
            get: (key) => headers[key.toLowerCase()] || null
        },
        json: async () => jsonData
    };
}

async function runTests() {
    let passed = 0;
    const check = (cond, name) => {
        assert(cond, `FAILED: ${name}`);
        console.log(`  [PASS] ${name}`);
        passed++;
    };

    console.log('============================================================');
    console.log('QUIRO Cover Verification Service Unit Tests');
    console.log('============================================================');

    // 1. Title & Author Matching
    check(isTitleMatch('The Great Gatsby', 'The Great Gatsby'), 'Exact title matches');
    check(isTitleMatch('The Great Gatsby (Edition 7)', 'The Great Gatsby'), 'Edition suffix stripped for title match');
    check(isTitleMatch('Fault in Our Stars', 'The Fault in Our Stars'), 'Leading article tolerance matches');
    check(isTitleMatch('Introduction to Algorithms (CLRS)', 'Introduction to Algorithms'), 'CLRS suffix stripped for title match');
    check(isTitleMatch('Mistborn: The Final Empire', 'Mistborn', 'The Final Empire'), 'Main title + subtitle matches');
    check(isTitleMatch('Mistborn: The Final Empire', 'The Final Empire'), 'Subtitle after colon matches');
    check(isTitleMatch('Percy Jackson and the Lightning Thief', 'The Lightning Thief'), 'Series connector "and the" matches');
    check(isTitleMatch('The Republic', 'The Republic (Penguin Classics)'), 'Candidate publisher parenthetical stripped');
    check(stripCandidateParentheticals('Death Note (Volume 2)') === 'Death Note (Volume 2)', 'Preserves volume parentheticals');
    check(stripCandidateParentheticals('The Republic (Penguin Classics)') === 'The Republic', 'Strips publisher parentheticals');
    check(!isTitleMatch('Verity', 'Summary of Verity by Colleen Hoover'), 'Study guide / summary modifier rejected');
    check(!isTitleMatch('Dune', 'Dune: The Movie Tie-In'), 'Movie tie-in modifier rejected');
    check(!isTitleMatch('Atomic Habits', 'Atomic Habits: The Companion'), 'Companion modifier rejected');
    check(!isTitleMatch('Atomic Habits', 'Atomic Habits Workbook'), 'Workbook modifier rejected');
    check(!isTitleMatch('The Great Gatsby: The Complete Edition', 'The Complete Edition'), 'Generic subtitle after colon rejected');
    check(!isTitleMatch('Percy Jackson and the Complete Edition', 'The Complete Edition'), 'Generic series connector suffix rejected');
    check(!isTitleMatch('Clean Code Architecture', 'Clean Code Architecture Patterns'), '3-token title with extra candidate word rejected at 0.85 Jaccard');

    // 2. Volume / Series Number Protection
    check(hasConflictingVolume('Death Note Vol. 1', 'Death Note Vol. 2'), 'Detects conflicting volume numbers');
    check(!hasConflictingVolume('Death Note Vol. 1', 'Death Note Vol. 1'), 'Same volume number allowed');
    check(!isTitleMatch('Death Note Vol. 1', 'Death Note Vol. 2'), 'Rejects wrong volume cover');
    check(!isTitleMatch('Concepts of Physics Vol. 1', 'Concepts of Physics Vol. 2'), 'Rejects wrong physics volume');

    // 3. Author Matching
    check(isAuthorMatch('J.R.R. Tolkien', ['J. R. R. Tolkien']), 'Matches initials with spacing differences');
    check(isAuthorMatch('Carlos Ruiz Zafon', ['Carlos Ruiz Zafón']), 'Matches accented author names via ASCII folding');
    check(isAuthorMatch('Antoine de Saint-Exupery', ['Antoine de Saint-Exupéry']), 'Matches accented hyphenated author names');
    check(isAuthorMatch('Colleen Hoover', ['Colleen Hoover']), 'Exact author matches');
    check(!isAuthorMatch('Colleen Hoover', ['Edith Wharton']), 'Rejects wrong author even for identical title');

    // 4. Language Compatibility & Non-Latin Author Rules
    check(
        isStrictBookMatch(
            { title: '1984', author: 'George Orwell', language: 'English' },
            { title: '1984', authors: ['George Orwell'], languages: ['spa'] }
        ).match === false,
        'Rejects non-English edition when listing is English'
    );
    check(
        isStrictBookMatch(
            { title: 'Kafka on the Shore', author: 'Haruki Murakami', language: 'English' },
            { title: 'Kafka on the shore', authors: ['村上春樹'], languages: [] },
            { exactIsbnMatched: true }
        ).match === true,
        'Allows non-Latin author script when exact ISBN and title match'
    );
    check(
        isStrictBookMatch(
            { title: 'Kafka on the Shore', author: 'Haruki Murakami', language: 'English' },
            { title: 'Kafka on the shore', authors: ['村上春樹'], languages: ['eng'] },
            { exactIsbnMatched: false }
        ).match === false,
        'Rejects non-Latin author script when NOT an exact ISBN match'
    );

    // 5. ISBN Prioritization & HTTPS Upgrade
    const calls = [];
    const mockFetchIsbnPriority = async (url) => {
        calls.push(url);
        if (url.includes('openlibrary.org/api/books?bibkeys=ISBN:9780441172719')) {
            return makeMockResponse({
                jsonData: {
                    'ISBN:9780441172719': {
                        title: 'Dune',
                        authors: [{ name: 'Frank Herbert' }],
                        cover: { large: 'http://covers.openlibrary.org/b/id/999001-L.jpg' }
                    }
                }
            });
        }
        if (url === 'https://covers.openlibrary.org/b/id/999001-L.jpg') {
            return makeMockResponse({
                headers: { 'content-type': 'image/jpeg', 'content-length': '25000' }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const svc1 = new CoverVerificationService({ fetchFn: mockFetchIsbnPriority, minDelayMs: 0 });
    const res1 = await svc1.resolveVerifiedCover({
        title: 'Dune',
        author: 'Frank Herbert',
        isbn: '9780441172719',
        language: 'English'
    });
    check(res1.status === 'VERIFIED' && res1.source === 'openlibrary-isbn', 'Prioritizes exact ISBN metadata match');
    check(res1.coverUrl.startsWith('https://'), 'Upgrades cover URL to HTTPS');
    check(!calls.some(u => u.includes('search.json') || u.includes('googleapis.com')), 'Skips search APIs once ISBN is verified');

    // 6. Rejects Mismatched API Results & Returns UNRESOLVED Gracefully
    const mockFetchMismatched = async (url) => {
        if (url.includes('openlibrary.org/search.json')) {
            return makeMockResponse({
                jsonData: {
                    docs: [
                        { title: 'Verity', author_name: ['Some Other Author'], cover_i: 11111, language: ['eng'] },
                        { title: 'Summary of Verity', author_name: ['Colleen Hoover'], cover_i: 22222, language: ['eng'] }
                    ]
                }
            });
        }
        if (url.includes('googleapis.com')) {
            return makeMockResponse({ jsonData: { items: [] } });
        }
        return makeMockResponse({ ok: false, status: 404 });
    };

    const svc2 = new CoverVerificationService({ fetchFn: mockFetchMismatched, minDelayMs: 0 });
    const res2 = await svc2.resolveVerifiedCover({
        title: 'Verity',
        author: 'Colleen Hoover',
        isbn: '',
        language: 'English'
    });
    check(res2.status === 'UNRESOLVED' && res2.coverUrl === null, 'Rejects mismatched API results and returns UNRESOLVED');

    // 7. Rejects Non-Image or Tiny 1x1 Responses
    const mockFetchBadImage = async (url) => {
        if (url.includes('openlibrary.org/search.json')) {
            return makeMockResponse({
                jsonData: {
                    docs: [{ title: '1984', author_name: ['George Orwell'], cover_i: 33333, language: ['eng'] }]
                }
            });
        }
        if (url === 'https://covers.openlibrary.org/b/id/33333-L.jpg') {
            return makeMockResponse({
                headers: { 'content-type': 'image/gif', 'content-length': '43' }
            });
        }
        return makeMockResponse({ jsonData: { items: [] } });
    };

    const svc3 = new CoverVerificationService({ fetchFn: mockFetchBadImage, minDelayMs: 0 });
    const res3 = await svc3.resolveVerifiedCover({
        title: '1984',
        author: 'George Orwell',
        isbn: '',
        language: 'English'
    });
    check(res3.status === 'UNRESOLVED', 'Rejects tiny 1x1 pixel / placeholder image responses');

    // 8. Disk Cache Persistence (Save/Load Round-Trip, Missing File, Corrupt File)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiro-cover-cache-test-'));
    try {
        const missingCachePath = path.join(tmpDir, 'nonexistent_cache.json');
        const svcMissing = new CoverVerificationService({ fetchFn: mockFetchIsbnPriority, cacheFilePath: missingCachePath, minDelayMs: 0 });
        check(svcMissing.cache.size === 0, 'Missing cache file initializes empty cache gracefully');

        const corruptCachePath = path.join(tmpDir, 'corrupt_cache.json');
        fs.writeFileSync(corruptCachePath, '{invalid-json!!!', 'utf8');
        const svcCorrupt = new CoverVerificationService({ fetchFn: mockFetchIsbnPriority, cacheFilePath: corruptCachePath, minDelayMs: 0 });
        check(svcCorrupt.cache.size === 0, 'Corrupt cache file is ignored gracefully');

        const roundTripPath = path.join(tmpDir, 'roundtrip_cache.json');
        let networkCalls = 0;
        const countingFetch = async (url) => {
            networkCalls++;
            return mockFetchIsbnPriority(url);
        };
        const svcWriter = new CoverVerificationService({ fetchFn: countingFetch, cacheFilePath: roundTripPath, minDelayMs: 0 });
        const writeRes = await svcWriter.resolveVerifiedCover({
            title: 'Dune',
            author: 'Frank Herbert',
            isbn: '9780441172719',
            language: 'English'
        });
        check(writeRes.status === 'VERIFIED' && fs.existsSync(roundTripPath), 'Successful resolution persists disk cache file');
        const firstCalls = networkCalls;

        const svcReader = new CoverVerificationService({ fetchFn: countingFetch, cacheFilePath: roundTripPath, minDelayMs: 0 });
        const readRes = await svcReader.resolveVerifiedCover({
            title: 'Dune',
            author: 'Frank Herbert',
            isbn: '9780441172719',
            language: 'English'
        });
        check(readRes.status === 'VERIFIED' && readRes.coverUrl === writeRes.coverUrl && networkCalls === firstCalls, 'Reloaded disk cache serves verified cover with 0 network calls');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 9. Image URL Classification (Timeout, 429, 500, 404, Invalid Content-Type, Valid, Redirect)
    const imgSvc = (mockFn) => new CoverVerificationService({ fetchFn: mockFn, minDelayMs: 0 });

    const timeoutCheck = await imgSvc(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
    }).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!timeoutCheck.ok && timeoutCheck.classification === 'TEMPORARY_UNAVAILABLE' && timeoutCheck.permanent === false, 'Timeout classified as TEMPORARY_UNAVAILABLE');

    const rateLimitCheck = await imgSvc(async () => makeMockResponse({ ok: false, status: 429 })).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!rateLimitCheck.ok && rateLimitCheck.classification === 'TEMPORARY_UNAVAILABLE' && rateLimitCheck.permanent === false, 'HTTP 429 classified as TEMPORARY_UNAVAILABLE');

    const serverErrCheck = await imgSvc(async () => makeMockResponse({ ok: false, status: 500 })).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!serverErrCheck.ok && serverErrCheck.classification === 'TEMPORARY_UNAVAILABLE' && serverErrCheck.permanent === false, 'HTTP 500 classified as TEMPORARY_UNAVAILABLE');

    const notFoundCheck = await imgSvc(async () => makeMockResponse({ ok: false, status: 404 })).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!notFoundCheck.ok && notFoundCheck.classification === 'CONFIRMED_INVALID' && notFoundCheck.permanent === true, 'HTTP 404 classified as CONFIRMED_INVALID');

    const badCtCheck = await imgSvc(async () => makeMockResponse({ ok: true, status: 200, headers: { 'content-type': 'text/html' } })).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!badCtCheck.ok && badCtCheck.classification === 'CONFIRMED_INVALID' && badCtCheck.permanent === true, 'Invalid content-type classified as CONFIRMED_INVALID');

    const validImgCheck = await imgSvc(async () => makeMockResponse({ ok: true, status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '24000' } })).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(validImgCheck.ok && validImgCheck.classification === 'VERIFIED_IMAGE', 'Valid JPEG classified as VERIFIED_IMAGE');

    const redirectModes = [];
    const redirectImgCheck = await imgSvc(async (url, opts) => {
        redirectModes.push(opts && opts.redirect);
        if (url === 'https://covers.openlibrary.org/b/id/15164217-L.jpg') {
            return makeMockResponse({ ok: false, status: 302, headers: { location: 'https://archive.org/download/cover.jpg' } });
        }
        if (url === 'https://archive.org/download/cover.jpg') {
            return makeMockResponse({ ok: false, status: 301, headers: { location: 'https://ia600603.us.archive.org/cover.jpg' } });
        }
        return makeMockResponse({ ok: true, status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '32000' } });
    }).verifyImageUrl('https://covers.openlibrary.org/b/id/15164217-L.jpg');
    check(redirectModes.every(m => m === 'manual'), 'verifyImageUrl uses redirect: manual for every hop');
    check(redirectImgCheck.ok && redirectImgCheck.classification === 'VERIFIED_IMAGE' && redirectImgCheck.url === 'https://ia600603.us.archive.org/cover.jpg', 'Multi-hop HTTPS redirect 302 -> 301 -> 200 verified');

    const httpRedirectCheck = await imgSvc(async () =>
        makeMockResponse({ ok: false, status: 302, headers: { location: 'http://insecure.example.com/cover.jpg' } })
    ).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!httpRedirectCheck.ok && httpRedirectCheck.classification === 'CONFIRMED_INVALID' && httpRedirectCheck.reason === 'redirect_non_https', 'HTTP redirect destination is rejected');

    const loopRedirectCheck = await imgSvc(async (url) => {
        if (url === 'https://covers.openlibrary.org/a.jpg') {
            return makeMockResponse({ ok: false, status: 302, headers: { location: 'https://archive.org/b.jpg' } });
        }
        return makeMockResponse({ ok: false, status: 302, headers: { location: 'https://covers.openlibrary.org/a.jpg' } });
    }).verifyImageUrl('https://covers.openlibrary.org/a.jpg');
    check(!loopRedirectCheck.ok && loopRedirectCheck.reason === 'redirect_loop', 'Redirect loop is detected and rejected');

    const missingLocCheck = await imgSvc(async () =>
        makeMockResponse({ ok: false, status: 302, headers: {} })
    ).verifyImageUrl('https://covers.openlibrary.org/b/id/1-L.jpg');
    check(!missingLocCheck.ok && missingLocCheck.reason === 'missing_redirect_location_302', '3xx response without Location header is rejected');

    let hopCount = 0;
    const limitRedirectCheck = await imgSvc(async () => {
        hopCount++;
        return makeMockResponse({ ok: false, status: 302, headers: { location: `https://covers.openlibrary.org/hop-${hopCount}.jpg` } });
    }).verifyImageUrl('https://covers.openlibrary.org/hop-0.jpg');
    check(!limitRedirectCheck.ok && limitRedirectCheck.reason === 'too_many_redirects', 'Exceeding redirect hop limit is rejected');

    console.log(`\nALL ${passed}/${passed} COVER VERIFICATION UNIT TESTS PASSED`);
}

runTests().catch(err => {
    console.error('Unit test failed:', err);
    process.exit(1);
});
