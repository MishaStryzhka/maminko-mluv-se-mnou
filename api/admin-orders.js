import { createTestLabel, testLabelsEnabled, liveConfig, liveLabel, currentStatus } from './_lib/balikovna-label.js';
import { previewLabelForOrder, liveLabelForOrder, refreshCarrierStatus, outstandingCarrierOrders } from './_lib/db.js';
import { getAdminSession } from './_lib/admin-auth.js';
import { randomUUID } from 'node:crypto';
import { claimPaidConfirmation, releaseConfirmationClaim, markConfirmationSent, markOrderShipped, removeOrderFromAdmin, listOrdersForAdmin } from './_lib/db.js';
import { refundPaymentView } from './_lib/stripe-refunds.js';

export function mapOrder(row) {
    const payment = refundPaymentView(row);
    return {
        orderNumber: row.order_number,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lang: row.lang,
        productCode: row.product_code,
        productName: row.product_name,
        productPrice: row.product_price,
        digitalConsentAt: row.digital_consent_at ?? null,
        currency: row.currency,
        customer: {
            name: row.customer_name,
            email: row.customer_email,
            phone: row.customer_phone,
        },
        shipping: {
            method: row.shipping_method,
            carrierNumber: row.carrier_number, carrierPending: Boolean(row.carrier_request && !row.carrier_number),
            carrierStatus: row.carrier_status, checkedAt: row.carrier_checked_at,
            trackingNumber: row.tracking_number,
            shippedAt: row.shipped_at,
            price: row.shipping_price,
            status: payment.refund.hold && row.shipping_status === 'ready' ? 'not_ready' : row.shipping_status,
            pickup: row.shipping_method === 'pickup' ? {
                id: row.pickup_point_id,
                name: row.pickup_point_name,
                zip: row.pickup_point_zip,
                address: row.pickup_point_address,
                type: row.pickup_point_type,
            } : null,
            address: row.shipping_method === 'address' ? {
                street: row.address_street,
                city: row.address_city,
                zip: row.address_zip,
                country: row.address_country,
            } : null,
        },
        totalAmount: row.total_amount,
        confirmationEmail: {
            status: row.confirmation_email_status,
            attempts: row.confirmation_email_attempts,
            sentAt: row.confirmation_email_sent_at,
        },
        payment: {
            ...payment,
            provider: row.payment_provider,
            testMode: row.payment_test_mode,
            stripeSessionId: row.stripe_session_id,
            stripePaymentIntentId: row.stripe_payment_intent_id,
            stripeState: row.stripe_payment_status,
            gopayPaymentId: row.gopay_payment_id,
            gopayState: row.gopay_state,
            paidAt: row.paid_at,
        },
    };
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    if (!['GET', 'POST'].includes(req.method)) {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
    }

    try {
        if (req.method === 'GET' && req.query?.carrierSync === 'daily') {
            if (!process.env.CRON_SECRET || req.headers.authorization !== 'Bearer ' + process.env.CRON_SECRET) {
                return res.status(401).end();
            }
            if (!liveConfig()) return res.status(200).json({ active: false });
            const rows = await outstandingCarrierOrders(8);
            const results = await Promise.allSettled(rows.map(row => refreshCarrierStatus(row.order_number, currentStatus)));
            const failed = results.filter(result => result.status === 'rejected').length;
            return res.status(failed ? 502 : 200).json({ checked: results.filter(result => result.value === true).length, failed });
        }
        const user = await getAdminSession(req);
        if (!user) return res.status(401).json({ error: 'UNAUTHORIZED' });
        if (!['admin', 'sales', 'accountant'].includes(user.role)) {
            return res.status(403).json({ error: 'FORBIDDEN' });
        }

        if (req.method === 'POST') {
            if (req.headers['x-order-action'] === 'remove-order') {
                if (user.role !== 'admin') return res.status(403).json({ error: 'FORBIDDEN' });
                const number = req.body?.orderNumber;
                if (typeof number !== 'string' || !number || number.length > 64) return res.status(400).json({ error: 'INVALID_REQUEST' });
                const removed = await removeOrderFromAdmin(number);
                return removed ? res.status(200).json({ removed }) : res.status(409).json({ error: 'ORDER_NOT_REMOVABLE' });
            }
            if (!['admin', 'sales'].includes(user.role)) return res.status(403).json({ error: 'FORBIDDEN' });
            if (['live-label', 'carrier-status'].includes(req.headers['x-order-action'])) {
                if (!liveConfig()) return res.status(503).json({ error: 'LABEL_DISABLED' });
                const number = req.body?.orderNumber;
                if (typeof number !== 'string' || !/^MAM-[A-Z0-9-]{1,55}$/.test(number)) return res.status(400).end();
                if (req.headers['x-order-action'] === 'carrier-status') {
                    const refreshed = await refreshCarrierStatus(number, currentStatus);
                    return res.status(200).json({ refreshed });
                }
                const label = await liveLabelForOrder(number, liveLabel);
                if (!label) return res.status(409).json({ error: 'ORDER_NOT_READY' });
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="Balikovna-${number}.pdf"`);
                res.setHeader('X-Parcel-Number', label.tracking);
                return res.status(200).send(Buffer.from(label.file, 'base64'));
            }
            if (req.headers['x-order-action'] === 'print-label') {
                if (!testLabelsEnabled()) return res.status(503).json({ error: 'LABEL_DISABLED' });
                const number = req.body?.orderNumber;
                if (typeof number !== 'string' || !/^MAM-[A-Z0-9-]{1,55}$/.test(number)) return res.status(400).end();
                const file = await previewLabelForOrder(number, createTestLabel, req.body?.separateSample === true);
                if (!file) return res.status(409).json({ error: 'CHECK_LABEL_STATUS' });
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="TEST-${number}.pdf"`);
                return res.status(200).send(Buffer.from(file, 'base64'));
            }
            if (req.headers['x-order-action'] === 'mark-shipped') {
                const { orderNumber, trackingNumber } = req.body || {};
                if (typeof orderNumber !== 'string' || !orderNumber || orderNumber.length > 64 ||
                    typeof trackingNumber !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(trackingNumber.trim())) {
                    return res.status(400).json({ error: 'INVALID_TRACKING' });
                }
                const shipped = await markOrderShipped(orderNumber, trackingNumber.trim());
                return shipped ? res.status(200).json({ shipped }) : res.status(409).json({ error: 'ORDER_NOT_READY' });
            }
            if (req.headers['x-order-action'] !== 'resend-confirmation') return res.status(400).json({ error: 'INVALID_ACTION' });
            const { orderNumber, attempts } = req.body || {};
            if (typeof orderNumber !== 'string' || orderNumber.length > 64 || !Number.isSafeInteger(attempts) || attempts < 0) {
                return res.status(400).json({ error: 'INVALID_REQUEST' });
            }
            const claimId = randomUUID();
            const order = await claimPaidConfirmation(orderNumber, claimId, false, { expectedAttempts: attempts });
            if (!order) return res.status(409).json({ error: 'ORDER_NOT_AVAILABLE' });
            try {
                const { sendConfirmationEmail } = await import('./_lib/confirmation-email.js');
                await sendConfirmationEmail(order, { resendId: claimId });
            } catch {
                await releaseConfirmationClaim(orderNumber, claimId);
                return res.status(502).json({ error: 'EMAIL_SEND_FAILED' });
            }
            await markConfirmationSent(orderNumber, claimId);
            return res.status(200).json({ sent: true });
        }
        if (req.query?.orderNumber !== undefined) {
            const number = req.query.orderNumber;
            if (typeof number !== 'string' || !/^MAM-\d{4}-(?:[A-F0-9]{8}|\d{2}-\d{4,})$/i.test(number)) {
                return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
            }
            const [row] = await listOrdersForAdmin(1, { orderNumber: number.toUpperCase() });
            if (!row) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
            return res.status(200).json({ order: mapOrder(row) });
        }

        const limit = Number(req.query?.limit || 100);
        const rows = await listOrdersForAdmin(limit);
        return res.status(200).json({ orders: rows.map(mapOrder), liveLabels: Boolean(liveConfig()) && user.role !== 'accountant', testLabels: testLabelsEnabled() && user.role !== 'accountant' });
    } catch (error) {
        console.error('Admin orders failed', /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'ADMIN_ORDERS_FAILED');
        if (error?.code === 'BALIKOVNA_INVALID_ADDRESS') return res.status(422).json({ error: error.code });
        if (error?.code === 'LABEL_PENDING_RECONCILIATION') return res.status(409).json({ error: error.code });
        if (/^BALIKOVNA_(HTTP_\d{3}|RESULT_\d+|TLS_CERTIFICATE|NO_PDF)$/.test(error?.code || '')) {
            return res.status(502).json({ error: error.code });
        }
        if (error?.code === 'DATABASE_NOT_CONFIGURED') {
            return res.status(503).json({ error: error.code });
        }
        return res.status(500).json({ error: 'ADMIN_ORDERS_FAILED' });
    }
}
