import { randomUUID } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { parseStripeRefundEvent, refundPaymentView } from './stripe-refunds.js';

let schemaReady;

function getSql() {
    if (!process.env.DATABASE_URL) {
        const error = new Error('DATABASE_URL is not configured');
        error.code = 'DATABASE_NOT_CONFIGURED';
        throw error;
    }
    return neon(process.env.DATABASE_URL);
}

export function ensureSchema() {
    if (!schemaReady) schemaReady = initializeOrderSchema(getSql()).catch((error) => {
        schemaReady = undefined;
        throw error;
    });
    return schemaReady;
}

export async function initializeOrderSchema(sql) {
    await sql`CREATE TABLE IF NOT EXISTS order_month_counters (
        period text PRIMARY KEY,
        last_number bigint NOT NULL CHECK (last_number > 0)
    )`;
    await sql`
        CREATE TABLE IF NOT EXISTS orders (
            id uuid PRIMARY KEY,
            order_number text UNIQUE NOT NULL,
            public_token text UNIQUE NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            lang text NOT NULL CHECK (lang IN ('cs','uk')),
            product_code text NOT NULL CHECK (product_code IN ('full','print')),
            product_name text NOT NULL,
            product_price integer NOT NULL CHECK (product_price >= 0),
            currency text NOT NULL DEFAULT 'CZK',
            customer_name text NOT NULL,
            customer_email text NOT NULL,
            customer_phone text NOT NULL,
            shipping_method text NOT NULL CHECK (shipping_method IN ('pickup','address')),
            shipping_price integer NOT NULL CHECK (shipping_price >= 0),
            shipping_status text NOT NULL DEFAULT 'not_ready',
            pickup_point_id text,
            pickup_point_name text,
            pickup_point_zip text,
            pickup_point_address text,
            pickup_point_type text,
            pickup_point_lat double precision,
            pickup_point_lng double precision,
            address_street text,
            address_city text,
            address_zip text,
            address_country text,
            total_amount integer NOT NULL CHECK (total_amount >= 0),
            payment_provider text NOT NULL DEFAULT 'gopay',
            payment_test_mode boolean NOT NULL DEFAULT false,
            payment_status text NOT NULL DEFAULT 'pending',
            gopay_payment_id text UNIQUE,
            gopay_state text,
            gopay_gateway_url text,
            stripe_session_id text UNIQUE,
            stripe_payment_intent_id text,
            stripe_payment_status text,
            stripe_gateway_url text,
            terms_accepted_at timestamptz,
            digital_consent_at timestamptz,
            confirmation_email_status text NOT NULL DEFAULT 'pending',
            confirmation_email_claim_id text,
            confirmation_email_claimed_at timestamptz,
            confirmation_email_attempts integer NOT NULL DEFAULT 0,
            confirmation_email_sent_at timestamptz,
            paid_at timestamptz
        )
    `;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_removed_at timestamptz`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS carrier_request text, ADD COLUMN IF NOT EXISTS carrier_number text, ADD COLUMN IF NOT EXISTS carrier_status text, ADD COLUMN IF NOT EXISTS carrier_checked_at timestamptz`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number text, ADD COLUMN IF NOT EXISTS shipped_at timestamptz`;
    // Existing GoPay-era databases need additive migrations as well.
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_session_id text`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_test_mode boolean NOT NULL DEFAULT false`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_payment_intent_id text`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_payment_status text`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_gateway_url text`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS digital_consent_at timestamptz`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmation_email_status text NOT NULL DEFAULT 'pending'`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmation_email_claim_id text`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmation_email_claimed_at timestamptz`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmation_email_attempts integer NOT NULL DEFAULT 0`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmation_email_sent_at timestamptz`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS orders_stripe_session_id_idx ON orders (stripe_session_id)`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS orders_stripe_intent_mode_idx
              ON orders (stripe_payment_intent_id, payment_test_mode)
              WHERE payment_provider = 'stripe' AND stripe_payment_intent_id IS NOT NULL`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_refunds jsonb NOT NULL DEFAULT '{}'::jsonb`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_refund_hold boolean NOT NULL DEFAULT false`;
    // Durable, minimal signed evidence also fences an order when a refund
    // arrives before Checkout has linked its PaymentIntent. No card/customer data.
    await sql`CREATE TABLE IF NOT EXISTS stripe_refund_evidence (
        refund_id text NOT NULL,
        payment_test_mode boolean NOT NULL,
        payment_intent_id text NOT NULL,
        charge_id text NOT NULL,
        amount bigint NOT NULL CHECK (amount > 0),
        currency text NOT NULL,
        event_created bigint NOT NULL,
        status_rank integer NOT NULL,
        record jsonb NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (refund_id, payment_test_mode)
    )`;
    await sql`CREATE INDEX IF NOT EXISTS stripe_refund_evidence_intent_idx
              ON stripe_refund_evidence (payment_intent_id, payment_test_mode)`;
}

