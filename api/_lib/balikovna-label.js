import { createHash, createHmac, randomUUID } from 'node:crypto';

import { request } from 'node:https';
import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';

// Published at https://www.postsignum.cz/certifikaty_autorit.html.
// This CA is used only for the fixed Balikovna sandbox host.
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
    const hash = createHash('sha256').update(body).digest('hex');
    const time = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID();
    const key = process.env.BALIKOVNA_TEST_SECRET;
    const signature = createHmac('sha256', key).update([hash, time, nonce].join(';')).digest('base64');
    const operation = existingTracking ? 'parcelPrinting' : 'parcelService';
    const url = new URL('https://b2b-test.postaonline.cz:444/restservices/ZSKService/v1/' + operation);
    url.searchParams.set('idContract', '256712001');
    const response = await new Promise((resolve, reject) => {
        const req = request(url, {
            method: 'POST', ca: sandboxCAs(), signal: AbortSignal.timeout(25000),
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
                'Api-Token': process.env.BALIKOVNA_TEST_TOKEN, 'Authorization-Content-SHA256': hash,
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
    const result = JSON.parse(response.text);
    const header = result.responseHeader;
    const file = existingTracking ? result.printingDataResult : header?.responsePrintParams?.file;
    const tracking = existingTracking || header?.resultParcelData?.[0]?.parcelCode;
    if (typeof file !== 'string' || !Buffer.from(file, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-')) || !tracking) {
        const error = new Error('Carrier label unavailable');
        const code = header?.resultParcelData?.[0]?.parcelStateResponse?.[0]?.responseCode ?? header?.resultHeader?.responseCode;
        console.error('Balikovna sandbox result', requestId, header?.resultHeader, header?.resultParcelData?.[0]?.parcelStateResponse, header?.responsePrintParams?.printParamsResponse);
        error.code = Number.isInteger(code) ? 'BALIKOVNA_RESULT_' + code : 'BALIKOVNA_NO_PDF';
        throw error;
    }
    return { file, tracking };
}
