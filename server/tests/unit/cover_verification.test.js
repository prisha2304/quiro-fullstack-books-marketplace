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
const {
    CoverVerificationService,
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
    check(!isTitleMatch('Verity', 'Summary of Verity by Colleen Hoover'), 'Study guide / summary modifier rejected');
    check(!isTitleMatch('Dune', 'Dune: The Movie Tie-In'), 'Movie tie-in modifier rejected');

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

    // 4. Language Compatibility
    check(
        isStrictBookMatch(
            { title: '1984', author: 'George Orwell', language: 'English' },
            { title: '1984', authors: ['George Orwell'], languages: ['spa'] }
        ).match === false,
        'Rejects non-English edition when listing is English'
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

    console.log(`\nALL ${passed}/${passed} COVER VERIFICATION UNIT TESTS PASSED`);
}

runTests().catch(err => {
    console.error('Unit test failed:', err);
    process.exit(1);
});
