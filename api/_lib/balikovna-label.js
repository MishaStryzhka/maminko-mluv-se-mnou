import { createHash, createHmac, randomUUID } from 'node:crypto';

import { request } from 'node:https';
import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';

// Published at https://www.postsignum.cz/certifikaty_autorit.html.
// This CA is used only for the fixed Balikovna API hosts.
function sandboxCAs() {
    return [...rootCertificates, readFileSync(new URL('./postsignum-root.pem', import.meta.url), 'utf8')];
}

export function testLabelsEnabled() {
    return ['preview', 'production'].includes(process.env.VERCEL_ENV) &&
        Boolean(process.env.BALIKOVNA_TEST_TOKEN && process.env.BALIKOVNA_TEST_SECRET);
}

// Test labels use the same synthetic fixture on both deployments.
export async function createTestLabel(requestId, existingTracking) {
    const body = JSON.stringify(existingTracking ? {
        printingHeader: { customerID: 'U066', idForm: 101, shiftVertical: 0, shiftHorizontal: 0 },
        printingData: [existingTracking],
    } : {
        parcelServiceHeader: {
            parcelServiceHeaderCom: {
                transmissionDate: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date()),
                customerID: 'U066', postCode: '10003', locationNumber: 1681,
            },
            printParams: { idForm: 101 },
        },
        parcelServiceData: {
            parcelParams: { recordID: requestId, prefixParcelCode: 'NB', weight: '0.5', insuredValue: 490, notePrint: 'TEST - NEODESILAT' },
            parcelServices: ['S'],
            parcelAddress: { firstName: 'Test', surname: 'Testovací', emailAddress: 'test@example.invalid',
                address: { zipCode: '11000', street: 'Balíkovna' } },
        },
    });
    const config = { token: process.env.BALIKOVNA_TEST_TOKEN, secret: process.env.BALIKOVNA_TEST_SECRET, contract: '256712001' };
    const result = await carrierRequest(config, existingTracking ? 'parcelPrinting' : 'parcelService', body);
    return readLabel(result, existingTracking);
}