export async function insertOrder(order, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        WITH allocated AS (
            INSERT INTO order_month_counters (period, last_number)
            VALUES (to_char(now() AT TIME ZONE 'Europe/Prague', 'YYYY-MM'), 1)
            ON CONFLICT (period) DO UPDATE SET last_number = order_month_counters.last_number + 1
            RETURNING 'MAM-' || period || '-' ||
                lpad(last_number::text, greatest(4, length(last_number::text)), '0') AS number
        )
        INSERT INTO orders (
            id, order_number, public_token, lang, product_code, product_name,
            product_price, customer_name, customer_email, customer_phone,
            shipping_method, shipping_price, pickup_point_id, pickup_point_name,
            pickup_point_zip, pickup_point_address, pickup_point_type,
            pickup_point_lat, pickup_point_lng, address_street, address_city,
            address_zip, address_country, total_amount, payment_provider, payment_test_mode,
            terms_accepted_at, digital_consent_at
        ) VALUES (
            ${order.id}, (SELECT number FROM allocated), ${order.publicToken}, ${order.lang},
            ${order.productCode}, ${order.productName}, ${order.productPrice},
            ${order.customerName}, ${order.customerEmail}, ${order.customerPhone},
            ${order.shippingMethod}, ${order.shippingPrice}, ${order.pickupPointId},
            ${order.pickupPointName}, ${order.pickupPointZip}, ${order.pickupPointAddress},
            ${order.pickupPointType}, ${order.pickupPointLat}, ${order.pickupPointLng},
            ${order.addressStreet}, ${order.addressCity}, ${order.addressZip},
            ${order.addressCountry}, ${order.totalAmount}, ${order.paymentProvider || 'gopay'}, ${order.paymentTestMode || false},
            now(), ${order.digitalConsent ? new Date().toISOString() : null}
        )
        RETURNING *
    `;
    return rows[0];
}

export async function attachGoPayPayment(orderNumber, payment) {
    await ensureSchema();
    const sql = getSql();
    const rows = await sql`
        UPDATE orders
        SET gopay_payment_id = ${String(payment.id)},
            gopay_state = ${payment.state || null},
            gopay_gateway_url = ${payment.gw_url || null},
            updated_at = now()
        WHERE order_number = ${orderNumber}
        RETURNING *
    `;
    return rows[0];
}

export async function attachStripeSession(orderNumber, session) {
    await ensureSchema();
    const sql = getSql();
    const rows = await sql`
        UPDATE orders
        SET stripe_session_id = ${session.id},
            stripe_payment_status = COALESCE(stripe_payment_status, ${session.payment_status || 'unpaid'}),
            stripe_gateway_url = ${session.url || null},
            updated_at = now()
        WHERE order_number = ${orderNumber} AND payment_provider = 'stripe'
          AND (stripe_session_id IS NULL OR stripe_session_id = ${session.id})
        RETURNING *
    `;
    if (!rows[0]) throw new Error('Stripe session could not be linked to the order');
    return rows[0];
}

// Only a signature-verified Stripe webhook may call this. Check the amount,
// currency, order UUID, and session ID before changing a payment state.
export async function updateStripePaymentState(session, nextStatus, options = {}) {
    const isPaid = nextStatus === 'paid';
    const intent = typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id || null;
    if (!['pending', 'paid', 'failed', 'cancelled'].includes(nextStatus)
        || session?.object !== 'checkout.session' || session?.mode !== 'payment'
        || typeof session?.id !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(session.id)
        || typeof session.client_reference_id !== 'string' || !session.client_reference_id
        || typeof session.metadata?.orderId !== 'string'
        || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session.metadata.orderId)
        || typeof session.livemode !== 'boolean'
        || !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0
        || typeof session.currency !== 'string' || !/^[a-z]{3}$/.test(session.currency)
        || (intent !== null && (typeof intent !== 'string' || !/^pi_[A-Za-z0-9_]+$/.test(intent)))
        || (isPaid && !intent)) return null;
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        UPDATE orders
        SET stripe_session_id = ${session.id},
            stripe_payment_intent_id = COALESCE(${intent}, stripe_payment_intent_id),
            stripe_payment_status = CASE WHEN payment_status = 'paid' THEN 'paid' ELSE ${session.payment_status || 'unpaid'} END,
            payment_status = CASE
                WHEN payment_status = 'paid' THEN 'paid'
                WHEN ${nextStatus} = 'pending' AND payment_status IN ('failed', 'cancelled') THEN payment_status
                ELSE ${nextStatus}
            END,
            stripe_refund_hold = stripe_refund_hold OR stripe_refunds <> '{}'::jsonb OR EXISTS (
                SELECT 1 FROM stripe_refund_evidence r
                WHERE r.payment_intent_id = COALESCE(${intent}, orders.stripe_payment_intent_id)
                  AND r.payment_test_mode = orders.payment_test_mode
            ),
            shipping_status = CASE WHEN shipping_status = 'ready' AND (
                stripe_refund_hold OR stripe_refunds <> '{}'::jsonb OR EXISTS (
                    SELECT 1 FROM stripe_refund_evidence r
                    WHERE r.payment_intent_id = COALESCE(${intent}, orders.stripe_payment_intent_id)
                      AND r.payment_test_mode = orders.payment_test_mode
                )
            ) THEN 'not_ready' ELSE shipping_status END,
            paid_at = CASE WHEN ${isPaid} AND paid_at IS NULL THEN now() ELSE paid_at END,
            updated_at = now()
        WHERE order_number = ${session.client_reference_id}
          AND id = ${session.metadata?.orderId || null}
          AND payment_provider = 'stripe'
          AND payment_test_mode = ${session.livemode === false}
          AND total_amount::bigint * 100 = ${session.amount_total}
          AND lower(currency) = ${session.currency || ''}
          AND (stripe_session_id IS NULL OR stripe_session_id = ${session.id})
          AND (stripe_payment_intent_id IS NULL OR ${intent}::text IS NULL OR stripe_payment_intent_id = ${intent})
        RETURNING order_number, payment_test_mode, customer_email, payment_status, stripe_refund_hold
    `;
    return rows[0] || null;
}

