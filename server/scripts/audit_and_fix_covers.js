const fs = require('fs');
const path = require('path');
const os = require('os');
const { pool } = require('../config/db');
const {
    CoverVerificationService,
    stripEditionSuffix,
    isStrictBookMatch
} = require('../services/coverVerificationService');

const SYNTHETIC_SKIP_TITLES = new Set([
    'bhkfvbwe',
    'book of user b',
    'ewfq',
    'fdnivnfoivvrvnqwoifjo',
    'iejop;aj',
    'sedcs',
    'xdgfcbh'
]);

function isPlaceholderOrBrokenString(url) {
    if (!url || typeof url !== 'string' || !url.trim()) return true;
    const lower = url.trim().toLowerCase();
    return (
        lower.includes('placeholder') ||
        lower.includes('/uploads/') ||
        lower.includes('/images/covers/') ||
        lower.startsWith('http://localhost')
    );
}

function extractOlCoverId(url) {
    const m = String(url || '').match(/covers\.openlibrary\.org\/b\/id\/(\d+)/i);
    return m ? Number(m[1]) : null;
}

async function runWithConcurrency(items, worker, concurrency = 6) {
    const results = new Array(items.length);
    let idx = 0;
    async function next() {
        while (idx < items.length) {
            const current = idx++;
            results[current] = await worker(items[current], current);
        }
    }
    await Promise.all(
        Array.from({ length: Math.min(concurrency, items.length) }, () => next())
    );
    return results;
}

function validateAuditSafetyGuard({ dbName, dryRun = false, confirmProduction = false }) {
    const mode = dryRun ? 'DRY-RUN' : 'APPLY';
    console.log(`Connected database: ${dbName || '(none)'} | Mode: ${mode}`);

    if (dryRun && confirmProduction) {
        throw new Error(
            '[SAFETY GUARD ABORT] Cannot combine --dry-run and --confirm-production. Choose one mode explicitly.'
        );
    }

    if (dbName !== 'quiro') {
        throw new Error(
            `[SAFETY GUARD ABORT] Connected database is '${dbName || 'unknown'}', but this audit script is strictly restricted to 'quiro'. No queries or updates were executed.`
        );
    }

    if (!dryRun && !confirmProduction) {
        throw new Error(
            `[SAFETY GUARD ABORT] APPLY mode on 'quiro' requires explicit '--confirm-production' flag. Use '--dry-run' to preview without writes, or pass '--confirm-production' to apply cover_image updates.`
        );
    }
}

function decideCoverAction({
    prevUrl = '',
    prevIsPlaceholder = false,
    resolved = { status: 'UNRESOLVED' },
    existingCheck = null,
    allowClearInvalid = false
}) {
    const cleanPrev = String(prevUrl || '').trim();

    if (resolved && resolved.status === 'VERIFIED' && resolved.coverUrl) {
        if (cleanPrev === resolved.coverUrl) {
            return { action: 'KEEP', newUrl: cleanPrev, status: 'VERIFIED_EXACT', source: resolved.source };
        }
        if (cleanPrev && !prevIsPlaceholder && existingCheck && existingCheck.ok) {
            return {
                action: 'KEEP',
                newUrl: cleanPrev,
                status: 'PRESERVED_EXISTING_VERIFIED_COVER',
                source: 'existing-url-verified'
            };
        }
        return {
            action: 'SET',
            newUrl: resolved.coverUrl,
            status: prevIsPlaceholder ? 'FIXED_PLACEHOLDER' : 'CORRECTED_COVER',
            source: resolved.source
        };
    }

    // External resolution is UNRESOLVED
    if (!cleanPrev) {
        return { action: 'KEEP', newUrl: '', status: 'MISSING_FALLBACK', source: null };
    }

    if (prevIsPlaceholder) {
        if (allowClearInvalid) {
            return { action: 'CLEAR', newUrl: '', status: 'PLACEHOLDER_CLEARED_TO_FALLBACK', source: null };
        }
        return { action: 'KEEP', newUrl: cleanPrev, status: 'PLACEHOLDER_PRESERVED_REQUIRES_CLEAR_FLAG', source: null };
    }

    if (existingCheck && existingCheck.ok) {
        return {
            action: 'KEEP',
            newUrl: cleanPrev,
            status: 'PRESERVED_REACHABLE_COVER',
            source: 'existing-url-verified'
        };
    }

    if (existingCheck && existingCheck.classification === 'CONFIRMED_INVALID') {
        if (allowClearInvalid) {
            return {
                action: 'CLEAR',
                newUrl: '',
                status: 'CONFIRMED_INVALID_CLEARED_TO_FALLBACK',
                reason: existingCheck.reason || 'confirmed_invalid_image',
                source: null
            };
        }
        return {
            action: 'KEEP',
            newUrl: cleanPrev,
            status: 'CONFIRMED_INVALID_PRESERVED_REQUIRES_CLEAR_FLAG',
            reason: existingCheck.reason || 'confirmed_invalid_image',
            source: null
        };
    }

    // TEMPORARY_UNAVAILABLE or inconclusive check: NEVER clear existing cover_image
    return {
        action: 'KEEP',
        newUrl: cleanPrev,
        status: 'INCONCLUSIVE_VERIFICATION_PRESERVED',
        reason: (existingCheck && existingCheck.reason) || (resolved && resolved.reason) || 'temporary_unavailable',
        source: 'existing-url-preserved'
    };
}

