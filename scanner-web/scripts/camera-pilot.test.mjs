import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { prepareZXingModule as prepareReader, readBarcodes } from 'zxing-wasm/reader';
import { prepareZXingModule as prepareWriter, writeBarcode } from 'zxing-wasm/writer';
import { createLabelSession, inspectLabel } from '../src/app/camara/label-pair.ts';

const upc = { format: 'UPCA', text: '195950086461' };
const serial = { format: 'Code128', text: 'SA1BCD2EFGH' };
const pair = [upc, serial];

test('recognizes a valid UPC and marked serial; zero-padded EAN is deduplicated', () => {
    assert.deepEqual(inspectLabel([...pair, { format: 'EAN13', text: '0195950086461' }]),
        { kind: 'pair', pair: { upc: upc.text, serial: 'A1BCD2EFGH' } });
});
test('bad checksum, UPC read twice and numeric IMEI never identify a serial', () => {
    assert.equal(inspectLabel([{ ...upc, text: '195950086469' }, serial]).kind, 'missing-upc');
    assert.equal(inspectLabel([upc, upc, { format: 'Code128', text: '123456789012345' }]).kind, 'missing-serial');
});
test('unmarked serial, conflicting serials and conflicting UPCs go to review', () => {
    assert.equal(inspectLabel([upc, { ...serial, text: 'A1BCD2EFGH' }]).kind, 'review');
    assert.equal(inspectLabel([...pair, { ...serial, text: 'SN: Z123456789' }]).kind, 'review');
    assert.equal(inspectLabel([...pair, { ...upc, text: '036000291452' }]).kind, 'review');
});
test('never joins codes across frames; needs two consecutive complete reads', () => {
    const s = createLabelSession();
    assert.equal(s.observe([upc]).kind, 'missing-serial');
    assert.equal(s.observe([serial]).kind, 'missing-upc');
    assert.equal(s.observe(pair).kind, 'checking');
    assert.equal(s.observe([]).kind, 'empty');
    assert.equal(s.observe(pair).kind, 'checking');
    assert.equal(s.observe(pair).kind, 'accepted');
});
test('requires removal and blocks a repeated serial even with a different UPC', () => {
    const s = createLabelSession();
    s.observe(pair);
    assert.equal(s.observe(pair).kind, 'accepted');
    assert.equal(s.observe(pair).kind, 'remove');
    for (let i = 0; i < 3; i++) assert.equal(s.observe([]).kind, 'remove');
    assert.equal(s.observe([]).kind, 'empty');
    const duplicate = [{ ...upc, text: '036000291452' }, serial];
    assert.equal(s.observe(duplicate).kind, 'checking');
    assert.equal(s.observe(duplicate).kind, 'duplicate');
    s.resetView();
    s.observe(pair);
    assert.equal(s.observe(pair).kind, 'duplicate');
});
test('actual WASM reads a UPC, a serial and an IMEI in the same synthetic camera frame', async () => {
    const bin = async name => new Uint8Array(await readFile(new URL(
        '../node_modules/zxing-wasm/dist/' + name + '/zxing_' + name + '.wasm', import.meta.url)));
    await prepareReader({ overrides: { wasmBinary: await bin('reader') }, fireImmediately: true });
    await prepareWriter({ overrides: { wasmBinary: await bin('writer') }, fireImmediately: true });
    const composites = [];
    for (const [i, entry] of [upc, serial, { format: 'Code128', text: '123456789012345' }].entries()) {
        const barcode = await writeBarcode(entry.text, { format: entry.format, scale: 3, addQuietZones: true });
        assert.ok(barcode.image, barcode.error);
        composites.push({ input: Buffer.from(await barcode.image.arrayBuffer()), left: 30, top: i * 120 + 10 });
    }
    const png = await sharp({ create: { width: 900, height: 390, channels: 3, background: '#fff' } }).composite(composites).png().toBuffer();
    const decoded = await readBarcodes(new Blob([png]), { formats: ['EAN-13', 'UPC-A', 'Code128', 'Code39'], maxNumberOfSymbols: 12 });
    assert.equal(decoded.filter(x => x.isValid).length, 3, JSON.stringify(decoded.map(c => [c.format, c.text])));
    assert.equal(inspectLabel(decoded).kind, 'pair');
});