export async function updateStripeRefundState(event, options = {}) {
    const parsed = parseStripeRefundEvent(event);
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const incoming = parsed.record;
    const linked = await sql`SELECT total_amount, currency FROM orders
        WHERE payment_provider = 'stripe' AND stripe_payment_intent_id = ${incoming.paymentIntent}
          AND payment_test_mode = ${parsed.testMode} LIMIT 1`;
    if (linked[0] && (linked[0].currency.toLowerCase() !== incoming.currency
        || Number(linked[0].total_amount) * 100 < incoming.amount)) return null;

    // Identity is immutable globally, not merely within one order's JSON.
    // Stale snapshots return the already stored newest record. Stripe ordering
    // is not guaranteed; equal-second terminal states take precedence.
    const evidence = await sql`
        INSERT INTO stripe_refund_evidence AS prior
            (refund_id, payment_test_mode, payment_intent_id, charge_id, amount,
             currency, event_created, status_rank, record)
        VALUES (${incoming.id}, ${parsed.testMode}, ${incoming.paymentIntent}, ${incoming.charge},
                ${incoming.amount}, ${incoming.currency}, ${incoming.eventCreated},
                ${incoming.statusRank}, ${JSON.stringify(incoming)}::jsonb)
        ON CONFLICT (refund_id, payment_test_mode) DO UPDATE SET
            record = CASE WHEN (EXCLUDED.event_created, EXCLUDED.status_rank) > (prior.event_created, prior.status_rank)
                          THEN EXCLUDED.record ELSE prior.record END,
            event_created = GREATEST(prior.event_created, EXCLUDED.event_created),
            status_rank = CASE WHEN (EXCLUDED.event_created, EXCLUDED.status_rank) > (prior.event_created, prior.status_rank)
                               THEN EXCLUDED.status_rank ELSE prior.status_rank END,
            received_at = now()
        WHERE prior.payment_intent_id = EXCLUDED.payment_intent_id
          AND prior.charge_id = EXCLUDED.charge_id AND prior.amount = EXCLUDED.amount
          AND prior.currency = EXCLUDED.currency
        RETURNING record
    `;
    if (!evidence[0]) return null;
    const record = evidence[0].record;
    const activeAmount = ['succeeded', 'pending', 'requires_action'].includes(record.status) ? record.amount : 0;
    // This UPDATE computes from the currently locked row, so concurrent partial
    // refunds cannot overwrite one another. Evidence survives a failure here and
    // blocks email/fulfillment while Stripe retries the reconciliation.
    const rows = await sql`
        UPDATE orders
        SET stripe_refunds = jsonb_set(stripe_refunds, ARRAY[${record.id}]::text[], ${JSON.stringify(record)}::jsonb, true),
            stripe_refund_hold = true,
            shipping_status = CASE WHEN shipping_status = 'ready' THEN 'not_ready' ELSE shipping_status END,
            updated_at = now()
        WHERE payment_provider = 'stripe'
          AND stripe_payment_intent_id = ${record.paymentIntent}
          AND payment_test_mode = ${parsed.testMode}
          AND lower(currency) = ${record.currency}
          AND total_amount::bigint * 100 >= ${record.amount}
          AND payment_status = 'paid'
          AND (
              NOT (stripe_refunds ? ${record.id})
              OR ((stripe_refunds -> ${record.id} ->> 'eventCreated')::bigint,
                  (stripe_refunds -> ${record.id} ->> 'statusRank')::integer)
                 <= (${record.eventCreated}::bigint, ${record.statusRank}::integer)
          )
          AND COALESCE((SELECT sum((item.value ->> 'amount')::bigint)
                        FROM jsonb_each(stripe_refunds) item
                        WHERE item.key <> ${record.id}
                          AND item.value ->> 'status' IN ('succeeded', 'pending', 'requires_action')), 0)
              + ${activeAmount}::bigint <= total_amount::bigint * 100
        RETURNING order_number, payment_status, payment_test_mode, customer_email,
                  total_amount, currency, stripe_refunds, stripe_refund_hold
    `;
    if (rows[0]) return rows[0];
    // Another handler can have applied a newer snapshot while this one waited.
    const current = await sql`SELECT order_number, payment_status, payment_test_mode, customer_email,
                                    total_amount, currency, stripe_refunds, stripe_refund_hold
        FROM orders WHERE payment_provider = 'stripe' AND stripe_payment_intent_id = ${record.paymentIntent}
          AND payment_test_mode = ${parsed.testMode} AND lower(currency) = ${record.currency}
          AND stripe_refunds ? ${record.id}
          AND ((stripe_refunds -> ${record.id} ->> 'eventCreated')::bigint,
               (stripe_refunds -> ${record.id} ->> 'statusRank')::integer)
              > (${record.eventCreated}::bigint, ${record.statusRank}::integer)
        LIMIT 1`;
    return current[0] || null;
}

