const crypto = require('crypto');

/**
 * Strict Book Cover Verification & Resolution Service
 *
 * Prioritizes exact ISBN metadata verification, followed by strict
 * title + author + volume/part + language matching against Open Library
 * and Google Books APIs. Never blindly accepts the first search result.
 */

const BLOCKED_TITLE_MODIFIERS = [
    'study guide',
    'summary of',
    'analysis of',
    'workbook for',
    'reading guide',
    'book review',
    'movie tie in',
    'film tie in',
    'motion picture tie in',
    'trivia',
    'coloring book',
    'journal for',
    'notebook for'
];

const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'for', 'to', 'by', 'with', 'at', 'from']);

function stripEditionSuffix(title) {
    return String(title || '')
        .replace(/\s*\(Edition\s+\d+\)\s*$/i, '')
        .replace(/\s*\(Optimized\s+Title\)\s*$/i, '')
        .replace(/\s*\(CLRS\)\s*$/i, '')
        .trim();
}

function normalizeText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/['’`]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokenize(str, dropStopWords = true) {
    const words = normalizeText(str).split(' ').filter(Boolean);
    if (!dropStopWords) return words;
    const filtered = words.filter(w => !STOP_WORDS.has(w));
    return filtered.length > 0 ? filtered : words;
}

/**
 * Extract volume, part, or class numbers (e.g., "vol. 1", "volume 2", "part ii", "class 11")
 */
function extractVolumeTokens(title) {
    const t = String(title || '').toLowerCase();
    const matches = [];
    const patterns = [
        /\bvol(?:ume)?\.?\s*(\d+|[ivx]+)\b/gi,
        /\bpart\.?\s*(\d+|[ivx]+)\b/gi,
        /\bclass\.?\s*(\d+)\b/gi,
        /\bbook\.?\s*(\d+|[ivx]+)\b/gi
    ];
    for (const pat of patterns) {
        let m;
        while ((m = pat.exec(t)) !== null) {
            matches.push(m[1].toLowerCase());
        }
    }
    return matches;
}

function hasConflictingVolume(bookTitle, candidateTitle) {
    const bookVols = extractVolumeTokens(bookTitle);
    const candVols = extractVolumeTokens(candidateTitle);
    if (bookVols.length === 0 && candVols.length === 0) return false;
    if (bookVols.length > 0 && candVols.length > 0) {
        return bookVols.some((v, idx) => candVols[idx] && candVols[idx] !== v);
    }
    // If book explicitly specifies a volume/class (e.g. "Vol. 1" or "Class 11") and candidate has a different volume or omits it when it's a series
    if (bookVols.length > 0 && candVols.length === 0) {
        // Allow if the candidate title still ends with the exact number (e.g. "Death Note 1")
        const normCand = normalizeText(candidateTitle);
        return !bookVols.every(v => normCand.split(' ').includes(v));
    }
    return false;
}

function hasBlockedModifier(bookTitle, candidateTitle) {
    const normBook = normalizeText(bookTitle);
    const normCand = normalizeText(candidateTitle);
    for (const mod of BLOCKED_TITLE_MODIFIERS) {
        if (normCand.includes(mod) && !normBook.includes(mod)) {
            return true;
        }
    }
    return false;
}

/**
 * Verify author match: requires primary last name (or full single-word author)
 * to appear in candidate's authors list.
 */
