import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { extractLegalRepresentatives } from '../src/beneficiario-pdf.mjs';
import { executePilot, parsePilotMinutes, parseProductionBatchSize, resolvePilotCompanies } from '../src/pilot.mjs';
import { LabError } from '../src/session.mjs';

const rucs = ['20000000000', '20000000001', '20000000002'];
const documents = ['ficha-ruc.pdf', 'beneficiario-final.xlsx', 'pendientes.md', 'normalizado.json', 't-registro-consultas.json'];
const fill = (folder, i) => Promise.all(documents.map(file => writeFile(join(folder, file), 'ficticio ' + i)));

test('exige tres autorizaciones explícitas y elimina duplicados del índice', () => {
    const index = { empresas: [...rucs, rucs[0]].map(ruc => ({ ruc, estado: 'revisar_bloque' })) };
    const empresas = rucs.map(ruc => ({ ruc, autorizada: true, referencia: 'Autorización ficticia' }));
    assert.deepEqual(resolvePilotCompanies(index, { empresas }), { rucs, unique: 3, duplicates: 1 });
    assert.throws(() => resolvePilotCompanies(index, { empresas: empresas.slice(0, 2) }), /exactamente tres/);
    assert.throws(() => resolvePilotCompanies(index, { empresas: [empresas[0], empresas[1], empresas[0]] }), /distintos/);
    assert.throws(() => resolvePilotCompanies(index, { empresas: [...empresas.slice(0, 2), { ...empresas[2], autorizada: false }] }), /autorización/);
    assert.equal(parsePilotMinutes(), 60);
    assert.throws(() => parsePilotMinutes('0'), /mayor/);
});

test('conserva identidades múltiples de representantes, orden ausente y otros tipos documentales', () => {
    const line = (...cols) => cols.reduce((text, [at, value]) => text.padEnd(at) + value, '');
    const titles = [
        'Tipo y Número de',
        line([32, 'Apellidos y Nombres'], [69, 'Cargo'], [101, 'Fecha Desde']),
        'Documento',
    ];
    const first = [
        line([29, 'PERSONA DE']),
        line([63, 'GERENTE GENERAL'], [88, '03/02/1980'], [102, '02/01/2020'], [124, '-']),
        line([35, 'PRUEBA']),
        '    DOC. NACIONAL DE', '       IDENTIDAD', '        00000001',
    ];
    const second = [
        line([29, 'SEGUNDA PERSONA'], [63, 'APODERADA'], [88, '-'], [102, '05/02/2021'], [124, '2']),
        '     PASAPORTE', '        AB00030',
    ];
    const data = extractLegalRepresentatives([
        'Representantes Legales', ...titles, ...first, '', ...titles, ...second, 'Otras Personas Vinculadas',
    ].join('\n'));
    assert.equal(data.incidencias.length, 0);
    assert.deepEqual(data.representantes.map(row => row.documento.valor), [
        { tipo: 'DNI', numero: '00000001' }, { tipo: 'PASAPORTE', numero: 'AB00030' },
    ]);
    assert.equal(data.representantes[0].nombre.valor, 'PERSONA DE PRUEBA');
    assert.equal(data.representantes[0].ordenRepresentacion, null);
    assert.equal(data.representantes[1].fechaNacimiento, null);
    assert.equal(data.representantes[1].fechaDesde.valor, '2021-02-05');
    assert.equal(data.representantes[1].ordenRepresentacion.valor, '2');
});