// Claim a paid order before SMTP. The claim prevents concurrent webhook
// deliveries from sending the same confirmation twice. A stale claim can be
// recovered when Stripe retries after a function crash.
export async function claimPaidConfirmation(orderNumber, claimId, allowTest = false, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        UPDATE orders
        SET confirmation_email_status = 'sending',
            confirmation_email_claim_id = ${claimId},
            confirmation_email_claimed_at = now(),
            confirmation_email_attempts = confirmation_email_attempts + 1,
            updated_at = now()
        WHERE order_number = ${orderNumber}
          AND payment_provider = 'stripe'
          AND payment_status = 'paid'
          AND NOT stripe_refund_hold
          AND stripe_refunds = '{}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r
                          WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                            AND r.payment_test_mode = orders.payment_test_mode)
          AND (NOT payment_test_mode OR (${allowTest === true}
               AND lower(customer_email) = 'info@maminko-mluv-se-mnou.cz'))
          AND (${options.expectedAttempts ?? null}::int IS NULL OR confirmation_email_attempts = ${options.expectedAttempts ?? null})
          AND (
            (confirmation_email_status = 'sent' AND ${options.expectedAttempts !== undefined})
            OR confirmation_email_status IN ('pending', 'failed')
            OR (confirmation_email_status = 'sending'
                AND confirmation_email_claimed_at < now() - interval '10 minutes')
          )
        RETURNING order_number, customer_name, customer_email, lang, payment_test_mode,
                  product_code, product_name, product_price, shipping_method,
                  shipping_price, pickup_point_name, pickup_point_address,
                  pickup_point_zip, address_street, address_city, address_zip,
                  total_amount, digital_consent_at, paid_at
    `;
    return rows[0] || null;
}

export async function getConfirmationState(orderNumber, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        SELECT confirmation_email_status, payment_status,
               stripe_refund_hold OR stripe_refunds <> '{}'::jsonb OR EXISTS (SELECT 1 FROM stripe_refund_evidence r
                   WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                     AND r.payment_test_mode = orders.payment_test_mode) AS stripe_refund_hold
        FROM orders
        WHERE order_number = ${orderNumber} AND payment_provider = 'stripe'
        LIMIT 1
    `;
    return rows[0] || null;
}