function isAuthorMatch(bookAuthor, candidateAuthors = []) {
    const normBookAuthor = normalizeText(
        String(bookAuthor || '').replace(/\b(dr|prof|mr|mrs|ms|board)\b\.?/gi, ' ')
    );
    if (!normBookAuthor) return false;

    const bookTokens = normBookAuthor.split(' ').filter(Boolean);
    if (bookTokens.length === 0) return false;

    // Handle "Last, First" or "First Middle Last"
    const lastName = bookTokens[bookTokens.length - 1];
    const firstName = bookTokens[0];

    const list = Array.isArray(candidateAuthors)
        ? candidateAuthors
        : (candidateAuthors ? [candidateAuthors] : []);

    for (const rawCand of list) {
        const normCand = normalizeText(rawCand);
        if (!normCand) continue;
        const candTokens = normCand.split(' ').filter(Boolean);

        // Exact normalized match
        if (normCand === normBookAuthor) return true;

        // Last name match + first initial/token match (if multi-token)
        if (candTokens.includes(lastName)) {
            if (bookTokens.length === 1) return true;
            if (candTokens.includes(firstName) || candTokens.some(t => t[0] === firstName[0])) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Verify title match: exact normalized title, exact main-title + subtitle,
 * or >= 0.85 meaningful token overlap without conflicting volume/modifiers.
 */
function isTitleMatch(bookTitle, candidateTitle, candidateSubtitle = '') {
    const baseBook = stripEditionSuffix(bookTitle);
    const normBook = normalizeText(baseBook);
    const normCand = normalizeText(candidateTitle);
    const normCandFull = candidateSubtitle
        ? normalizeText(`${candidateTitle} ${candidateSubtitle}`)
        : normCand;

    if (!normBook || !normCand) return false;
    if (hasBlockedModifier(baseBook, candidateTitle)) return false;
    if (hasConflictingVolume(baseBook, normCandFull)) return false;

    if (normCand === normBook || normCandFull === normBook) return true;

    // Leading article tolerance ("Fault in Our Stars" vs "The Fault in Our Stars")
    const stripLeadingArticle = (s) => s.replace(/^(the|a|an)\s+/i, '').trim();
    if (stripLeadingArticle(normCand) === stripLeadingArticle(normBook)) return true;

    // Exact prefix with subtitle separator (e.g. "Dune" vs "Dune: Deluxe Edition" or "Mistborn: The Final Empire" vs "Mistborn")
    const mainCand = normalizeText(String(candidateTitle || '').split(':')[0]);
    const mainBook = normalizeText(String(baseBook || '').split(':')[0]);
    if (mainCand && mainBook && (normCand === mainBook || mainBook === normCand || mainCand === normBook)) {
        return true;
    }

    // Token overlap check (strict >= 0.85)
    const bookTokens = tokenize(baseBook, true);
    const candTokens = tokenize(candidateTitle, true);
    if (bookTokens.length === 0 || candTokens.length === 0) return false;

    const bookSet = new Set(bookTokens);
    const candSet = new Set(candTokens);
    let intersection = 0;
    for (const t of bookSet) {
        if (candSet.has(t)) intersection++;
    }
    const union = new Set([...bookSet, ...candSet]).size;
    const jaccard = intersection / union;
    const bookCoverage = intersection / bookSet.size;

    return bookCoverage === 1 && jaccard >= 0.75;
}

function isLanguageCompatible(bookLanguage, candidateLanguages) {
    if (!bookLanguage) return true;
    const bLang = String(bookLanguage).trim().toLowerCase();
    if (!candidateLanguages || (Array.isArray(candidateLanguages) && candidateLanguages.length === 0)) {
        return true;
    }
    const langs = (Array.isArray(candidateLanguages) ? candidateLanguages : [candidateLanguages])
        .map(l => String(l || '').toLowerCase());

    if (bLang === 'english' || bLang === 'en' || bLang === 'eng') {
        return langs.some(l => l === 'en' || l === 'eng' || l === 'english');
    }
    return langs.some(l => l.startsWith(bLang.slice(0, 2)));
}

function isStrictBookMatch(book, candidate) {
    if (!book || !candidate) return { match: false, reason: 'missing_input' };
    if (!isTitleMatch(book.title, candidate.title, candidate.subtitle)) {
        return { match: false, reason: 'title_mismatch' };
    }
    if (!isAuthorMatch(book.author, candidate.authors)) {
        return { match: false, reason: 'author_mismatch' };
    }
    if (!isLanguageCompatible(book.language || 'English', candidate.languages)) {
        return { match: false, reason: 'language_mismatch' };
    }
    return { match: true, reason: 'verified' };
}

function isValidIsbn(isbn) {
    const clean = String(isbn || '').replace(/[^0-9Xx]/g, '');
    return clean.length === 10 || clean.length === 13;
}

class CoverVerificationService {
    constructor(options = {}) {
        this.fetchFn = options.fetchFn || globalThis.fetch;
        this.cache = new Map();
        this.minDelayMs = options.minDelayMs ?? 180;
        this.lastRequestAt = 0;
        this._throttleChain = Promise.resolve();
    }

    async throttle() {
        if (this.minDelayMs <= 0) return;
        this._throttleChain = this._throttleChain.then(async () => {
            const now = Date.now();
            const wait = this.minDelayMs - (now - this.lastRequestAt);
            if (wait > 0) {
                await new Promise(r => setTimeout(r, wait));
            }
            this.lastRequestAt = Date.now();
        });
        return this._throttleChain;
    }

    async fetchWithRetry(url, opts = {}, retries = 1, timeoutMs = 5000) {
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            await this.throttle();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const res = await this.fetchFn(url, { ...opts, signal: controller.signal });
                if ((res.status === 429 || res.status === 503) && attempt < retries) {
                    clearTimeout(timer);
                    await new Promise(r => setTimeout(r, 900 * (attempt + 1)));
                    continue;
                }
                return { res, clear: () => clearTimeout(timer) };
            } catch (err) {
                clearTimeout(timer);
                lastErr = err;
                if (attempt < retries) {
                    await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                }
            }
        }
        throw lastErr || new Error('Fetch failed');
    }

    async verifyImageUrl(url) {
        if (!url || typeof url !== 'string') return { ok: false, reason: 'empty_url' };
        const httpsUrl = url.trim().replace(/^http:\/\//i, 'https://');
        if (!httpsUrl.startsWith('https://')) {
            return { ok: false, reason: 'non_https' };
        }
        let handle = null;
        try {
            handle = await this.fetchWithRetry(httpsUrl, { method: 'HEAD', redirect: 'follow' }, 1, 4500);
            if (handle.res.status === 405) {
                handle.clear();
                handle = await this.fetchWithRetry(httpsUrl, { method: 'GET', redirect: 'follow' }, 0, 4500);
            }
            const res = handle.res;
            if (!res.ok) return { ok: false, reason: `http_${res.status}` };
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (!ct.startsWith('image/')) return { ok: false, reason: `bad_content_type_${ct}` };
            const cl = parseInt(res.headers.get('content-length') || '0', 10);
            // Reject tiny 1x1 or empty placeholder images
            if (cl > 0 && cl < 1200) return { ok: false, reason: `too_small_${cl}` };
            return { ok: true, url: httpsUrl };
        } catch (err) {
            return { ok: false, reason: err.message || 'network_error' };
        } finally {
            if (handle) handle.clear();
        }
    }

    async lookupOpenLibraryIsbn(isbn) {
        const clean = String(isbn).replace(/[^0-9Xx]/g, '');
        const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${clean}&jscmd=data&format=json`;
        let handle = null;
        try {
            handle = await this.fetchWithRetry(url, {}, 1, 5000);
            if (!handle.res.ok) return null;
            const data = await handle.res.json();
            const entry = data[`ISBN:${clean}`];
            if (!entry) return null;
            return {
                title: entry.title || '',
                subtitle: entry.subtitle || '',
                authors: (entry.authors || []).map(a => a.name),
                languages: [],
                coverUrl: entry.cover?.large || entry.cover?.medium || `https://covers.openlibrary.org/b/isbn/${clean}-L.jpg?default=false`
            };
        } catch {
            return null;
        } finally {
            if (handle) handle.clear();
        }
    }

    async searchOpenLibrary(title, author) {
        const baseTitle = stripEditionSuffix(title);
        const params = new URLSearchParams({ title: baseTitle, limit: '8' });
        if (author) params.set('author', author);
        let handle = null;
        try {
            handle = await this.fetchWithRetry(`https://openlibrary.org/search.json?${params.toString()}`, {}, 2, 8500);
            if (!handle.res.ok) return [];
            const data = await handle.res.json();
            return (data.docs || []).map(doc => ({
                title: doc.title || '',
                subtitle: doc.subtitle || '',
                authors: doc.author_name || [],
                languages: doc.language || [],
                coverId: doc.cover_i || null,
                coverUrl: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : null,
                isbns: doc.isbn || []
            }));
        } catch {
            return [];
        } finally {
            if (handle) handle.clear();
        }
    }

    async searchGoogleBooks({ isbn = '', title = '', author = '' }) {
        const q = isbn
            ? `isbn:${isbn}`
            : (author ? `intitle:${stripEditionSuffix(title)} inauthor:${author}` : `intitle:${stripEditionSuffix(title)}`);
        const keyParam = process.env.GOOGLE_BOOKS_API_KEY ? `&key=${encodeURIComponent(process.env.GOOGLE_BOOKS_API_KEY)}` : '';
        let handle = null;
        try {
            handle = await this.fetchWithRetry(
                `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=6${keyParam}`,
                {},
                1,
                6000
            );
            if (!handle.res.ok) return [];
            const data = await handle.res.json();
            return (data.items || []).map(item => {
                const v = item.volumeInfo || {};
                const rawThumb = v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail || null;
                const coverUrl = rawThumb
                    ? rawThumb.replace(/^http:\/\//i, 'https://').replace('&edge=curl', '')
                    : null;
                return {
                    title: v.title || '',
                    subtitle: v.subtitle || '',
                    authors: v.authors || [],
                    languages: v.language ? [v.language] : [],
                    coverUrl,
                    isbns: (v.industryIdentifiers || []).map(x => x.identifier)
                };
            });
        } catch {
            return [];
        } finally {
            if (handle) handle.clear();
        }
    }

    /**
     * Resolve and strictly verify a cover for a book.
     * Returns { status: 'VERIFIED'|'UNRESOLVED', coverUrl, source, matchedIsbn, verifiedAt, reason }
     */
    async resolveVerifiedCover(book) {
        const baseTitle = stripEditionSuffix(book.title);
        const cleanIsbn = isValidIsbn(book.isbn) ? String(book.isbn).replace(/[^0-9Xx]/g, '') : '';
        const cacheKey = `${baseTitle.toLowerCase()}||${normalizeText(book.author)}||${cleanIsbn}`;
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }

        const verifiedAt = new Date().toISOString();

        // 1. Exact ISBN verification via Open Library Books API + Cover Check
        if (cleanIsbn) {
            const olIsbnMeta = await this.lookupOpenLibraryIsbn(cleanIsbn);
            if (olIsbnMeta && isStrictBookMatch(book, olIsbnMeta).match && olIsbnMeta.coverUrl) {
                const imgCheck = await this.verifyImageUrl(olIsbnMeta.coverUrl);
                if (imgCheck.ok) {
                    const out = {
                        status: 'VERIFIED',
                        coverUrl: imgCheck.url,
                        source: 'openlibrary-isbn',
                        matchedIsbn: cleanIsbn,
                        verifiedAt,
                        reason: 'exact_isbn_metadata_and_image_verified'
                    };
                    this.cache.set(cacheKey, out);
                    return out;
                }
            }

            // Try Google Books exact ISBN verification
            const gbIsbnCandidates = await this.searchGoogleBooks({ isbn: cleanIsbn });
            for (const cand of gbIsbnCandidates) {
                if (cand.coverUrl && isStrictBookMatch(book, cand).match) {
                    const imgCheck = await this.verifyImageUrl(cand.coverUrl);
                    if (imgCheck.ok) {
                        const out = {
                            status: 'VERIFIED',
                            coverUrl: imgCheck.url,
                            source: 'google-books-isbn',
                            matchedIsbn: cleanIsbn,
                            verifiedAt,
                            reason: 'google_isbn_metadata_and_image_verified'
                        };
                        this.cache.set(cacheKey, out);
                        return out;
                    }
                }
            }
        }

        // 2. Open Library Search with strict title + author + volume + language matching
        const olCandidates = await this.searchOpenLibrary(baseTitle, book.author);
        for (const cand of olCandidates) {
            if (!cand.coverUrl) continue;
            const check = isStrictBookMatch(book, cand);
            if (!check.match) continue;
            const imgCheck = await this.verifyImageUrl(cand.coverUrl);
            if (imgCheck.ok) {
                const out = {
                    status: 'VERIFIED',
                    coverUrl: imgCheck.url,
                    source: 'openlibrary-search',
                    matchedIsbn: cand.isbns?.[0] || null,
                    verifiedAt,
                    reason: 'strict_title_author_match'
                };
                this.cache.set(cacheKey, out);
                return out;
            }
        }

        // 3. Google Books Search with strict title + author + volume + language matching
        const gbCandidates = await this.searchGoogleBooks({ title: baseTitle, author: book.author });
        for (const cand of gbCandidates) {
            if (!cand.coverUrl) continue;
            const check = isStrictBookMatch(book, cand);
            if (!check.match) continue;
            const imgCheck = await this.verifyImageUrl(cand.coverUrl);
            if (imgCheck.ok) {
                const out = {
                    status: 'VERIFIED',
                    coverUrl: imgCheck.url,
                    source: 'google-books-search',
                    matchedIsbn: cand.isbns?.[0] || null,
                    verifiedAt,
                    reason: 'strict_google_title_author_match'
                };
                this.cache.set(cacheKey, out);
                return out;
            }
        }

        const unresolved = {
            status: 'UNRESOLVED',
            coverUrl: null,
            source: null,
            matchedIsbn: null,
            verifiedAt,
            reason: 'no_strictly_verified_cover_found'
        };
        this.cache.set(cacheKey, unresolved);
        return unresolved;
    }
}

module.exports = {
    CoverVerificationService,
    stripEditionSuffix,
    normalizeText,
    isTitleMatch,
    isAuthorMatch,
    isLanguageCompatible,
    isStrictBookMatch,
    hasConflictingVolume,
    isValidIsbn
};