test('detiene toda la cola, conserva el expediente y reanuda en orden sin repetirlo', async t => {
    const output = await mkdtemp(join(tmpdir(), 'sol-piloto-ficticio-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const calls = [];
    const options = { rucs, output, templateHash: 'ficticia', minutes: 1 };
    await assert.rejects(executePilot({
        ...options,
        collect: async (folder, ruc) => {
            calls.push(ruc);
            if (ruc === rucs[1]) throw new LabError('SUNAT detuvo el piloto por CAPTCHA.');
            await fill(folder, 1);
        },
    }), /CAPTCHA/);
    const stopped = JSON.parse(await readFile(join(output, 'progreso.json')));
    assert.deepEqual(stopped.empresas.map(item => item.estado), ['completada', 'interrumpida', 'pendiente']);
    assert.deepEqual(calls, rucs.slice(0, 2));
    calls.length = 0;
    const completed = await executePilot({
        ...options,
        collect: async (folder, ruc) => { calls.push(ruc); await fill(folder, calls.length + 1); },
    });
    assert.deepEqual(calls, rucs.slice(1));
    assert.equal(completed.estado, 'completado');
    assert.equal(completed.empresas[0].estado, 'completada_en_ejecucion_anterior');
    await writeFile(join(output, completed.empresas[0].carpeta, 'ficha-ruc.pdf'), 'alterada');
    await assert.rejects(executePilot({
        ...options, collect: () => assert.fail('No se debe contactar SOL con un expediente alterado'),
    }), /integridad/);
});

test('propaga el límite al intento activo y conserva los RUC restantes como pendientes', async t => {
    const output = await mkdtemp(join(tmpdir(), 'sol-limite-ficticio-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    await assert.rejects(executePilot({
        rucs, output, templateHash: 'ficticia', minutes: 0.002,
        collect: async (_folder, ruc, signal) => {
            assert.equal(ruc, rucs[0]);
            await delay(3000, undefined, { signal });
        },
    }), /límite/);
    const stopped = JSON.parse(await readFile(join(output, 'progreso.json')));
    assert.deepEqual(stopped.empresas.map(item => item.estado), ['interrumpida', 'pendiente', 'pendiente']);
});

test('acepta lotes de 30 o 50', () => {
    assert.equal(parseProductionBatchSize(), 30);
    assert.equal(parseProductionBatchSize('50'), 50);
    for (const invalid of ['0', '31', '030', '']) {
        assert.throws(() => parseProductionBatchSize(invalid), /30 o 50/);
    }
});

test('limita los expedientes nuevos, publica cada uno con su marca y conserva los RUC sin credencial', async t => {
    const output = await mkdtemp(join(tmpdir(), 'sol-produccion-ficticia-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const events = [];
    const options = {
        rucs, output, templateHash: 'ficticia', minutes: 1, maxNew: 1, pilot: false, lockHeld: true,
        eligible: ruc => ruc !== rucs[1],
        collect: async (folder, ruc) => {
            const progress = JSON.parse(await readFile(join(output, 'progreso.json')));
            assert.equal(progress.empresas.find(company => company.estado === 'en_curso').orden, rucs.indexOf(ruc) + 1);
            events.push(['recoger', ruc]);
            await fill(folder, ruc);
        },
        afterCompany: async (folder, ruc) => {
            const done = JSON.parse(await readFile(join(folder, 'completado.json')));
            assert.equal(done.resultado.estado, 'completada');
            events.push(['publicar', ruc]);
        },
    };
    const first = await executePilot(options);
    assert.equal(first.estado, 'lote_limitado');
    assert.equal(first.procesadasEnEstaEjecucion, 1);
    const second = await executePilot(options);
    assert.equal(second.estado, 'pendiente_de_credenciales');
    assert.equal(second.procesadasEnEstaEjecucion, 1);
    assert.deepEqual(second.empresas.map(item => item.estado), [
        'completada_en_ejecucion_anterior', 'pendiente_de_credencial', 'completada',
    ]);
    assert.deepEqual(events, [
        ['recoger', rucs[0]], ['publicar', rucs[0]], ['recoger', rucs[2]], ['publicar', rucs[2]],
    ]);
});

test('conserva la marca si la publicación se interrumpe y recupera una empresa que quedó en curso', async t => {
    const output = await mkdtemp(join(tmpdir(), 'sol-reinicio-ficticio-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const options = { rucs, output, templateHash: 'ficticia', minutes: 1, maxNew: 1, pilot: false, lockHeld: true };
    const file = join(output, 'progreso.json');
    await assert.rejects(executePilot({
        ...options,
        collect: async (folder, ruc) => { assert.equal(ruc, rucs[0]); await fill(folder, 1); },
        afterCompany: () => { throw new LabError('La entrega está ocupada.'); },
    }), /entrega/);
    const stopped = JSON.parse(await readFile(file));
    assert.equal(stopped.empresas[0].estado, 'completada');
    stopped.empresas[1].estado = 'en_curso';
    await writeFile(file, JSON.stringify(stopped));
    const resumed = await executePilot({
        ...options, maxNew: 0, collect: () => assert.fail('No se debe iniciar una consulta'),
    });
    assert.equal(resumed.empresas[0].estado, 'completada_en_ejecucion_anterior');
    assert.equal(resumed.empresas[1].estado, 'interrumpida');
});
