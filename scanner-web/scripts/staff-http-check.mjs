// Use only with an isolated local Next server and synthetic test accounts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const root = process.env.STAFF_TEST_ORIGIN || 'http://127.0.0.1:3486';
assert.equal(new URL(root).hostname, '127.0.0.1', 'This test may only write to localhost.');
const headers = { 'Content-Type': 'application/json', Origin: root };
async function req(path, body, cookie = '', status = 200, opts = {}) {
    const res = await fetch(root + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}), ...opts }, redirect: 'manual',
        body: body === undefined ? undefined : JSON.stringify(body) });
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
    assert.equal(res.status, status, path + ': ' + JSON.stringify(data));
    return { res, data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

const admin = await req('/api/auth/login', { email: 'pin-owner@example.test', password: 'A-fake-test-password-1' });
const other = await req('/api/auth/login', { email: 'pin-other@example.test', password: 'A-fake-test-password-1' });
assert.ok(admin.cookie && other.cookie);
await req('/api/admin/equipo/panel', undefined, other.cookie, 403);
await req('/api/admin/equipo/crear', { name: 'Local' }, admin.cookie, 403, { Origin: 'https://example.test' });
const worker = await req('/api/admin/equipo/crear', { name: 'Bodega test' }, admin.cookie, 201);
assert.match(worker.data.pin, /^\d{10}$/);
const staffId = worker.data.staff.id;
const wrong = worker.data.pin[0] === '0' ? '1999999999' : '0999999999';
await req('/api/equipo/entrar', { pin: wrong }, '', 401);
const staff = await req('/api/equipo/entrar', { pin: worker.data.pin });
assert.ok(staff.cookie.startsWith('ingresados_staff=') && staff.res.headers.get('set-cookie').includes('HttpOnly'));
await req('/api/equipo/sesion', undefined, staff.cookie);
await req('/api/admin/equipo/panel', undefined, staff.cookie, 307);
await req('/api/sessions', undefined, staff.cookie, 307);
const product = await req('/api/equipo/producto?upc=123456789012', undefined, staff.cookie);
assert.deepEqual(product.data.product, { name: 'Caja ficticia', sku: 'TEST-CAM' });
const lot = { id: randomUUID(), provider: 'Proveedor test', reference: 'Lote ficticio', records: [{ upc: '123456789012', serial: 'STEST123456' }] };
await req('/api/equipo/lotes', { ...lot, records: [...lot.records, ...lot.records] }, staff.cookie, 400);
await req('/api/equipo/lotes', lot, staff.cookie);
await req('/api/equipo/lotes', lot, staff.cookie);
const pending = await req('/api/admin/equipo/panel', undefined, admin.cookie);
assert.equal(pending.data.pending.filter(x => x.id === lot.id).length, 1);
assert.equal(pending.data.pending[0].staff.name, 'Bodega test');
assert.ok(!JSON.stringify(pending.data).includes(worker.data.pin));
await req('/api/admin/equipo/aprobar', { id: lot.id, trm: 4000, costs: {} }, admin.cookie, 409);
const approval = await req('/api/admin/equipo/aprobar', { id: lot.id, trm: 4000, costs: { '123456789012': 10 } }, admin.cookie);
assert.ok(approval.data.historyId);
await req('/api/admin/equipo/aprobar', { id: lot.id, trm: 4000, costs: { '123456789012': 10 } }, admin.cookie, 409);
const renewed = await req('/api/admin/equipo/renovar', { id: staffId }, admin.cookie);
await req('/api/equipo/sesion', undefined, staff.cookie, 401);
await req('/api/equipo/entrar', { pin: worker.data.pin }, '', 401);
const staff2 = await req('/api/equipo/entrar', { pin: renewed.data.pin });
await req('/api/admin/equipo/revocar', { id: staffId }, admin.cookie);
await req('/api/equipo/sesion', undefined, staff2.cookie, 401);
await req('/api/equipo/entrar', { pin: renewed.data.pin }, '', 401);
console.log(JSON.stringify({ ok: true, historyId: approval.data.historyId, statements: 'PIN, isolation, idempotence, staff attribution, admin approval, rotation and revocation passed' }));
