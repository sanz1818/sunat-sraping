import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { insertNewCredentials } from '../src/backend-sol-import.mjs';
import { buildImportPlan, readWorkbook } from '../src/sol-import-plan.mjs';

const ids = Array.from({ length: 12 }, (_, i) => String(20000000000 + i));
const cell = (row, text, col = 2, type = 1) => ({ sheet: 1, row, col, text, type });
const block = (start, id, user, password) => [
    cell(start, 'RUC: ' + id), cell(start + 1, 'USUA: ' + user), cell(start + 2, 'CLAVE: ' + password),
];
const indexFor = rucs => ({ empresas: rucs.map(ruc => ({ ruc })) });

test('reconoce bloques verticales y horizontales, y conserva ceros y puntuación', () => {
    const cells = [
        ...block(1, ids[0], '000042', 'Ficticia:a=b!'),
        cell(5, 'RUC: ' + ids[1], 2), cell(5, 'CUENTA: Cuenta-Ficticia', 3), cell(5, 'CLAVE SOL: Ficticia2!', 4),
        cell(7, 'RUC: ' + ids[2] + '\nUsuario SOL: Ficticio3\nContraseña: Ficticia3!'),
    ];
    const { candidates, report } = buildImportPlan(indexFor(ids), [], new Set(ids.slice(0, 3)), { cells, sha256: 'libro-ficticio' });
    assert.deepEqual(candidates.map(row => row.ruc), ids.slice(0, 3));
    assert.equal(candidates[0].user, '000042');
    assert.equal(candidates[0].password, 'Ficticia:a=b!');
    assert.equal(report.resumen.empresasAptasParaImportar, 3);
    assert.doesNotMatch(JSON.stringify(report), /Fictici|000042|Cuenta-Ficticia/);
});

test('excluye activas, inactivas y no autorizadas, y documenta duplicados y asociaciones dudosas', () => {
    const cells = [
        ...block(1, ids[0], 'ficticio0', 'seguro0!'),
        ...block(5, ids[0], 'ficticio0', 'seguro0!'),
        ...block(9, ids[1], 'ficticio1', 'seguro1!'),
        ...block(13, ids[2], 'ficticio2', 'seguro2!'),
        ...block(17, ids[3], 'ficticio3', 'seguro3!'),
        ...block(21, ids[4], 'ficticio4', 'seguro4!'),
        ...block(25, ids[4], 'ficticio4', 'distinto!'),
        ...block(29, ids[5], 'compartido', 'igual!'),
        ...block(33, ids[6], 'compartido', 'igual!'),
        cell(37, 'RUC: ' + ids[7]), cell(38, 'texto sin etiqueta'), cell(39, 'CLAVE: incompleta!'),
        ...block(41, ids[8], 'ficticio8', 'seguro8!'), cell(42, 'USUA: otro!', 4),
        ...block(45, ids[9], 'ficticio9', 'seguro9!'), cell(48, 'CLAVE: adicional!'),
        ...block(50, ids[10], 'ajeno', 'ajena!'),
    ];
    const authorized = new Set([ids[0], ids[1], ids[2], ...ids.slice(4, 10)]);
    const metadata = [{ ruc: ids[1], activo: true }, { ruc: ids[2], activo: false }, { ruc: ids[11], activo: true }];
    const workbook = { cells, sha256: 'libro-ficticio' };
    const { candidates, report } = buildImportPlan(indexFor(ids.filter(id => id !== ids[10])), metadata, authorized, workbook);
    assert.deepEqual(candidates.map(row => row.ruc), [ids[0]]);
    assert.equal(report.resumen.empresasActivasExcluidasEnIndice, 2);
    assert.equal(report.resumen.empresasActivasEncontradasEnLibro, 1);
    assert.equal(report.resumen.rucDelLibroConBloquesDuplicadosExactos, 1);
    assert.equal(report.resumen.empresasConDatosInequivocosPendientesDeAutorizacion, 1);
    assert.equal(report.resumen.rucDelLibroFueraDelIndice, 1);
    const byRuc = new Map(report.empresas.map(row => [row.ruc, row]));
    assert.equal(byRuc.get(ids[2]).estadoAlmacen, 'existente_no_activa');
    assert.equal(byRuc.get(ids[3]).autorizacion, 'pendiente');
    assert.ok(byRuc.get(ids[4]).incidencias.includes('credenciales_distintas_para_el_mismo_ruc'));
    assert.ok(byRuc.get(ids[5]).incidencias.includes('mismo_par_en_ruc_distintos'));
    assert.ok(byRuc.get(ids[7]).incidencias.includes('campos_incompletos_o_sin_etiqueta'));
    assert.ok(byRuc.get(ids[8]).incidencias.includes('asociacion_ambigua'));
    assert.ok(byRuc.get(ids[9]).incidencias.includes('campos_adicionales_ambiguos'));
    assert.doesNotMatch(JSON.stringify(report), /ficticio\d|seguro\d|distinto!|igual!|ajena!/);
    assert.notEqual(report.planId, buildImportPlan(indexFor(ids), metadata, new Set(), workbook).report.planId);
    assert.notEqual(report.planId, buildImportPlan(indexFor(ids), metadata, authorized,
        { ...workbook, sha256: 'otra-version' }).report.planId);
});

