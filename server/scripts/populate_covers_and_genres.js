const path = require('path');
const { pool } = require('../config/db');
const GENRE_CATALOG = require('./genreCatalogData');

// Synthetic test-only gibberish titles that should NOT be matched to real book covers
const SYNTHETIC_SKIP_TITLES = new Set([
    'bhkfvbwe',
    'book of user b',
    'ewfq',
    'fdnivnfoivvrvnqwoifjo',
    'iejop;aj',
    'sedcs',
    'xdgfcbh'
]);

// Curated fallback queries for Indian academic/NCERT & manga titles where exact title search can be noisy
const SEARCH_OVERRIDES = {
    'introduction to algorithms (clrs)': { title: 'Introduction to Algorithms', author: 'Thomas H. Cormen' },
    'ncert chemistry class 11': { title: 'Chemistry Part 1 Class 11', author: 'NCERT' },
    'ncert mathematics class 10': { title: 'Mathematics Class 10', author: 'NCERT' },
    'our pasts: history class 8': { title: 'Our Pasts', author: 'NCERT' },
    'chemistry lab manual class 10': { title: 'Chemistry Lab Manual', author: '' },
    'old engineering graphics manual': { title: 'Engineering Drawing', author: 'N.D. Bhatt' },
    'brand new calculus': { title: 'Calculus Early Transcendentals', author: 'James Stewart' },
    'demon slayer vol. 1': { title: 'Demon Slayer: Kimetsu no Yaiba', author: 'Koyoharu Gotouge' }
};

const isbnCache = new Map();
const titleCache = new Map();

function stripEditionSuffix(title) {
    return String(title || '').replace(/\s*\(Edition\s+\d+\)\s*$/i, '').trim();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function verifyImageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const res = await fetchWithTimeout(url, { method: 'HEAD', redirect: 'follow' }, 5000);
        if (!res.ok) return false;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        const cl = parseInt(res.headers.get('content-length') || '0', 10);
        if (!ct.startsWith('image/')) return false;
        if (cl > 0 && cl < 800) return false;
        return true;
    } catch {
        return false;
    }
}