function applyAuditStats(stats, status) {
    switch (status) {
        case 'VERIFIED_EXACT':
        case 'PRESERVED_EXISTING_VERIFIED_COVER':
        case 'PRESERVED_REACHABLE_COVER':
            stats.verifiedExact++;
            break;
        case 'CORRECTED_COVER':
        case 'FIXED_PLACEHOLDER':
            stats.corrected++;
            stats.verifiedExact++;
            break;
        case 'INCONCLUSIVE_VERIFICATION_PRESERVED':
        case 'CONFIRMED_INVALID_PRESERVED_REQUIRES_CLEAR_FLAG':
        case 'PLACEHOLDER_PRESERVED_REQUIRES_CLEAR_FLAG':
            stats.uncertain++;
            break;
        case 'CONFIRMED_INVALID_CLEARED_TO_FALLBACK':
        case 'PLACEHOLDER_CLEARED_TO_FALLBACK':
            stats.brokenRemoved++;
            stats.missingOrFallback++;
            break;
        case 'SYNTHETIC_FALLBACK':
            stats.syntheticSkipped++;
            stats.missingOrFallback++;
            break;
        case 'MISSING_FALLBACK':
        default:
            stats.missingOrFallback++;
            break;
    }
}

async function auditAndFixCatalog({ dryRun = false, confirmProduction = false, allowClearInvalid = false, reportPath = null } = {}) {
    const [dbRows] = await pool.execute('SELECT DATABASE() db');
    const dbName = dbRows[0]?.db || null;
    validateAuditSafetyGuard({ dbName, dryRun, confirmProduction });

    console.log(`\n=== FULL CATALOG COVER AUDIT (${dryRun ? 'DRY RUN' : 'APPLY'}) on DB: ${dbName} ===`);

    const [books] = await pool.execute(
        'SELECT id, title, author, isbn, genre, language, edition, cover_image FROM books ORDER BY id ASC'
    );
    console.log(`Total catalog rows to audit: ${books.length}`);

    const verifier = new CoverVerificationService({
        minDelayMs: 220,
        cacheFilePath: path.join(os.tmpdir(), 'quiro_cover_verification_cache.json')
    });

    // Group by (baseTitle, author, cleanIsbn) so rows with real ISBNs never share a synthetic ISBN group
    const groups = new Map();
    for (const b of books) {
        const baseTitle = stripEditionSuffix(b.title);
        const cleanIsbn = String(b.isbn || '').replace(/[^0-9Xx]/g, '');
        const key = `${baseTitle.toLowerCase()}||${(b.author || '').toLowerCase()}||${cleanIsbn}`;
        if (!groups.has(key)) {
            groups.set(key, {
                sample: b,
                baseTitle,
                rows: []
            });
        }
        groups.get(key).rows.push(b);
    }

    console.log(`Unique (baseTitle, author, isbn) groups: ${groups.size}`);

    const groupList = [...groups.values()];
    let completedGroups = 0;
    const auditEntries = [];

    const stats = {
        totalBooks: books.length,
        uniqueGroups: groups.size,
        verifiedExact: 0,
        corrected: 0,
        brokenRemoved: 0,
        missingOrFallback: 0,
        uncertain: 0,
        syntheticSkipped: 0
    };

    await runWithConcurrency(groupList, async (grp) => {
        const b = grp.sample;
        const baseLower = grp.baseTitle.toLowerCase();

        if (SYNTHETIC_SKIP_TITLES.has(baseLower)) {
            for (const row of grp.rows) {
                const hadCover = Boolean((row.cover_image || '').trim());
                if (allowClearInvalid && hadCover && !dryRun) {
                    await pool.execute('UPDATE books SET cover_image = ? WHERE id = ?', ['', row.id]);
                }
                const syntheticStatus = (hadCover && !allowClearInvalid)
                    ? 'PLACEHOLDER_PRESERVED_REQUIRES_CLEAR_FLAG'
                    : 'SYNTHETIC_FALLBACK';
                applyAuditStats(stats, syntheticStatus);
                auditEntries.push({
                    id: row.id,
                    title: row.title,
                    author: row.author,
                    isbn: row.isbn || null,
                    previousUrl: row.cover_image || '',
                    newUrl: (hadCover && !allowClearInvalid) ? row.cover_image : '',
                    status: syntheticStatus,
                    source: null
                });
            }
            return;
        }

        const resolved = await verifier.resolveVerifiedCover({
            title: grp.baseTitle,
            author: b.author,
            isbn: b.isbn,
            language: b.language || 'English'
        });

        // Also check Open Library candidate IDs if existing URL is /b/id/<id>-L.jpg
        for (const row of grp.rows) {
            const prevUrl = (row.cover_image || '').trim();
            const prevIsPlaceholder = isPlaceholderOrBrokenString(prevUrl);

            if (resolved.status === 'VERIFIED' && resolved.coverUrl) {
                if (prevUrl === resolved.coverUrl) {
                    applyAuditStats(stats, 'VERIFIED_EXACT');
                    auditEntries.push({
                        id: row.id,
                        title: row.title,
                        author: row.author,
                        isbn: row.isbn || null,
                        previousUrl: prevUrl,
                        newUrl: prevUrl,
                        status: 'VERIFIED_EXACT',
                        source: resolved.source
                    });
                } else {
                    // Check if existing /b/id/ URL is actually valid & matches, or if it should be updated to resolved.coverUrl
                    let keepExisting = false;
                    const existingOlId = extractOlCoverId(prevUrl);
                    if (existingOlId) {
                        const olCands = await verifier.searchOpenLibrary(grp.baseTitle, b.author);
                        const matchingCand = olCands.find(c => c.coverId === existingOlId && isStrictBookMatch(b, c).match);
                        if (matchingCand) {
                            const check = await verifier.verifyImageUrl(prevUrl);
                            if (check.ok) keepExisting = true;
                        }
                    }

                if (keepExisting) {
                    applyAuditStats(stats, 'VERIFIED_EXACT');
                    auditEntries.push({
                        id: row.id,
                        title: row.title,
                        author: row.author,
                        isbn: row.isbn || null,
                        previousUrl: prevUrl,
                        newUrl: prevUrl,
                        status: 'VERIFIED_EXACT',
                        source: 'openlibrary-existing-id'
                    });
                } else {
                    const existingCheck = (prevUrl && !prevIsPlaceholder) ? await verifier.verifyImageUrl(prevUrl) : null;
                    const decision = decideCoverAction({ prevUrl, prevIsPlaceholder, resolved, existingCheck, allowClearInvalid });
                    if (decision.action === 'SET' && !dryRun) {
                        await pool.execute('UPDATE books SET cover_image = ? WHERE id = ?', [decision.newUrl, row.id]);
                    }
                    applyAuditStats(stats, decision.status);
                    auditEntries.push({
                        id: row.id,
                        title: row.title,
                        author: row.author,
                        isbn: row.isbn || null,
                        previousUrl: prevUrl,
                        newUrl: decision.newUrl,
                        status: decision.status,
                        source: decision.source
                    });
                }
            }
        } else {
            // No strictly verified cover found
            const existingCheck = (prevUrl && !prevIsPlaceholder) ? await verifier.verifyImageUrl(prevUrl) : null;
            const decision = decideCoverAction({ prevUrl, prevIsPlaceholder, resolved, existingCheck, allowClearInvalid });
            if (decision.action === 'CLEAR' && prevUrl !== '' && !dryRun) {
                await pool.execute('UPDATE books SET cover_image = ? WHERE id = ?', ['', row.id]);
            }
            applyAuditStats(stats, decision.status);
            auditEntries.push({
                id: row.id,
                title: row.title,
                author: row.author,
                isbn: row.isbn || null,
                previousUrl: prevUrl,
                newUrl: decision.newUrl,
                status: decision.status,
                reason: decision.reason || resolved.reason || 'no_strictly_verified_cover_found',
                source: decision.source
            });
        }
        }
        completedGroups++;
        if (completedGroups % 25 === 0 || completedGroups === groupList.length) {
            console.log(`Progress: ${completedGroups}/${groupList.length} groups audited (verified=${stats.verifiedExact}, corrected=${stats.corrected}, clearedToFallback=${stats.missingOrFallback})`);
        }
    }, 3);

    verifier.saveDiskCache();
    const coveragePct = ((stats.verifiedExact / Math.max(1, stats.totalBooks)) * 100).toFixed(2);
    const summary = { ...stats, coveragePercentage: `${coveragePct}%` };

    if (reportPath) {
        fs.writeFileSync(reportPath, JSON.stringify({ summary, entries: auditEntries }, null, 2));
        console.log(`Audit report written to: ${reportPath}`);
    }

    console.log('\n=== AUDIT & FIX SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    return { summary, entries: auditEntries };
}

if (require.main === module) {
    const dryRun = process.argv.includes('--dry-run');
    const confirmProduction = process.argv.includes('--confirm-production');
    const allowClearInvalid = process.argv.includes('--clear-confirmed-invalid');
    const reportArgIdx = process.argv.indexOf('--report');
    const reportPath = reportArgIdx >= 0 ? process.argv[reportArgIdx + 1] : null;
    auditAndFixCatalog({ dryRun, confirmProduction, allowClearInvalid, reportPath })
        .then(async () => {
            await pool.end();
            process.exit(0);
        })
        .catch(async (err) => {
            console.error('Audit aborted:', err.message || err);
            await pool.end();
            process.exit(1);
        });
}

module.exports = { auditAndFixCatalog, validateAuditSafetyGuard, decideCoverAction, applyAuditStats };