test('lee un Excel ficticio por tubería y rechaza las fórmulas como evidencia', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'sol-importacion-ficticia-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const path = join(folder, 'credenciales-ficticias.xlsx');
    const python = spawnSync('python', ['-c', [
        'from openpyxl import Workbook',
        'import sys',
        'w = Workbook()',
        's = w.active',
        's["B1"], s["B2"], s["B3"] = "RUC: 20000000000", "USUA: 000001", "CLAVE: Ficticia!"',
        's["B5"], s["B6"], s["B7"] = "RUC: 20000000001", "USUA: ficticio", "=1"',
        'h = w.create_sheet()',
        'h.sheet_state = "hidden"',
        'h["B1"], h["B2"], h["B3"] = "RUC: 20000000002", "USUA: FicticioOculto", "CLAVE: FicticiaOculta!"',
        'w.save(sys.argv[1])',
    ].join('\n'), path], { stdio: 'ignore' });
    assert.equal(python.status, 0);
    const workbook = await readWorkbook(path);
    const { candidates, report } = buildImportPlan(indexFor(ids.slice(0, 3)), [], new Set(ids), workbook);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].user, '000001');
    assert.doesNotMatch(JSON.stringify(report), /Ficticia|NoLeer|"000001"/);
    assert.equal(report.resumen.rucPendientesConIncidencias, 2);
    assert.ok(report.empresas.find(row => row.ruc === ids[2]).incidencias.includes('bloque_en_hoja_oculta'));
});

test('el escritor exige unicidad y cifrado del modelo y nunca actualiza credenciales', async () => {
    const idsCreated = [];
    const transaction = {};
    let indexed = true;
    let existing = false;
    let encryptedFields = true;
    const sequelize = {
        transaction: async (options, run) => { assert.equal(options.logging, false); return run(transaction); },
        getQueryInterface: () => ({
            showIndex: async () => indexed ? [{ unique: true, fields: [{ attribute: 'ruc' }] }] : [],
        }),
    };
    const model = {
        getTableName: () => 'tabla_ficticia',
        findAll: async options => {
            assert.equal(options.logging, false);
            assert.deepEqual(options.attributes, ['ruc']);
            return existing ? [{ ruc: ids[0] }] : [];
        },
        build: fields => ({
            getDataValue: name => encryptedFields ? 'v2:cifrado-ficticio' : fields[name],
            get: name => fields[name],
            save: async options => {
                assert.equal(options.transaction, transaction);
                assert.equal(options.logging, false);
                idsCreated.push(fields.ruc);
            },
        }),
    };
    const candidate = [{ ruc: ids[0], user: 'ficticio', password: 'Ficticia!' }];
    assert.equal(await insertNewCredentials(sequelize, model, candidate), 1);
    existing = true;
    await assert.rejects(insertNewCredentials(sequelize, model, candidate));
    existing = false;
    indexed = false;
    await assert.rejects(insertNewCredentials(sequelize, model, candidate));
    indexed = true;
    encryptedFields = false;
    await assert.rejects(insertNewCredentials(sequelize, model, candidate));
    assert.deepEqual(idsCreated, [ids[0]]);
});