async function resolveCoverUrl({ title, author, isbn }) {
    const baseTitle = stripEditionSuffix(title);
    const override = SEARCH_OVERRIDES[baseTitle.toLowerCase()];
    const searchTitle = override ? override.title : baseTitle;
    const searchAuthor = override ? override.author : (author || '');
    const titleKey = `${searchTitle.toLowerCase()}||${searchAuthor.toLowerCase()}`;

    // 1. Try Open Library ISBN cover first (cached by ISBN)
    const cleanIsbn = String(isbn || '').replace(/[^0-9Xx]/g, '');
    if (cleanIsbn.length === 10 || cleanIsbn.length === 13) {
        if (isbnCache.has(cleanIsbn)) {
            const cachedIsbnUrl = isbnCache.get(cleanIsbn);
            if (cachedIsbnUrl) return cachedIsbnUrl;
        } else {
            const olIsbnUrl = `https://covers.openlibrary.org/b/isbn/${cleanIsbn}-L.jpg?default=false`;
            const ok = await verifyImageUrl(olIsbnUrl);
            isbnCache.set(cleanIsbn, ok ? olIsbnUrl : null);
            if (ok) {
                titleCache.set(titleKey, olIsbnUrl);
                return olIsbnUrl;
            }
        }
    }

    // 2. Check title+author cache (prevents repeated API calls across editions)
    if (titleCache.has(titleKey)) {
        return titleCache.get(titleKey);
    }

    let resolved = null;

    // 3. Try Open Library Search API by title + author
    try {
        const params = new URLSearchParams({ title: searchTitle, limit: '5' });
        if (searchAuthor) params.set('author', searchAuthor);
        const res = await fetchWithTimeout(`https://openlibrary.org/search.json?${params.toString()}`, {}, 6000);
        if (res.ok) {
            const data = await res.json();
            for (const doc of (data.docs || [])) {
                if (doc.cover_i) {
                    const candidate = `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`;
                    if (await verifyImageUrl(candidate)) {
                        resolved = candidate;
                        break;
                    }
                }
            }
        }
    } catch {
        // Fall through to Google Books
    }

    // 4. Try Google Books API fallback (with 5s timeout)
    if (!resolved) {
        try {
            const q = searchAuthor
                ? `intitle:${searchTitle} inauthor:${searchAuthor}`
                : `intitle:${searchTitle}`;
            const res = await fetchWithTimeout(
                `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=3`,
                {},
                5000
            );
            if (res.ok) {
                const data = await res.json();
                for (const item of (data.items || [])) {
                    const links = item.volumeInfo?.imageLinks;
                    const rawThumb = links?.thumbnail || links?.smallThumbnail;
                    if (rawThumb) {
                        const httpsUrl = rawThumb.replace(/^http:\/\//i, 'https://').replace('&edge=curl', '');
                        if (await verifyImageUrl(httpsUrl)) {
                            resolved = httpsUrl;
                            break;
                        }
                    }
                }
            }
        } catch {
            // No cover found
        }
    }

    titleCache.set(titleKey, resolved);
    return resolved;
}

async function runWithConcurrency(items, worker, concurrency = 6) {
    const results = [];
    let idx = 0;
    async function next() {
        while (idx < items.length) {
            const current = idx++;
            results[current] = await worker(items[current], current);
        }
    }
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
    await Promise.all(runners);
    return results;
}

async function fixExistingCovers() {
    console.log('\n=== PHASE 1: Fixing Missing / Placeholder / Broken Book Covers ===');
    const [badBooks] = await pool.execute(`
        SELECT id, title, author, isbn, cover_image
        FROM books
        WHERE cover_image IS NULL
           OR TRIM(cover_image) = ''
           OR cover_image LIKE '%placeholder%'
           OR cover_image LIKE '%/uploads/%'
           OR cover_image LIKE '%/images/covers/%'
           OR cover_image LIKE 'http://localhost%'
        ORDER BY id ASC
    `);

    console.log(`Found ${badBooks.length} book rows with missing/placeholder/local cover URLs.`);

    let updated = 0;
    let skippedSynthetic = 0;
    let unresolved = 0;

    // Group by baseTitle+author so we resolve each unique title once before updating rows
    const toResolve = [];
    for (const b of badBooks) {
        const base = stripEditionSuffix(b.title).toLowerCase();
        if (SYNTHETIC_SKIP_TITLES.has(base)) {
            skippedSynthetic++;
            continue;
        }
        toResolve.push(b);
    }

    // Deduplicate lookup keys first
    const uniqueLookups = new Map();
    for (const b of toResolve) {
        const base = stripEditionSuffix(b.title);
        const key = `${base.toLowerCase()}||${(b.author || '').toLowerCase()}`;
        if (!uniqueLookups.has(key)) {
            uniqueLookups.set(key, { title: base, author: b.author, isbn: b.isbn });
        }
    }

    console.log(`Resolving covers for ${uniqueLookups.size} unique real titles...`);
    await runWithConcurrency([...uniqueLookups.values()], async (item) => {
        await resolveCoverUrl(item);
    }, 6);

    for (const b of toResolve) {
        const url = await resolveCoverUrl({ title: b.title, author: b.author, isbn: b.isbn });
        if (url) {
            await pool.execute('UPDATE books SET cover_image = ? WHERE id = ?', [url, b.id]);
            updated++;
        } else {
            unresolved++;
            console.log(`  [UNRESOLVED] id=${b.id} "${b.title}" by ${b.author}`);
        }
    }

    console.log(`Phase 1 complete: updated=${updated}, skippedSynthetic=${skippedSynthetic}, unresolved=${unresolved}`);
    return { updated, skippedSynthetic, unresolved };
}

async function populateAllGenres() {
    console.log('\n=== PHASE 2: Idempotent Genre Population ===');

    const [sellerRows] = await pool.execute(
        "SELECT id FROM users ORDER BY CASE WHEN role = 'ADMIN' THEN 0 ELSE 1 END, id ASC LIMIT 1"
    );
    if (sellerRows.length === 0) {
        throw new Error('Cannot populate books: no users exist in database.');
    }
    const sellerId = sellerRows[0].id;

    let totalInserted = 0;
    let totalSkipped = 0;
    const genreEntries = Object.entries(GENRE_CATALOG);

    // Pre-resolve covers for all catalog entries in parallel batches
    const allItems = [];
    for (const [genre, books] of genreEntries) {
        for (const item of books) {
            allItems.push({ ...item, genre });
        }
    }

    console.log(`Checking & resolving covers for ${allItems.length} curated books across ${genreEntries.length} genres...`);

    // Filter out already-existing books first so re-runs are instant!
    const missingItems = [];
    for (const item of allItems) {
        const [existing] = await pool.execute(
            'SELECT id FROM books WHERE LOWER(title) = LOWER(?) AND LOWER(author) = LOWER(?) AND genre = ? LIMIT 1',
            [item.title, item.author, item.genre]
        );
        if (existing.length > 0) {
            totalSkipped++;
        } else {
            missingItems.push(item);
        }
    }

    console.log(`Already present: ${totalSkipped} | To insert: ${missingItems.length}`);

    if (missingItems.length > 0) {
        await runWithConcurrency(missingItems, async (item) => {
            item._resolvedCover = await resolveCoverUrl({
                title: item.title,
                author: item.author,
                isbn: item.isbn
            });
        }, 8);

        for (const item of missingItems) {
            const coverUrl = item._resolvedCover || '';
            const originalPrice = Math.round(item.price * 1.35);
            const rating = (4.4 + ((item.title.length % 6) * 0.1)).toFixed(2);
            const description = `${item.title} by ${item.author} — ${item.genre} edition (${item.year > 0 ? item.year : 'Classic'}). Verified QUIRO marketplace listing available for purchase or peer swap.`;

            await pool.execute(
                `INSERT INTO books (
                    title, author, isbn, description, genre, language,
                    publication_year, price, original_price, \`condition\`,
                    cover_image, seller_id, sale_enabled, swap_enabled,
                    accept_any_book, stock, rating, status
                ) VALUES (?, ?, ?, ?, ?, 'English', ?, ?, ?, ?, ?, ?, 1, 1, 1, 3, ?, 'available')`,
                [
                    item.title,
                    item.author,
                    item.isbn,
                    description,
                    item.genre,
                    item.year > 0 ? item.year : 2000,
                    item.price,
                    originalPrice,
                    item.condition,
                    coverUrl,
                    sellerId,
                    rating
                ]
            );
            totalInserted++;
        }
    }

    const [catCounts] = await pool.execute(`
        SELECT c.name, c.parent_category,
               COUNT(CASE WHEN b.status = 'available' THEN 1 END) AS available_count
        FROM categories c
        LEFT JOIN books b ON b.genre = c.name
        GROUP BY c.id, c.name, c.parent_category
        ORDER BY c.id ASC
    `);

    const emptyCats = catCounts.filter(c => Number(c.available_count) === 0);
    console.log(`Phase 2 complete: inserted=${totalInserted}, skippedExisting=${totalSkipped}, emptyCategoriesRemaining=${emptyCats.length}`);
    if (emptyCats.length > 0) {
        console.log('Empty categories:', emptyCats.map(c => c.name));
    }

    return { totalInserted, totalSkipped, emptyCount: emptyCats.length, catCounts };
}

async function main() {
    const [dbRows] = await pool.execute('SELECT DATABASE() as db');
    console.log(`Running populate_covers_and_genres on database: ${dbRows[0].db}`);

    const coverResult = await fixExistingCovers();
    const genreResult = await populateAllGenres();

    console.log('\n=== SUMMARY ===');
    console.log('Cover fixes:', coverResult);
    console.log('Genre population:', {
        totalInserted: genreResult.totalInserted,
        totalSkipped: genreResult.totalSkipped,
        emptyCategoriesRemaining: genreResult.emptyCount
    });
}

if (require.main === module) {
    main()
        .then(async () => {
            await pool.end();
            process.exit(0);
        })
        .catch(async (err) => {
            console.error('Fatal error:', err);
            await pool.end();
            process.exit(1);
        });
}

module.exports = { fixExistingCovers, populateAllGenres, resolveCoverUrl };
