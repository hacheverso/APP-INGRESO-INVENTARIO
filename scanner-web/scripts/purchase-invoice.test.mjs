// node --test scripts/purchase-invoice.test.mjs
// Ejecuta los handlers reales contra dobles locales sin credenciales ni red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(path, dependencies = {}) {
    const source = readFileSync(new URL('../src/' + path + '.ts', import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    const exports = {};
    const local = name => {
        assert.ok(name in dependencies, 'Dependencia sin simular: ' + name);
        return dependencies[name];
    };
    new Function('exports', 'require', 'console', outputText)(exports, local, { error() {} });
    return exports;
}

const states = load('lib/purchase-status');
const base = {
    id: 'batch', userId: 'one', batchName: '20261214-001', provider: 'QA',
    holdedInvoiceId: null, holdedInvoiceNum: null, date: 'original',
    records: [{ upc: '123', nombre: 'QA', trm: 4000, cantidad: 1, costoCop: 4000 }]
};

// Cada transacción ve el último commit y revierte los cambios si falla.
function memoryDb() {
    let row = structuredClone(base);
    const matches = where => Object.entries(where).every(([key, value]) =>
        key === 'OR' ? value.some(matches) : value?.not === null ? row[key] != null : row[key] === value);
    const read = async ({ where, select }) => {
        if (!matches(where)) return null;
        return select ? Object.fromEntries(Object.keys(select).map(k => [k, row[k]])) : structuredClone(row);
    };
    const updateMany = async ({ where, data }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
    };
    let previous = Promise.resolve();
    const db = {
        $queryRaw: async () => [],
        $transaction(fn) {
            const next = previous.then(async () => {
                const copy = structuredClone(row);
                try { return await fn(db); } catch (error) { row = copy; throw error; }
            });
            previous = next.catch(() => {});
            return next;
        },
        historySession: {
            findFirst: read, findFirstOrThrow: read, updateMany,
            async findMany(args) { const r = await read(args); return r ? [r] : []; },
            async update(args) { assert.equal((await updateMany(args)).count, 1); return structuredClone(row); }
        },
        product: { findMany: async () => [] },
        historyRecord: {
            deleteMany: async () => { row.records = []; },
            createMany: async ({ data }) => { row.records = data; }
        }
    };
    return db;
}

function fixture(db = memoryDb()) {
    const calls = { count: 0, userId: 'one' };
    const holded = {
        isHoldedConfigured: () => true,
        findOrCreateSupplier: async () => ({ id: 'supplier' }),
        getHoldedProductsByBarcode: async () => new Map([['123', 'product']]),
        createPurchaseInvoice: async () => { calls.count++; return 'invoice'; }
    };
    const deps = {
        'next/server': { NextResponse: Response },
        '@/lib/prisma': { default: db },
        '@/lib/auth': { getSession: async () => calls.userId ? { userId: calls.userId } : null },
        '@/lib/purchase-status': states, '@/lib/holded': holded,
        '@/lib/sheets': { fetchSheetsProducts: async () => ({ success: false }) }
    };
    const invoice = load('app/api/holded/purchase-invoice/route', deps);
    const sessions = load('app/api/sessions/route', deps);
    const request = body => new Request('https://test.invalid', { method: 'POST', body: JSON.stringify(body) });
    const post = (extra = {}) => invoice.POST(request({ sessionId: 'batch', ...extra }));
    const get = (query = '') => invoice.GET(new Request('https://test.invalid/' + query)).then(r => r.json());
    const edit = () => sessions.POST(request({
        id: 'batch', date: 'changed', batchName: base.batchName, proveedor: 'QA', totalItems: 1, totalCop: 4000,
        holdedInvoiceId: null, holdedInvoiceNum: null,
        records: [{ UPC: '123', Nombre: 'QA', TasaCambio: 4000, Cantidad: 1, CostoTotalCOP: 4000 }]
    }));
    return { post, get, calls, db, edit, holded, sessions };
}

test('20 solicitudes simultáneas y un cliente antiguo producen un solo envío', async () => {
    const { post, get, calls } = fixture();
    const responses = await Promise.all(Array.from({ length: 20 }, () => post({ force: true })));
    assert.equal(responses.filter(r => r.status === 200).length, 1);
    assert.equal(responses.filter(r => r.status === 409).length, 19);
    assert.equal((await post({ force: true })).status, 409);
    assert.equal(calls.count, 1);
    assert.equal((await get()).data[0].holdedInvoiceState, 'created');
});

test('una segunda pantalla ve la reserva y no puede borrar ni reemplazar la compra en curso', async () => {
    const { post, get, edit, holded } = fixture();
    const sent = Promise.withResolvers();
    const finish = Promise.withResolvers();
    holded.createPurchaseInvoice = async () => { sent.resolve(); return finish.promise; };
    const pending = post();
    await sent.promise;
    const [row] = (await get('?sessionId=batch')).data;
    assert.equal(row.holdedInvoiceState, 'processing');
    assert.equal(row.holdedInvoiceId, null);
    assert.equal((await edit()).status, 409);
    assert.equal((await post()).status, 409);
    finish.resolve('invoice');
    assert.equal((await pending).status, 200);
});

test('reabrir y guardar conserva el vínculo y la fecha original', async () => {
    const { post, edit, get, sessions } = fixture();
    assert.equal((await post()).status, 200);
    const result = await (await edit()).json();
    assert.equal(result.data.date, base.date);
    assert.equal(result.data.holdedInvoiceId, 'invoice');
    assert.equal(result.data.holdedInvoiceNum, base.batchName);
    assert.equal((await post()).status, 409);
    assert.equal((await get()).data[0].holdedInvoiceState, 'created');
    assert.equal((await (await sessions.GET()).json()).data[0].holdedInvoiceState, 'created');
});

for (const failure of ['timeout', 'save']) {
    test('resultado incierto (' + failure + ') queda bloqueado para revisión', async () => {
        const { post, get, edit, holded, db } = fixture();
        let attempts = 0;
        holded.createPurchaseInvoice = async () => {
            attempts++;
            if (failure === 'timeout') throw new Error('timeout');
            db.historySession.update = async () => { throw new Error('write failed'); };
            return 'invoice';
        };
        assert.equal((await post()).status, 500);
        const [row] = (await get()).data;
        assert.equal(row.holdedInvoiceState, 'review');
        assert.equal(row.holdedInvoiceNum, base.batchName);
        assert.equal((await post({ force: true })).status, 409);
        assert.equal((await edit()).status, 409);
        assert.equal(attempts, 1);
    });
}

test('si falla la preparación antes de emitir, se puede corregir y volver a intentar', async () => {
    const { post, holded, calls, get } = fixture();
    const supplier = holded.findOrCreateSupplier;
    holded.findOrCreateSupplier = async () => { throw new Error('supplier'); };
    assert.equal((await post()).status, 500);
    assert.equal(calls.count, 0);
    assert.equal((await get('?sessionId=batch')).data[0].holdedInvoiceState, 'available');
    holded.findOrCreateSupplier = supplier;
    assert.equal((await post()).status, 200);
    assert.equal(calls.count, 1);
});

test('un ID o número histórico aislado es suficiente para impedir otra compra', async () => {
    for (const data of [{ holdedInvoiceId: 'previous' }, { holdedInvoiceNum: 'old-number' }]) {
        const { post, db, calls } = fixture();
        await db.historySession.update({ where: { id: 'batch' }, data });
        assert.equal((await post({ force: true })).status, 409);
        assert.equal(calls.count, 0);
    }
});

test('sesión ajena o sin autenticación no se puede consultar ni facturar', async () => {
    const { calls, get, post } = fixture();
    calls.userId = 'other';
    assert.deepEqual((await get('?sessionId=batch')).data, []);
    assert.equal((await post()).status, 404);
    calls.userId = null;
    assert.equal((await post()).status, 401);
    assert.equal(calls.count, 0);
});

test('una reserva antigua cambia a revisión, nunca a disponible', () => {
    const token = states.purchaseToken().replace(/:\d+:/, ':1:');
    assert.equal(states.purchaseStatus({ ...base, holdedInvoiceId: token }).holdedInvoiceState, 'review');
});
