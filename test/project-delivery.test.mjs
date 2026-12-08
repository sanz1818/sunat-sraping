import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { operationCompanies } from '../src/pilot.mjs';
import { expedienteName, publishExpediente, writeProjectControl } from '../src/project-delivery.mjs';

const rucs = ['20000000000', '20000000001', '20000000002', '20000000003'];
const razón = 'EMPRESA / & COMPAÑÍA.';

test('la configuración única sólo selecciona al piloto entre las empresas expresamente autorizadas', () => {
    const index = { empresas: rucs.map(ruc => ({ ruc })) };
    const empresas = rucs.slice(0, 3).map(ruc => ({ ruc, autorizada: true, referencia: 'Constancia ficticia' }));
    assert.deepEqual(operationCompanies(index, { empresas, piloto: rucs.slice(0, 3) }).pilotRucs, rucs.slice(0, 3));
    assert.throws(() => operationCompanies(index, { empresas, piloto: rucs.slice(1) }), /explícitas/);
    assert.throws(() => operationCompanies(index, { empresas, piloto: [rucs[0], rucs[0], rucs[2]] }), /distintos/);
});

test('publica un expediente íntegro y reanudable con la estructura aprobada', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'sol-entrega-ficticia-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const source = join(folder, 'estado');
    const output = join(folder, 'entrega');
    await mkdir(source);
    const pdf = 'original ficticio';
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const sourceFiles = {
        'ficha-ruc.pdf': pdf,
        'beneficiario-final.xlsx': 'beneficiario ficticio',
        'pendientes.md': '# Pendientes ficticios',
        't-registro-consultas.json': JSON.stringify({ fichaSha256: sha256, consultas: [{}] }),
        'normalizado.json': JSON.stringify({
            empresa: { ruc: { valor: rucs[0] }, razonSocial: { valor: razón } },
            fichaRuc: { sha256 },
            registrosExcel: [{ condicionBeneficiarioFinal: 'pendiente_de_validacion', campos: [{ columna: 'N' }] }],
        }),
    };
    await Promise.all(Object.entries(sourceFiles).map(([file, bytes]) => writeFile(join(source, file), bytes)));
    const published = await publishExpediente(output, rucs[0], source);
    assert.equal(published.carpeta, rucs[0] + ' - EMPRESA & COMPAÑÍA');
    assert.equal(published.pendientes, 1);
    assert.deepEqual(await publishExpediente(output, rucs[0], source), published);
    const target = join(output, published.carpeta);
    assert.deepEqual((await readdir(target)).sort(),
        ['Beneficiario-final.xlsx', 'Declaraciones', 'Ficha-RUC.pdf', 'Pendientes.md', 'T-Registro']);
    assert.equal(await readFile(join(target, 'Ficha-RUC.pdf'), 'utf8'), pdf);
    assert.deepEqual(await readdir(join(target, 'T-Registro')), ['Consultas-verificadas.json']);
    assert.deepEqual(await readdir(join(target, 'Declaraciones')), []);
    await writeFile(join(target, 'Beneficiario-final.xlsx'), 'edición manual preservada');
    await assert.rejects(publishExpediente(output, rucs[0], source), /documento distinto/);
    assert.equal(await readFile(join(target, 'Beneficiario-final.xlsx'), 'utf8'), 'edición manual preservada');
    await assert.rejects(publishExpediente(output, rucs[1], source), /RUC o con el hash/);
    assert.throws(() => expedienteName('123', 'ACTUAL'), /RUC/);
});

test('el control conserva RUC como texto, tiempos numéricos y errores como texto literal', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'sol-control-ficticio-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const rows = [{ ruc: rucs[0], razonSocial: 'EMPRESA FICTICIA', estado: 'Interrumpida', error: '=1+1', segundosUltimoIntento: 3.7 }];
    const path = await writeProjectControl(folder, rows);
    assert.equal(await writeProjectControl(folder, rows), path);
    const inspect = spawnSync('python', ['-c', [
        'import sys',
        'from openpyxl import load_workbook',
        's = load_workbook(sys.argv[1]).active',
        'assert s["B5"].value == "20000000000" and s["B5"].data_type == "s"',
        'assert s["L5"].value == "=1+1" and s["L5"].data_type == "s"',
        'assert s["N5"].value == 3.7 and s["N5"].data_type == "n"',
    ].join('\n'), path], { stdio: 'ignore' });
    assert.equal(inspect.status, 0);
});
