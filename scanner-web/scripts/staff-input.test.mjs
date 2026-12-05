import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, unitsOf, PIN_RULE } from '../src/lib/staff-input.ts';
test('PIN es numérico y conserva el cero inicial', () => {
    assert.ok(PIN_RULE.test('0123456789'));
    assert.ok(!PIN_RULE.test('123456'));
    assert.ok(!PIN_RULE.test('0123456789\n'));
});
test('normaliza serial/UPC y conserva cadenas alfanuméricas', () => {
    assert.deepEqual(unitsOf([{ upc: ' 001234567890 ', serial: ' abc123z ' }]), [{ upc: '001234567890', serial: 'ABC123Z' }]);
});
test('rechaza repetidos, UPC copiado como serial y lotes enormes', () => {
    assert.equal(unitsOf([{ upc: '123456', serial: '123456' }]), null);
    assert.equal(unitsOf([{ upc: '12345', serial: 'ABC123' }, { upc: '23456', serial: 'abc123' }]), null);
    assert.equal(unitsOf(new Array(151).fill({ upc: '12345', serial: 'ABC123' })), null);
});
test('elimina espacios y rechaza texto con saltos internos', () => {
    assert.equal(cleanText('  Oficina  ', 20), 'Oficina');
    assert.equal(cleanText('Ofi\ncina', 20), '');
});