export async function markConfirmationSent(orderNumber, claimId, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        UPDATE orders
        SET confirmation_email_status = 'sent',
            confirmation_email_claim_id = NULL,
            confirmation_email_claimed_at = NULL,
            confirmation_email_sent_at = now(),
            shipping_status = CASE WHEN NOT payment_test_mode AND payment_status = 'paid'
                                   AND NOT stripe_refund_hold
                                   AND stripe_refunds = '{}'::jsonb
                                   AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r
                                       WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                                         AND r.payment_test_mode = orders.payment_test_mode)
                                   AND shipping_status = 'not_ready' THEN 'ready' ELSE shipping_status END,
            updated_at = now()
        WHERE order_number = ${orderNumber}
          AND confirmation_email_status = 'sending'
          AND confirmation_email_claim_id = ${claimId}
        RETURNING order_number
    `;
    if (!rows[0]) throw new Error('Confirmation email claim was lost');
    return rows[0];
}

export async function releaseConfirmationClaim(orderNumber, claimId) {
    await ensureSchema();
    const sql = getSql();
    await sql`
        UPDATE orders
        SET confirmation_email_status = CASE WHEN confirmation_email_sent_at IS NULL THEN 'failed' ELSE 'sent' END,
            confirmation_email_claim_id = NULL,
            confirmation_email_claimed_at = NULL,
            updated_at = now()
        WHERE order_number = ${orderNumber}
          AND confirmation_email_status = 'sending'
          AND confirmation_email_claim_id = ${claimId}
    `;
}

export async function findOrderByPaymentId(paymentId) {
    await ensureSchema();
    const sql = getSql();
    const rows = await sql`SELECT * FROM orders WHERE gopay_payment_id = ${String(paymentId)} LIMIT 1`;
    return rows[0] || null;
}

export async function findOrderByPublicToken(orderNumber, publicToken, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        SELECT order_number, created_at, lang, product_code, product_name, product_price,
               currency, shipping_method, shipping_price, shipping_status,
               CASE WHEN shipping_status IN ('sent', 'delivered', 'returned') THEN tracking_number END AS tracking_number,
               pickup_point_name, pickup_point_zip, pickup_point_address,
               address_street, address_city, address_zip, address_country,
               total_amount, payment_status, payment_test_mode, gopay_state, stripe_payment_status, paid_at,
               stripe_refunds || COALESCE((SELECT jsonb_object_agg(r.refund_id, r.record) FROM stripe_refund_evidence r
                         WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                           AND r.payment_test_mode = orders.payment_test_mode), '{}'::jsonb) AS stripe_refunds,
               stripe_refund_hold OR EXISTS (SELECT 1 FROM stripe_refund_evidence r
                   WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                     AND r.payment_test_mode = orders.payment_test_mode) AS stripe_refund_hold
        FROM orders
        WHERE order_number = ${orderNumber} AND public_token = ${publicToken}
        LIMIT 1
    `;
    if (!rows[0]) return null;
    const payment = refundPaymentView(rows[0]);
    const { stripe_refunds, stripe_refund_hold, ...order } = rows[0];
    return {
        ...order,
        payment_status: payment.status,
        payment_original_status: payment.originalStatus,
        refund: payment.refund,
        shipping_status: payment.refund.hold && order.shipping_status === 'ready' ? 'not_ready' : order.shipping_status,
    };
}