async function carrierRequest(config, operation, body) {
    const hash = body ? createHash('sha256').update(body).digest('hex') : '';
    const time = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID();
    const key = config.secret;
    const signature = createHmac('sha256', key).update([hash, time, nonce].join(';')).digest('base64');
    const url = new URL((config.live ? 'https://b2b.postaonline.cz:444' : 'https://b2b-test.postaonline.cz:444') + '/restservices/ZSKService/v1/' + operation);
    if (body) url.searchParams.set('idContract', config.contract);
    const response = await new Promise((resolve, reject) => {
        const req = request(url, {
            method: body ? 'POST' : 'GET', ca: sandboxCAs(), signal: AbortSignal.timeout(25000),
            headers: { ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Authorization-Content-SHA256': hash } : {}),
                'Api-Token': config.token,
                'Authorization-Timestamp': time, Authorization: `CP-HMAC-SHA256 nonce="${nonce}", signature="${signature}"` },
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
    }).catch(error => {
        if (['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(error.code)) {
            error.code = 'BALIKOVNA_TLS_CERTIFICATE';
            error.rejected = true;
        }
        throw error;
    });
    if (response.status !== 200) {
        const error = new Error('Carrier request failed');
        error.code = 'BALIKOVNA_HTTP_' + response.status;
        error.rejected = [400, 401, 403].includes(response.status);
        throw error;
    }
    return JSON.parse(response.text);
}

function readLabel(result, existingTracking) {
    const header = result.responseHeader;
    const file = existingTracking ? result.printingDataResult : header?.responsePrintParams?.file;
    const tracking = existingTracking || header?.resultParcelData?.[0]?.parcelCode;
    if (typeof file !== 'string' || !Buffer.from(file, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-')) || !validTracking(tracking)) {
        const error = new Error('Carrier label unavailable');
        const code = header?.resultParcelData?.[0]?.parcelStateResponse?.[0]?.responseCode ?? header?.resultHeader?.responseCode;
        if (validTracking(tracking)) error.tracking = tracking;
        error.code = Number.isInteger(code) ? 'BALIKOVNA_RESULT_' + code : 'BALIKOVNA_NO_PDF';
        throw error;
    }
    return { file, tracking };
}

function validTracking(value) {
    return typeof value === 'string' && /^[A-Z0-9]{1,13}$/.test(value);
}

export function liveConfig(env = process.env) {
    const get = key => env['BALIKOVNA_LIVE_' + key]?.trim();
    if (env.VERCEL_ENV !== 'production' || get('ENABLED') !== 'true') return null;
    const config = { live: true, token: get('TOKEN'), secret: get('SECRET'), contract: get('CONTRACT'),
        customer: get('CUSTOMER'), post: get('POST'), location: Number(get('LOCATION')),
        weight: get('WEIGHT_KG'), size: get('SIZE') };
    return config.token && config.secret && config.contract && config.customer &&
        /^\d{5}$/.test(config.post) && Number.isSafeInteger(config.location) && config.location > 0 &&
        /^\d{1,5}(\.\d{1,3})?$/.test(config.weight) && Number(config.weight) > 0 &&
        ['S','M','L','XL'].includes(config.size) ? config : null;
}

function invalidAddress() {
    throw Object.assign(new Error('Check delivery details'), { code: 'BALIKOVNA_INVALID_ADDRESS', rejected: true });
}

export function liveParcel(order, config, requestId) {
    const names = order.customer_name?.trim().split(/\s+/) || [];
    const surname = names.pop();
    let phone = order.customer_phone?.replace(/[\s()-]/g, '') || '';
    if (/^\d{9}$/.test(phone)) phone = '+420' + phone;
    if (!surname || !order.customer_email || !/^\+\d{8,15}$/.test(phone)) invalidAddress();
    const pickup = order.shipping_method === 'pickup';
    let address;
    if (pickup) {
        const id = String(order.pickup_point_id || '').replace(/^B/i, '').replace(/\s/g, '');
        if (!/^\d{5}$/.test(id)) invalidAddress();
        address = { zipCode: id, street: 'Balíkovna' };
    } else {
        const parts = order.address_street?.trim().match(/^(.+?)\s+(\d+[a-z]?)(?:\/(\d+[a-z]?))?$/i);
        const zip = order.address_zip?.replace(/\s/g, '');
        if (order.shipping_method !== 'address' || !parts || !order.address_city || !/^\d{5}$/.test(zip) ||
            (order.address_country && order.address_country.toUpperCase() !== 'CZ')) invalidAddress();
        address = { street: parts[1], houseNumber: parts[2], ...(parts[3] && { sequenceNumber: parts[3] }),
            city: order.address_city, zipCode: zip, isoCountry: 'CZ' };
    }
    return { parcelServiceHeader: { parcelServiceHeaderCom: {
        transmissionDate: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date()),
        customerID: config.customer, postCode: config.post, locationNumber: config.location
    }, printParams: { idForm: 101 } }, parcelServiceData: {
        parcelParams: { recordID: requestId, prefixParcelCode: pickup ? 'NB' : 'DR',
            weight: config.weight, insuredValue: Number(order.product_price), note: order.order_number },
        parcelServices: [config.size], parcelAddress: { surname, firstName: names.join(' '),
            emailAddress: order.customer_email, mobilNumber: phone, address }
    } };
}

export async function liveLabel(order, requestId, tracking) {
    const config = liveConfig();
    if (!config) throw new Error('Live carrier disabled');
    const payload = tracking ? { printingHeader: { customerID: config.customer, idForm: 101,
        shiftVertical: 0, shiftHorizontal: 0 }, printingData: [tracking] } : liveParcel(order, config, requestId);
    return readLabel(await carrierRequest(config, tracking ? 'parcelPrinting' : 'parcelService', JSON.stringify(payload)), tracking);
}

export async function currentStatus(tracking) {
    if (!validTracking(tracking)) throw new Error('Invalid parcel number');
    const result = await carrierRequest(liveConfig(), 'parcelStatuses/current/idParcel/' + tracking);
    if (result.idParcel !== tracking || !result.parcelStatus?.statusID) throw new Error('Missing parcel status');
    return result.parcelStatus;
}
