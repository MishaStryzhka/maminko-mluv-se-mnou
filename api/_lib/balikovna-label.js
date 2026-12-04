import { createHash, createHmac, randomUUID } from 'node:crypto';

export function testLabelsEnabled() {
    return ['preview', 'production'].includes(process.env.VERCEL_ENV) &&
        Boolean(process.env.BALIKOVNA_TEST_TOKEN && process.env.BALIKOVNA_TEST_SECRET);
}

// Test labels use the same synthetic fixture on both deployments.
export async function createTestLabel(requestId) {
    const body = JSON.stringify({
        parcelServiceHeader: {
            parcelServiceHeaderCom: {
                transmissionDate: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date()),
                customerID: 'U066', postCode: '10003',
            },
            senderAddress: { companyName: 'Maminko TEST', street: 'Testovací', houseNumber: '1', city: 'Praha', zipCode: '10000' },
            printParams: { idForm: 101 },
        },
        parcelServiceData: {
            parcelParams: { recordID: requestId, prefixParcelCode: 'NB', weight: '0.5', notePrint: 'TEST - NEODESILAT' },
            parcelServices: ['S'],
            parcelAddress: { firstName: 'Test', surname: 'Testovací', emailAddress: 'test@example.invalid',
                address: { zipCode: '19080' } },
        },
    });
    const hash = createHash('sha256').update(body).digest('hex');
    const time = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID();
    const key = Buffer.from(process.env.BALIKOVNA_TEST_SECRET, 'base64');
    const signature = createHmac('sha256', key).update([hash, time, nonce].join(';')).digest('base64');
    const response = await fetch('https://b2b-test.postaonline.cz:444/restservices/ZSKService/v1/parcelService?idContract=256712001', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
        headers: { 'Content-Type': 'application/json', 'Api-Token': process.env.BALIKOVNA_TEST_TOKEN,
            'Authorization-Content-SHA256': hash, 'Authorization-Timestamp': time,
            Authorization: `CP-HMAC-SHA256 nonce="${nonce}", signature="${signature}"` },
        body,
    }).catch(error => {
        const reason = error.cause?.code || error.name;
        console.error('Balikovna sandbox transport', requestId, String(reason).slice(0, 64));
        if (reason === 'SELF_SIGNED_CERT_IN_CHAIN') error.code = 'BALIKOVNA_TLS_CERTIFICATE';
        throw error;
    });
    if (!response.ok) {
        const error = new Error('Carrier request failed');
        error.code = 'BALIKOVNA_HTTP_' + response.status;
        error.rejected = [400, 401, 403].includes(response.status);
        throw error;
    }
    const header = (await response.json()).responseHeader;
    const file = header?.responsePrintParams?.file;
    const tracking = header?.resultParcelData?.[0]?.parcelCode;
    if (typeof file !== 'string' || !Buffer.from(file, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-')) || !tracking) {
        const error = new Error('Carrier label unavailable');
        const code = header?.resultParcelData?.[0]?.parcelStateResponse?.[0]?.responseCode ?? header?.resultHeader?.responseCode;
        console.error('Balikovna sandbox result', requestId, header?.resultHeader, header?.resultParcelData?.[0]?.parcelStateResponse, header?.responsePrintParams?.printParamsResponse);
        error.code = Number.isInteger(code) ? 'BALIKOVNA_RESULT_' + code : 'BALIKOVNA_NO_PDF';
        throw error;
    }
    return { file, tracking };
}