export async function updatePaymentState(paymentId, gopayState, paymentStatus) {
    await ensureSchema();
    const sql = getSql();
    const paid = paymentStatus === 'paid';
    const rows = await sql`
        UPDATE orders
        SET gopay_state = ${gopayState},
            payment_status = ${paymentStatus},
            shipping_status = CASE WHEN ${paid} AND shipping_status = 'not_ready' THEN 'ready' ELSE shipping_status END,
            paid_at = CASE WHEN ${paid} AND paid_at IS NULL THEN now() ELSE paid_at END,
            updated_at = now()
        WHERE gopay_payment_id = ${String(paymentId)}
        RETURNING *
    `;
    return rows[0] || null;
}

export async function markOrderShipped(orderNumber, trackingNumber, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        UPDATE orders SET shipping_status = 'sent', tracking_number = ${trackingNumber},
                          shipped_at = now(), updated_at = now()
        WHERE order_number = ${orderNumber} AND shipping_status = 'ready'
          AND (carrier_request IS NULL OR carrier_number = ${trackingNumber})
          AND payment_status = 'paid' AND NOT payment_test_mode
          AND NOT stripe_refund_hold AND stripe_refunds = '{}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r
                          WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                            AND r.payment_test_mode = orders.payment_test_mode)
        RETURNING order_number
    `;
    if (rows.length) return true;
    const existing = await sql`SELECT order_number FROM orders WHERE order_number = ${orderNumber}
        AND shipping_status IN ('sent', 'delivered', 'returned') AND tracking_number = ${trackingNumber}`;
    return existing.length > 0;
}

export async function removeOrderFromAdmin(orderNumber, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const rows = await sql`
        UPDATE orders SET admin_removed_at = now()
        WHERE order_number = ${orderNumber} AND admin_removed_at IS NULL
          AND (payment_test_mode OR (
              paid_at IS NULL AND payment_status IN ('pending', 'failed', 'cancelled')
              AND created_at <= now() - interval '24 hours'
              AND NOT stripe_refund_hold AND stripe_refunds = '{}'::jsonb
              AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r
                  WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                    AND r.payment_test_mode = orders.payment_test_mode)
          ))
        RETURNING order_number
    `;
    return rows.length > 0;
}

export async function listOrdersForAdmin(limit = 100, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
    return sql`
        SELECT order_number, carrier_request, carrier_number, carrier_status, carrier_checked_at, tracking_number, shipped_at, created_at, updated_at, lang, product_code, product_name,
               product_price, currency, customer_name, customer_email, customer_phone,
               shipping_method, shipping_price, shipping_status,
               pickup_point_id, pickup_point_name, pickup_point_zip, pickup_point_address,
               pickup_point_type, address_street, address_city, address_zip, address_country,
               total_amount, payment_status, payment_provider, payment_test_mode, gopay_payment_id, gopay_state,
               stripe_session_id, stripe_payment_intent_id, stripe_payment_status, paid_at,
               confirmation_email_status, confirmation_email_attempts, confirmation_email_sent_at, digital_consent_at,
               stripe_refunds || COALESCE((SELECT jsonb_object_agg(r.refund_id, r.record) FROM stripe_refund_evidence r
                         WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                           AND r.payment_test_mode = orders.payment_test_mode), '{}'::jsonb) AS stripe_refunds,
               stripe_refund_hold OR EXISTS (SELECT 1 FROM stripe_refund_evidence r
                   WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                     AND r.payment_test_mode = orders.payment_test_mode) AS stripe_refund_hold
        FROM orders
        WHERE (${options.orderNumber ?? null}::text IS NULL OR order_number = ${options.orderNumber ?? null})
          AND (admin_removed_at IS NULL OR (NOT payment_test_mode AND (
              paid_at IS NOT NULL OR payment_status = 'paid' OR stripe_refund_hold OR stripe_refunds <> '{}'::jsonb
              OR EXISTS (SELECT 1 FROM stripe_refund_evidence r
                  WHERE r.payment_intent_id = orders.stripe_payment_intent_id
                    AND r.payment_test_mode = orders.payment_test_mode)
          )))
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
    `;
}

// Keep sandbox labels separate from order fulfilment and live tracking numbers.
export async function previewLabelForOrder(number, createLabel, separateSample = false) {
    await ensureSchema();
    const sql = getSql();
    await sql`CREATE TABLE IF NOT EXISTS balikovna_preview_labels (
        order_number text PRIMARY KEY, pdf text, tracking text
    )`;
    await sql`ALTER TABLE balikovna_preview_labels ADD COLUMN IF NOT EXISTS request_id text`;
    const key = process.env.VERCEL_ENV === 'production'
        ? 'production-test:' + number
        : separateSample ? 'sample:' + number : number;
    const [cached] = await sql`SELECT pdf, tracking, request_id FROM balikovna_preview_labels WHERE order_number = ${key}`;
    if (cached?.pdf) return cached.pdf;
    if (cached?.tracking) {
        const { file } = await createLabel(cached.request_id, cached.tracking);
        await sql`UPDATE balikovna_preview_labels SET pdf = ${file} WHERE order_number = ${key} AND tracking = ${cached.tracking}`;
        return file;
    }
    if (cached) {
        const error = new Error('Check previous request before resubmitting');
        error.code = 'LABEL_PENDING_RECONCILIATION';
        throw error;
    }
    const requestId = randomUUID();
    const claimed = await sql`INSERT INTO balikovna_preview_labels (order_number, request_id)
        SELECT ${key}, ${requestId} FROM orders WHERE order_number = ${number} AND shipping_status = 'ready'
          AND payment_status = 'paid' AND NOT stripe_refund_hold AND stripe_refunds = '{}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r WHERE
              r.payment_intent_id = orders.stripe_payment_intent_id AND r.payment_test_mode = orders.payment_test_mode)
        ON CONFLICT DO NOTHING RETURNING order_number`;
    if (!claimed.length) return null;
    let label;
    try {
        label = await createLabel(requestId);
    } catch (error) {
        if (error.rejected) {
            await sql`DELETE FROM balikovna_preview_labels WHERE order_number = ${key} AND request_id = ${requestId} AND tracking IS NULL AND pdf IS NULL`;
        }
        throw error;
    }
    const { file, tracking } = label;
    await sql`UPDATE balikovna_preview_labels SET pdf = ${file}, tracking = ${tracking} WHERE order_number = ${key}`;
    return file;
}

export async function liveLabelForOrder(number, createLabel, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const requestId = randomUUID();
    const [order] = await sql`UPDATE orders SET carrier_request = ${requestId}
        WHERE order_number = ${number} AND carrier_request IS NULL AND admin_removed_at IS NULL
          AND shipping_status = 'ready' AND payment_status = 'paid' AND NOT payment_test_mode
          AND NOT stripe_refund_hold AND stripe_refunds = '{}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM stripe_refund_evidence r WHERE
              r.payment_intent_id = orders.stripe_payment_intent_id AND r.payment_test_mode = orders.payment_test_mode)
        RETURNING *`;
    if (!order) {
        const [previous] = await sql`SELECT carrier_number, carrier_request FROM orders WHERE order_number = ${number}
            AND NOT payment_test_mode AND admin_removed_at IS NULL`;
        if (previous?.carrier_number) return createLabel(null, previous.carrier_request, previous.carrier_number);
        if (previous?.carrier_request) throw Object.assign(new Error('Check carrier submission'), { code: 'LABEL_PENDING_RECONCILIATION' });
        return null;
    }
    let result;
    try {
        result = await createLabel(order, requestId);
    } catch (error) {
        if (error.tracking) {
            await sql`UPDATE orders SET carrier_number = ${error.tracking} WHERE carrier_request = ${requestId} AND order_number = ${number}`;
        } else if (error.rejected) {
            await sql`UPDATE orders SET carrier_request = NULL WHERE carrier_request = ${requestId} AND order_number = ${number}`;
        }
        throw error;
    }
    await sql`UPDATE orders SET carrier_number = ${result.tracking} WHERE carrier_request = ${requestId} AND order_number = ${number}`;
    return result;
}

export async function refreshCarrierStatus(number, lookup, options = {}) {
    await (options.ensureSchema || ensureSchema)();
    const sql = options.sql || getSql();
    const [order] = await sql`UPDATE orders SET carrier_checked_at = now() WHERE order_number = ${number}
        AND shipping_status = 'sent' AND NOT payment_test_mode AND admin_removed_at IS NULL
        AND tracking_number ~ '^[A-Z0-9]{1,13}$'
        AND (carrier_checked_at IS NULL OR carrier_checked_at < now() - interval '30 minutes')
        RETURNING tracking_number`;
    if (!order) return false;
    const status = await lookup(order.tracking_number);
    const description = String(status.statusDescription || status.statusID).slice(0, 300);
    const delivered = status.statusID === '91' || /^(doručeno|zásilka byla doručena adresátovi)[.!]?$/i.test(description.trim());
    const returned = status.statusID === '9V' || /^(vráceno odesílateli|zásilka byla vrácena odesílateli)[.!]?$/i.test(description.trim());
    await sql`UPDATE orders SET carrier_status = ${description},
        shipping_status = CASE WHEN ${returned} THEN 'returned' WHEN ${delivered} THEN 'delivered' ELSE shipping_status END
        WHERE order_number = ${number} AND tracking_number = ${order.tracking_number} AND shipping_status = 'sent'`;
    return true;
}

export async function outstandingCarrierOrders(limit) {
    await ensureSchema();
    const sql = getSql();
    return sql`SELECT order_number FROM orders WHERE shipping_status = 'sent' AND NOT payment_test_mode
        AND admin_removed_at IS NULL AND tracking_number ~ '^[A-Z0-9]{1,13}$'
        AND (carrier_checked_at IS NULL OR carrier_checked_at < now() - interval '30 minutes')
        ORDER BY carrier_checked_at NULLS FIRST, shipped_at LIMIT ${limit}`;
}
