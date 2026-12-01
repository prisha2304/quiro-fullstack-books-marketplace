/**
 * QUIRO — Step 7E: Webhook Route Integration Test Suite
 * 
 * Tests the complete end-to-end HTTP request path for Razorpay webhooks:
 * 1. HTTP POST to the actual Express route `POST /api/webhooks`.
 * 2. Express JSON middleware captures raw request body as Buffer.
 * 3. Valid Razorpay HMAC-SHA256 signature calculated from original raw bytes is accepted (HTTP 200).
 * 4. Modified request body with original signature is rejected (HTTP 500 / signature failure).
 * 5. Invalid signature hash is rejected.
 * 6. Replayed event returns HTTP 200 with IGNORED_DUPLICATE (idempotency preserved).
 * 7. Normal JSON parsing and routing for other endpoints remains completely functional.
 * 
 * SAFETY:
 * - Uses isolated local quiro_test database only.
 * - Cleanup cleans only test-created records.
 * - Zero connections to TiDB Cloud or production.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');
axios.defaults.proxy = false;

const testEnvPath = path.join(__dirname, '../../.env.test');
if (fs.existsSync(testEnvPath)) {
    require('dotenv').config({ path: testEnvPath });
}
process.env.NODE_ENV = 'test';
process.env.DB_HOST = 'localhost';
process.env.DB_NAME = 'quiro_test';
process.env.TEST_DB_NAME = 'quiro_test';
process.env.DB_SSL = 'false';

// Set webhook secret for test verification
const TEST_WEBHOOK_SECRET = 'whsec_test_quiro_route_integration_32chars';
process.env.RAZORPAY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

const { pool } = require('../../config/db');
const { app } = require('../../index');

const TEST_PORT = 5099;
const WEBHOOK_URL = `http://127.0.0.1:${TEST_PORT}/api/webhooks`;
let serverInstance = null;

async function runRouteIntegrationTests() {
    console.log('\n============================================================');
    console.log('QUIRO Step 7E: Webhook Route HTTP Integration Tests');
    console.log('============================================================\n');

    let passedChecks = 0;
    let totalChecks = 0;

    function assertCheck(desc, condition) {
        totalChecks++;
        if (condition) {
            passedChecks++;
            console.log(`  [PASS] Check ${totalChecks}: ${desc}`);
        } else {
            console.error(`  [FAIL] Check ${totalChecks}: ${desc}`);
            throw new Error(`Assertion failed: ${desc}`);
        }
    }

    const createdEventIds = [];
    let tempOrderId = null;
    let tempPaymentId = null;
    let tempRefundId = null;
    let concOrderId = null;
    let concPaymentId = null;
    let concRefundId = null;
    let sameEvtOrderId = null;
    let sameEvtPaymentId = null;
    let sameEvtRefundId = null;

    try {
        // Start actual Express app server on local test port
        await new Promise((resolve) => {
            serverInstance = app.listen(TEST_PORT, '127.0.0.1', () => {
                console.log(`Express test server running at http://127.0.0.1:${TEST_PORT}\n`);
                resolve();
            });
        });

        // -------------------------------------------------------------
        // TEST 1: Authentic Webhook with Raw Formatted JSON via HTTP POST
        // -------------------------------------------------------------
        console.log('--- 1. Testing Valid Signature on Actual Express Route (POST /api/webhooks) ---');

        const eventId1 = `evt_http_7e_${Date.now()}`;
        createdEventIds.push(eventId1);

        // Intentionally use pretty-printed JSON with multi-line indentation
        // This exercises raw-body capture (JSON.stringify would strip whitespace and fail)
        const rawPayloadString = JSON.stringify({
            id: eventId1,
            event: 'payment.captured',
            contains: ['payment'],
            payload: {
                payment: {
                    entity: {
                        id: `pay_http_${Date.now()}`,
                        order_id: `order_http_${Date.now()}`,
                        amount: 89900,
                        currency: 'INR',
                        status: 'captured'
                    }
                }
            }
        }, null, 2);

        const rawPayloadBuffer = Buffer.from(rawPayloadString, 'utf8');

        // Calculate authentic HMAC-SHA256 signature using the exact raw bytes
        const validSignature = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(rawPayloadBuffer)
            .digest('hex');

        // Send HTTP POST to actual Express route
        const validResponse = await axios.post(WEBHOOK_URL, rawPayloadString, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': validSignature
            }
        });

        assertCheck('Actual Express route returns HTTP 200 for valid raw-body signature', validResponse.status === 200);
        assertCheck('Response confirms event was processed', validResponse.data.success === true && validResponse.data.result.status === 'PROCESSED');
        assertCheck('Event ID matches test event ID', validResponse.data.result.eventId === eventId1);

        // -------------------------------------------------------------
        // TEST 2: Modified Body with Mismatched Signature Rejected
        // -------------------------------------------------------------
        console.log('\n--- 2. Testing Modified Body Rejection on Express Route ---');

        const eventId2 = `evt_http_7e_tampered_${Date.now()}`;
        createdEventIds.push(eventId2);

        // Original authentic payload
        const originalPayloadString = JSON.stringify({
            id: eventId2,
            event: 'payment.captured',
            contains: ['payment'],
            payload: {
                payment: {
                    entity: {
                        id: `pay_http_tamper_${Date.now()}`,
                        order_id: `order_http_tamper_${Date.now()}`,
                        amount: 89900,
                        currency: 'INR',
                        status: 'captured'
                    }
                }
            }
        }, null, 2);

        // Signature generated for original payload
        const originalSignature = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(Buffer.from(originalPayloadString, 'utf8'))
            .digest('hex');

        // Tamper with the amount in the payload sent to the server (89900 -> 19900)
        const tamperedPayloadString = originalPayloadString.replace('89900', '19900');

        let tamperedError = null;
        try {
            await axios.post(WEBHOOK_URL, tamperedPayloadString, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': originalSignature // Mismatched signature
                }
            });
        } catch (err) {
            tamperedError = err.response;
        }

        assertCheck('Tampered body rejected by Express route (HTTP 401 error returned)', tamperedError && tamperedError.status === 401);
        assertCheck('Tampered body error indicates signature verification failure', 
            tamperedError && tamperedError.data && (
                tamperedError.data.message === 'Webhook signature verification failed' ||
                tamperedError.data.error?.message === 'Webhook signature verification failed'
            )
        );

        // -------------------------------------------------------------
        // TEST 3: Invalid Signature Hash Rejected
        // -------------------------------------------------------------
        console.log('\n--- 3. Testing Invalid Signature Hash Rejection on Express Route ---');

        const eventId3 = `evt_http_7e_bad_sig_${Date.now()}`;
        createdEventIds.push(eventId3);

        const badSigPayloadString = JSON.stringify({
            id: eventId3,
            event: 'payment.captured',
            payload: {
                payment: {
                    entity: {
                        id: `pay_bad_sig_${Date.now()}`,
                        amount: 50000
                    }
                }
            }
        });

        const fakeSignature = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        let invalidSigError = null;
        try {
            await axios.post(WEBHOOK_URL, badSigPayloadString, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': fakeSignature
                }
            });
        } catch (err) {
            invalidSigError = err.response;
        }

        assertCheck('Invalid signature rejected by Express route (HTTP 401 error returned)', invalidSigError && invalidSigError.status === 401);

        // -------------------------------------------------------------
        // TEST 3B: Missing Signature & Malformed Request Rejected (HTTP 400)
        // -------------------------------------------------------------
        console.log('\n--- 3B. Testing Missing Signature & Malformed Body Rejection (HTTP 400) ---');
        const eventId3b = `evt_http_7e_missing_sig_${Date.now()}`;
        createdEventIds.push(eventId3b);
        let missingSigErr = null;
        try {
            await axios.post(WEBHOOK_URL, JSON.stringify({ id: eventId3b, event: 'payment.captured' }), {
                headers: { 'Content-Type': 'application/json' }
            });
        } catch (err) {
            missingSigErr = err.response;
        }
        assertCheck('Missing signature rejected with HTTP 400', missingSigErr && missingSigErr.status === 400);

        let malformedErr = null;
        try {
            await axios.post(WEBHOOK_URL, '{}', {
                headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': fakeSignature }
            });
        } catch (err) {
            malformedErr = err.response;
        }
        assertCheck('Empty/malformed webhook body rejected with HTTP 400', malformedErr && malformedErr.status === 400);

        // -------------------------------------------------------------
        // TEST 3C: Missing rawBody in Production (HTTP 500)
        // -------------------------------------------------------------
        console.log('\n--- 3C. Testing Missing rawBody in Production (HTTP 500) ---');
        const webhookService = require('../../services/webhookService');
        const prevEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        const eventId3c = `evt_http_7e_no_raw_${Date.now()}`;
        createdEventIds.push(eventId3c);
        let missingRawErr = null;
        try {
            await webhookService.processPaymentWebhook({
                eventId: eventId3c,
                eventType: 'payment.captured',
                payload: { payment: { entity: { id: 'pay_noraw' } } },
                signature: fakeSignature,
                rawBody: null
            });
        } catch (err) {
            missingRawErr = err;
        } finally {
            process.env.NODE_ENV = prevEnv;
        }
        assertCheck('Missing rawBody in production throws HTTP 500 error', missingRawErr && missingRawErr.statusCode === 500);

        // -------------------------------------------------------------
        // TEST 4: Replayed Event Returns IGNORED_DUPLICATE (Idempotency)
        // -------------------------------------------------------------
        console.log('\n--- 4. Testing Idempotent Replay on Express Route ---');

        // Send the exact same eventId1 again with valid signature
        const replayResponse = await axios.post(WEBHOOK_URL, rawPayloadString, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': validSignature
            }
        });

        assertCheck('Replayed event returns HTTP 200', replayResponse.status === 200);
        assertCheck('Replayed event returns IGNORED_DUPLICATE status', replayResponse.data.success === true && replayResponse.data.result.status === 'IGNORED_DUPLICATE');

        // -------------------------------------------------------------
        // TEST 5: Verify Ordinary JSON API Endpoints Still Work Normally
        // -------------------------------------------------------------
        console.log('\n--- 5. Verifying Standard Express JSON Body Parsing Unaffected ---');

        // Probe standard API health route
        const healthResponse = await axios.get(`http://127.0.0.1:${TEST_PORT}/api/health/live`);
        assertCheck('Health check live endpoint returns HTTP 200', healthResponse.status === 200 && healthResponse.data.status === 'UP');

        // Probe root status endpoint
        const rootResponse = await axios.get(`http://127.0.0.1:${TEST_PORT}/`);
        assertCheck('Root endpoint returns HTTP 200 JSON', rootResponse.status === 200 && rootResponse.data.status === 'online');

        // -------------------------------------------------------------
        // TEST 6: x-razorpay-event-id Header Preference & Deduplication
        // -------------------------------------------------------------
        console.log('\n--- 6. Testing x-razorpay-event-id Header Preference on POST /api/webhooks/razorpay ---');

        const headerEventId = `evt_hdr_${Date.now()}`;
        createdEventIds.push(headerEventId);

        const bodyWithoutId = JSON.stringify({
            event: 'payment.captured',
            payload: {
                payment: {
                    entity: {
                        id: `pay_hdr_${Date.now()}`,
                        order_id: `order_hdr_${Date.now()}`,
                        amount: 49900,
                        currency: 'INR',
                        status: 'captured'
                    }
                }
            }
        });
        const headerSig = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(Buffer.from(bodyWithoutId, 'utf8'))
            .digest('hex');

        const hdrRes1 = await axios.post(`${WEBHOOK_URL}/razorpay`, bodyWithoutId, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': headerSig,
                'x-razorpay-event-id': headerEventId
            }
        });
        assertCheck('Header event ID is preferred when body.id is absent', hdrRes1.status === 200 && hdrRes1.data.result.eventId === headerEventId && hdrRes1.data.result.status === 'PROCESSED');

        const hdrRes2 = await axios.post(`${WEBHOOK_URL}/razorpay`, bodyWithoutId, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': headerSig,
                'x-razorpay-event-id': headerEventId
            }
        });
        assertCheck('Duplicate delivery with same x-razorpay-event-id returns IGNORED_DUPLICATE', hdrRes2.status === 200 && hdrRes2.data.result.status === 'IGNORED_DUPLICATE');

        // -------------------------------------------------------------
        // TEST 7: Duplicate refund.processed Does Not Double-Apply refund_amount
        // -------------------------------------------------------------
        console.log('\n--- 7. Testing Duplicate refund.processed Idempotency ---');

        const [uRows] = await pool.execute('SELECT id FROM users ORDER BY id ASC LIMIT 1');
        const testUserId = uRows[0].id;
        const rzpOrderId = `order_ref_test_${Date.now()}`;
        const rzpPayId = `pay_ref_test_${Date.now()}`;
        const rzpRefundId = `rfnd_ref_test_${Date.now()}`;

        const [orderInsert] = await pool.execute(
            `INSERT INTO orders (buyer_id, total_price, shipping_address, status)
             VALUES (?, 500.00, '123 Test St, Mumbai', 'confirmed')`,
            [testUserId]
        );
        tempOrderId = orderInsert.insertId;

        const [payInsert] = await pool.execute(
            `INSERT INTO payments (order_id, user_id, razorpay_order_id, razorpay_payment_id, amount, refund_amount, status)
             VALUES (?, ?, ?, ?, 500.00, 0.00, 'CAPTURED')`,
            [tempOrderId, testUserId, rzpOrderId, rzpPayId]
        );
        tempPaymentId = payInsert.insertId;

        const refundBody = JSON.stringify({
            event: 'refund.processed',
            payload: {
                refund: {
                    entity: {
                        id: rzpRefundId,
                        payment_id: rzpPayId,
                        amount: 25000,
                        currency: 'INR',
                        status: 'processed'
                    }
                }
            }
        });
        const refundSig = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(Buffer.from(refundBody, 'utf8'))
            .digest('hex');

        const refundEvt1 = `evt_ref_1_${Date.now()}`;
        const refundEvt2 = `evt_ref_2_${Date.now()}`;
        createdEventIds.push(refundEvt1, refundEvt2);

        const refRes1 = await axios.post(`${WEBHOOK_URL}/razorpay`, refundBody, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': refundSig,
                'x-razorpay-event-id': refundEvt1
            }
        });
        assertCheck('First refund.processed returns PROCESSED', refRes1.status === 200 && refRes1.data.result.status === 'PROCESSED');

        // Exact replay (same x-razorpay-event-id)
        const refResDupHeader = await axios.post(`${WEBHOOK_URL}/razorpay`, refundBody, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': refundSig,
                'x-razorpay-event-id': refundEvt1
            }
        });
        assertCheck('Exact refund.processed replay returns IGNORED_DUPLICATE', refResDupHeader.status === 200 && refResDupHeader.data.result.status === 'IGNORED_DUPLICATE');

        // Replay with a DIFFERENT x-razorpay-event-id (verifies row-level refund_amount guard)
        const refResDiffHeader = await axios.post(`${WEBHOOK_URL}/razorpay`, refundBody, {
            headers: {
                'Content-Type': 'application/json',
                'x-razorpay-signature': refundSig,
                'x-razorpay-event-id': refundEvt2
            }
        });
        assertCheck('Replay with different event ID still returns HTTP 200', refResDiffHeader.status === 200);

        const [payCheckRows] = await pool.execute('SELECT status, refund_amount FROM payments WHERE id = ?', [tempPaymentId]);
        assertCheck('payments.refund_amount is 250.00 (not double-counted to 500.00)', parseFloat(payCheckRows[0].refund_amount) === 250.00 && payCheckRows[0].status === 'PARTIALLY_REFUNDED');

        const [refCheckRows] = await pool.execute('SELECT id, status FROM payment_refunds WHERE razorpay_refund_id = ?', [rzpRefundId]);
        if (refCheckRows.length > 0) tempRefundId = refCheckRows[0].id;
        assertCheck('Exactly one REFUND_COMPLETED row exists for razorpay_refund_id', refCheckRows.length === 1 && refCheckRows[0].status === 'REFUND_COMPLETED');

        // -------------------------------------------------------------
        // TEST 8: Concurrent refund.processed Delivery (Promise.all)
        // -------------------------------------------------------------
        console.log('\n--- 8. Testing Concurrent refund.processed Delivery (Different Event IDs) ---');

        const concRzpOrderId = `order_conc_test_${Date.now()}`;
        const concRzpPayId = `pay_conc_test_${Date.now()}`;
        const concRzpRefundId = `rfnd_conc_test_${Date.now()}`;

        const [concOrderInsert] = await pool.execute(
            `INSERT INTO orders (buyer_id, total_price, shipping_address, status)
             VALUES (?, 500.00, '456 Concurrent Rd, Mumbai', 'confirmed')`,
            [testUserId]
        );
        concOrderId = concOrderInsert.insertId;

        const [concPayInsert] = await pool.execute(
            `INSERT INTO payments (order_id, user_id, razorpay_order_id, razorpay_payment_id, amount, refund_amount, status)
             VALUES (?, ?, ?, ?, 500.00, 0.00, 'CAPTURED')`,
            [concOrderId, testUserId, concRzpOrderId, concRzpPayId]
        );
        concPaymentId = concPayInsert.insertId;

        const concRefundBody = JSON.stringify({
            event: 'refund.processed',
            payload: {
                refund: {
                    entity: {
                        id: concRzpRefundId,
                        payment_id: concRzpPayId,
                        amount: 30000,
                        currency: 'INR',
                        status: 'processed'
                    }
                }
            }
        });
        const concRefundSig = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(Buffer.from(concRefundBody, 'utf8'))
            .digest('hex');

        const concEvt1 = `evt_conc_1_${Date.now()}`;
        const concEvt2 = `evt_conc_2_${Date.now()}`;
        createdEventIds.push(concEvt1, concEvt2);

        const [concRes1, concRes2] = await Promise.all([
            axios.post(`${WEBHOOK_URL}/razorpay`, concRefundBody, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': concRefundSig,
                    'x-razorpay-event-id': concEvt1
                }
            }),
            axios.post(`${WEBHOOK_URL}/razorpay`, concRefundBody, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': concRefundSig,
                    'x-razorpay-event-id': concEvt2
                }
            })
        ]);

        assertCheck('Both concurrent refund.processed requests succeed with HTTP 200', concRes1.status === 200 && concRes2.status === 200);

        const [concPayRows] = await pool.execute('SELECT status, refund_amount FROM payments WHERE id = ?', [concPaymentId]);
        assertCheck('Concurrent refund.processed does NOT double-count refund_amount (300.00, not 500.00/600.00)', parseFloat(concPayRows[0].refund_amount) === 300.00 && concPayRows[0].status === 'PARTIALLY_REFUNDED');

        const [concRefRows] = await pool.execute('SELECT id, status, amount FROM payment_refunds WHERE razorpay_refund_id = ?', [concRzpRefundId]);
        if (concRefRows.length > 0) concRefundId = concRefRows[0].id;
        assertCheck('Exactly one REFUND_COMPLETED row exists after concurrent delivery', concRefRows.length === 1 && concRefRows[0].status === 'REFUND_COMPLETED' && parseFloat(concRefRows[0].amount) === 300.00);

        const [concOrderRows] = await pool.execute('SELECT status FROM orders WHERE id = ?', [concOrderId]);
        assertCheck('Order status updated to partially_refunded consistently', concOrderRows[0].status === 'partially_refunded');

        // -------------------------------------------------------------
        // TEST 9: Concurrent refund.processed Delivery with EXACT SAME x-razorpay-event-id
        // -------------------------------------------------------------
        console.log('\n--- 9. Testing Concurrent refund.processed Delivery (EXACT SAME x-razorpay-event-id) ---');

        const sameEvtRzpOrderId = `order_same_evt_${Date.now()}`;
        const sameEvtRzpPayId = `pay_same_evt_${Date.now()}`;
        const sameEvtRzpRefundId = `rfnd_same_evt_${Date.now()}`;
        const sharedEventId = `evt_same_concurrent_${Date.now()}`;
        createdEventIds.push(sharedEventId);

        const [sameOrderInsert] = await pool.execute(
            `INSERT INTO orders (buyer_id, total_price, shipping_address, status)
             VALUES (?, 500.00, '789 SameEvent Ave, Mumbai', 'confirmed')`,
            [testUserId]
        );
        sameEvtOrderId = sameOrderInsert.insertId;

        const [samePayInsert] = await pool.execute(
            `INSERT INTO payments (order_id, user_id, razorpay_order_id, razorpay_payment_id, amount, refund_amount, status)
             VALUES (?, ?, ?, ?, 500.00, 0.00, 'CAPTURED')`,
            [sameEvtOrderId, testUserId, sameEvtRzpOrderId, sameEvtRzpPayId]
        );
        sameEvtPaymentId = samePayInsert.insertId;

        const sameEvtBody = JSON.stringify({
            event: 'refund.processed',
            payload: {
                refund: {
                    entity: {
                        id: sameEvtRzpRefundId,
                        payment_id: sameEvtRzpPayId,
                        amount: 15000,
                        currency: 'INR',
                        status: 'processed'
                    }
                }
            }
        });
        const sameEvtSig = crypto
            .createHmac('sha256', TEST_WEBHOOK_SECRET)
            .update(Buffer.from(sameEvtBody, 'utf8'))
            .digest('hex');

        const [sameRes1, sameRes2] = await Promise.all([
            axios.post(`${WEBHOOK_URL}/razorpay`, sameEvtBody, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': sameEvtSig,
                    'x-razorpay-event-id': sharedEventId
                }
            }),
            axios.post(`${WEBHOOK_URL}/razorpay`, sameEvtBody, {
                headers: {
                    'Content-Type': 'application/json',
                    'x-razorpay-signature': sameEvtSig,
                    'x-razorpay-event-id': sharedEventId
                }
            })
        ]);

        assertCheck('Both concurrent same-event-id requests return HTTP 200 (no ER_DUP_ENTRY/409)', sameRes1.status === 200 && sameRes2.status === 200);

        const statuses = [sameRes1.data?.result?.status, sameRes2.data?.result?.status].sort();
        assertCheck('Exactly one request is PROCESSED and the other is IGNORED_DUPLICATE', statuses[0] === 'IGNORED_DUPLICATE' && statuses[1] === 'PROCESSED');

        const [samePayRows] = await pool.execute('SELECT status, refund_amount FROM payments WHERE id = ?', [sameEvtPaymentId]);
        assertCheck('payments.refund_amount is 150.00 (never double-counted)', parseFloat(samePayRows[0].refund_amount) === 150.00 && samePayRows[0].status === 'PARTIALLY_REFUNDED');

        const [sameRefRows] = await pool.execute('SELECT id, status, amount FROM payment_refunds WHERE razorpay_refund_id = ?', [sameEvtRzpRefundId]);
        if (sameRefRows.length > 0) sameEvtRefundId = sameRefRows[0].id;
        assertCheck('Exactly one REFUND_COMPLETED row exists for same-event-id concurrent delivery', sameRefRows.length === 1 && sameRefRows[0].status === 'REFUND_COMPLETED' && parseFloat(sameRefRows[0].amount) === 150.00);

        console.log(`\nAll ${totalChecks}/${totalChecks} HTTP route integration checks PASSED successfully!`);
        return true;
    } finally {
        if (serverInstance) {
            await new Promise((resolve) => serverInstance.close(resolve));
        }

        // Clean up test events and temporary refund/payment/order rows from database
        try {
            if (sameEvtRefundId) {
                await pool.execute('DELETE FROM payment_refunds WHERE id = ?', [sameEvtRefundId]);
            }
            if (sameEvtPaymentId) {
                await pool.execute('DELETE FROM payments WHERE id = ?', [sameEvtPaymentId]);
            }
            if (sameEvtOrderId) {
                await pool.execute('DELETE FROM orders WHERE id = ?', [sameEvtOrderId]);
            }
            if (concRefundId) {
                await pool.execute('DELETE FROM payment_refunds WHERE id = ?', [concRefundId]);
            }
            if (concPaymentId) {
                await pool.execute('DELETE FROM payments WHERE id = ?', [concPaymentId]);
            }
            if (concOrderId) {
                await pool.execute('DELETE FROM orders WHERE id = ?', [concOrderId]);
            }
            if (tempRefundId) {
                await pool.execute('DELETE FROM payment_refunds WHERE id = ?', [tempRefundId]);
            }
            if (tempPaymentId) {
                await pool.execute('DELETE FROM payments WHERE id = ?', [tempPaymentId]);
            }
            if (tempOrderId) {
                await pool.execute('DELETE FROM orders WHERE id = ?', [tempOrderId]);
            }
            if (createdEventIds.length > 0) {
                for (const eid of createdEventIds) {
                    await pool.execute('DELETE FROM payment_webhook_events WHERE event_id = ?', [eid]);
                }
            }
        } catch (err) {
            console.warn('Test cleanup warning:', err.message);
        }
        await pool.end();
    }
}

runRouteIntegrationTests().then(() => {
    process.exit(0);
}).catch((err) => {
    console.error('Integration test failed:', err);
    process.exit(1);
});
