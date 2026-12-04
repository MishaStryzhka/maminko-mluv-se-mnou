import assert from 'node:assert/strict';
import test from 'node:test';
import { liveConfig, liveParcel } from '../api/_lib/balikovna-label.js';

const env = { VERCEL_ENV: 'production', BALIKOVNA_LIVE_ENABLED: 'true', BALIKOVNA_LIVE_TOKEN: 'fixture',
    BALIKOVNA_LIVE_SECRET: 'fixture-key', BALIKOVNA_LIVE_CONTRACT: '123', BALIKOVNA_LIVE_CUSTOMER: 'U001',
    BALIKOVNA_LIVE_LOCATION: '12', BALIKOVNA_LIVE_POST: '10000', BALIKOVNA_LIVE_WEIGHT_KG: '0.45', BALIKOVNA_LIVE_SIZE: 'S' };
const order = { customer_name: 'Eva Testová', customer_phone: '777 111 222', customer_email: 'eva@example.invalid',
    product_price: 392, order_number: 'MAM-fixture', pickup_point_id: 'B19080', shipping_method: 'pickup' };
test('Live carrier requires explicit production credentials and package settings', () => {
    assert.ok(liveConfig(env));
    for (const key of Object.keys(env)) assert.equal(liveConfig({...env, [key]: ''}), null);
    assert.equal(liveConfig({...env, VERCEL_ENV: 'preview'}), null);
});
test('Labels address the selected point or exact home and carry the order price', () => {
    const parcel = data => liveParcel({...order, ...data}, liveConfig(env), 'fixture').parcelServiceData;
    assert.equal(parcel({}).parcelAddress.address.zipCode, '19080');
    assert.equal(parcel({}).parcelAddress.mobilNumber, '+420777111222');
    assert.equal(parcel({}).parcelParams.insuredValue, 392);
    const home = parcel({shipping_method: 'address', address_street: 'Na Zkoušku 21/3', address_city: 'Praha', address_zip: '110 00', address_country: 'CZ'});
    assert.equal(home.parcelParams.prefixParcelCode, 'DR');
    assert.equal(home.parcelAddress.address.sequenceNumber, '3');
    assert.throws(() => parcel({pickup_point_id:'', pickup_point_zip:'11000'}), {code:'BALIKOVNA_INVALID_ADDRESS'});
});
