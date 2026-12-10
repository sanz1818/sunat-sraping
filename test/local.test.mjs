import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBrowser } from '../src/browser.mjs';
import { downloadFichaRuc, validateFichaRuc } from '../src/download.mjs';
import { downloadOfficialFichaRuc } from '../src/ficha-ruc.mjs';
import { collectCivilStatus, collectCompany, executePilot, prepareLocalPilot } from '../src/pilot.mjs';
import { checkPilotFichaSession, portalRestriction, SolAccessError } from '../src/pilot-sol.mjs';
import { publishExpediente } from '../src/project-delivery.mjs';
import { clickControl, FICHA_MENU, inspectPortal, isOfficialSunat, linkedSolPages, officialSessionStatus, openPortal } from '../src/navigation.mjs';
import { LabError, testEntry } from '../src/session.mjs';
import { SolSession } from '../src/sol-session.mjs';

const ruc = '20000000000';
const differentRuc = '20000000001';

function fixturePdf(heading = 'Reporte de Ficha RUC', extraLines = [], certified = false, fixedWidth = false) {
    const lines = [heading, ...(certified ? ['SOCIEDAD DE PRUEBA', ruc] : ['RUC: ' + ruc]),
        'Informacion General del Contribuyente', differentRuc, ...extraLines];
    const stream = 'BT /F1 ' + (fixedWidth ? '7' : '14') + ' Tf 50 740 Td ('
        + lines.join(fixedWidth ? ') Tj 0 -11 Td (' : ') Tj 0 -24 Td (') + ') Tj ET';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /' + (fixedWidth ? 'Courier' : 'Helvetica') + ' >>',
        '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = ['0000000000 65535 f \n'];
    for (const [index, object] of objects.entries()) {
        offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n \n');
        pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    }
    return Buffer.from(pdf + 'xref\n0 6\n' + offsets.join('')
        + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n');
}

function certifiedPartnersPdf() {
    const row = (...columns) => columns.reduce((line, [start, value]) => line.padEnd(start) + value, '');
    const header = row([4, 'Tipo y Nro.Doc.'], [25, 'Apellidos y Nombres'], [57, 'Vinculo'], [86, 'Fecha Desde']);
    const person = (name, birth, dni) => [header, row([25, name], [57, 'SOCIO'], [75, birth], [91, '02/01/2020']),
        '    DOC. NACIONAL', '    DE IDENTIDAD -', '        ' + dni];
    return fixturePdf(undefined, ['Otras Personas Vinculadas', ...person('PERSONA PRIMERA', '08/03/1990', '00000001'),
        ...person('PERSONA SEGUNDA', '09/04/1991', '00000002'), 'Establecimientos Anexos'], true, true);
}

async function tempDir(t) {
    const dir = await mkdtemp(join(tmpdir(), 'sol-prueba-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

function python(lines, ...args) {
    const result = spawnSync('python', ['-c', lines.join('\n'), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
}

function fixtureTemplate(path) {
    python([
        'import sys', 'from openpyxl import Workbook',
        'from runpy import run_path', 'modelo = run_path("src/write-beneficiario.py")',
        'w = Workbook(); s = w.active; s["A2"] = "Empresa"; s["A3"] = "RUC"',
        'for col, label in zip(modelo["COLS"], modelo["LABELS"]):', '    s[col + "6"] = label; s[col + "7"] = "Ejemplo"',
        'w.save(sys.argv[1])',
    ], path);
}

test('acepta localhost e impide configurar las entradas públicas o parámetros privados', () => {
    assert.equal(testEntry('http://127.0.0.1:8080/sol').origin, 'http://127.0.0.1:8080');
    for (const url of [
        'https://www.sunat.gob.pe/sol.html',
        'https://e-menu.sunat.gob.pe./cl-ti-itmenucabina/MenuInternet.htm',
        'https://api-seguridad.sunat.gob.pe/',
        'https://ww1.sunat.gob.pe/',
        'https://pruebas.example/sol?token=x', 'https://usuario:clave@pruebas.example', 'http://pruebas.example',
    ]) assert.throws(() => testEntry(url), /autorizada/);
});

test('reconoce los orígenes oficiales y exige menú visible sin formulario de contraseña', async () => {
    const official = 'https://e-menu.sunat.gob.pe/';
    assert.equal(isOfficialSunat(official), true);
    assert.equal(isOfficialSunat('https://api-seguridad.sunat.gob.pe/'), true);
    assert.equal(isOfficialSunat('https://sunat.gob.pe.example/'), false);
    assert.equal(isOfficialSunat('https://e-menu.sunat.gob.pe:8443/'), false);
    assert.equal(isOfficialSunat('https://usuario@e-menu.sunat.gob.pe/'), false);
    assert.equal(isOfficialSunat('http://e-menu.sunat.gob.pe/'), false);
    const frame = (url, signals) => ({ url: () => url, evaluate: async () => signals });
    const page = frames => ({ isClosed: () => false, url: () => official, frames: () => frames });
    const menu = frame(official, { menu: true });
    const login = frame('https://api-seguridad.sunat.gob.pe/', { login: true });
    assert.deepEqual(await officialSessionStatus(page([menu, login])), { authenticated: false, loginVisible: true });
    assert.deepEqual(await officialSessionStatus(page([menu])), { authenticated: true, loginVisible: false });
    const foreignMenu = frame('https://sunat.gob.pe.example/', { menu: true });
    assert.deepEqual(await officialSessionStatus(page([foreignMenu])), { authenticated: false, loginVisible: false });
    const context = {};
    let frames = [login];
    const managed = new SolSession(context, { ...page([]), browserContext: () => context, frames: () => frames }, ruc);
    await assert.rejects(managed.waitForAccess({ timeout: 0 }), /No hay una sesión/);
    frames = [menu];
    let notices = 0;
    await managed.waitForAccess({ onIntervention: () => notices++ });
    assert.equal(notices, 0);
    frames = [login];
    assert.equal(await managed.status(), 'sesion_expirada');
    await managed.waitForAccess({ onIntervention: state => {
        assert.equal(state, 'sesion_expirada');
        notices++;
        frames = [menu];
    }});
    assert.equal(notices, 1);
});

test('valida PDF real sintético y rechaza RUC secundario, tipo incorrecto, HTML y truncamiento', async t => {
    const dir = await tempDir(t);
    const file = join(dir, 'reporte.pdf');
    const pdf = fixturePdf();
    await writeFile(file, pdf);
    assert.equal(await validateFichaRuc(file, ruc), createHash('sha256').update(pdf).digest('hex'));
    await assert.rejects(validateFichaRuc(file, differentRuc), /RUC esperado/);
    await writeFile(file, fixturePdf('Otro reporte'));
    await assert.rejects(validateFichaRuc(file, ruc), /título esperado/);
    for (const bad of [Buffer.from('<html>Sesión caducada</html>'), pdf.subarray(0, -6)]) {
        await writeFile(file, bad);
        await assert.rejects(validateFichaRuc(file, ruc), /estructura PDF/);
    }
});

test('el piloto publica y reanuda un expediente con el original y las consultas guardadas cuando T-Registro queda pendiente', async t => {
    const output = await tempDir(t);
    const template = join(output, 'plantilla.xlsx');
    fixtureTemplate(template);
    const pdf = fixturePdf(undefined, ['SOCIEDAD DE PRUEBA', 'Representantes Legales', 'Otras Personas Vinculadas',
        'PERSONA PRIMERA SOCIO 08/03/1990 02/01/2020', '00000001',
        'PERSONA SEGUNDA SOCIO 09/04/1991 03/01/2020', '00000002', 'Establecimientos Anexos']);
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const options = { rucs: [ruc], output, templateHash: 'ficticia', minutes: 1, pilot: false, lockHeld: true };
    const query = { documento: '00000001', nombre: 'PERSONA PRIMERA', fechaNacimiento: '1990-03-08', via: 'registro_individual',
        campos: { telefono: '999000001' } };
    await assert.rejects(executePilot({ ...options, collect: async folder => {
        await writeFile(join(folder, 'ficha-ruc.pdf'), pdf);
        await writeFile(join(folder, 't-registro-consultas.json'), JSON.stringify({ fichaSha256: sha256, consultas: [query] }));
        throw new Error('interrupción ficticia');
    } }), /Fallo local/);
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const menu = 'https://e-menu.sunat.gob.pe/';
        const ficha = 'https://ww1.sunat.gob.pe/ficha';
        const fixtures = {
            [menu]: '<div id="divOpcionServicio2">Empresas</div><ul>'
                + '<li id="nivel1_10"><span>Mi RUC y otros registros</span></li>'
                + '<li id="nivel2_10_5"><span>T-Registro</span></li>'
                + '<li id="nivel3_10_5_3"><span>Registro de Trabaj., Pension., Pers. en forma</span></li></ul>'
                + '<button id="nivel4_10_5_3_x">Registro individual</button><button id="nivel4_10_5_3_y">Registro individual</button>'
                + '<iframe src="' + ficha + '"></iframe>',
            [ficha]: '<strong>RUC: ' + ruc + '</strong><table><tr><td>Apellidos y Nombres o Razón Social</td><td>:</td>'
                + '<td>SOCIEDAD DE PRUEBA</td></tr></table><table><tr><th>Tipo y Nro.Doc.</th><th>Cargo</th></tr></table>'
                + '<table id="tabotrvin"><tr><th>Tipo y Nro.Doc.</th><th>Vínculo</th></tr>'
                + '<tr><td>DNI - 00000001</td><td>PERSONA PRIMERA</td><td>08/03/1990</td><td>SOCIO</td><td>02/01/2020</td></tr>'
                + '<tr><td>DNI - 00000002</td><td>PERSONA SEGUNDA</td><td>09/04/1991</td><td>SOCIO</td><td>03/01/2020</td></tr></table>',
        };
        await page.setRequestInterception(true);
        page.on('request', request => Object.hasOwn(fixtures, request.url())
            ? request.respond({ contentType: 'text/html; charset=utf-8', body: fixtures[request.url()] }) : request.abort());
        await page.goto(menu);
        const sol = { page, ficha: page.frames().find(frame => frame.url() === ficha), check: async () => {} };
        const result = await executePilot({ ...options, collect: (folder, expected, signal, tracker) =>
            collectCompany(folder, expected, template, sol, signal, tracker) });
        assert.equal(result.estado, 'completado');
        const [record] = result.empresas;
        assert.equal(record.ficha, 'reanudada');
        assert.equal(record.pendienteTRegistro, 'control_ambiguo');
        assert.equal(record.consultasTRegistro, 1);
        const folder = join(output, record.carpeta);
        const row = await publishExpediente(join(output, 'publicado'), ruc, folder);
        assert.equal(row.excel, 'Generado');
        assert.deepEqual(await readFile(join(folder, 'ficha-ruc.pdf')), pdf);
        assert.match(await readFile(join(folder, 'pendientes.md'), 'utf8'), /1 de 2.*varias coincidencias/);
        python([
            'import sys', 'from openpyxl import load_workbook', 's = load_workbook(sys.argv[1]).active',
            'assert s["I7"].value == "999000001" and s["I8"].value is None and s["C8"].value == "00000002"',
        ], join(folder, 'beneficiario-final.xlsx'));
    });
    const resumed = await executePilot({ ...options, collect: () => assert.fail('No debe repetir el expediente') });
    assert.equal(resumed.empresas[0].estado, 'completada_en_ejecucion_anterior');
});

test('la evidencia individual alimenta solo el estado civil y conserva los pendientes', async t => {
    const output = await tempDir(t);
    const template = join(output, 'plantilla.xlsx');
    fixtureTemplate(template);
    const original = join(output, 'ficha-ruc.pdf');
    const pdf = certifiedPartnersPdf();
    await writeFile(original, pdf);
    const evidence = join(output, 't-registro-estado-civil.json');
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const first = { documento: '00000001', nombre: 'PERSONA PRIMERA', fechaNacimiento: '1990-03-08',
        via: 'registro_individual', campos: { estadoCivil: 'CASADO', telefono: '999000001' } };
    const second = { documento: '00000002', nombre: 'PERSONA SEGUNDA', fechaNacimiento: '1991-04-09',
        via: 'registro_individual', campos: { estadoCivil: 'NO INFORMADO' } };
    await writeFile(evidence, JSON.stringify({ ruc, fichaSha256: sha256, consultas: [first, second] }));
    const signal = new AbortController().signal;
    const result = await collectCivilStatus(output, ruc, signal, async () => ({ detalle: 'Consulta sin resultado' }));
    assert.equal(result.estado, 'pendiente_de_verificacion');
    assert.equal(result.pendientes, 1);
    const saved = JSON.parse(await readFile(evidence, 'utf8'));
    assert.deepEqual(saved.consultas, [{ ...first, campos: { estadoCivil: 'CASADO' } }]);
    const report = join(output, 'expediente');
    await collectCompany(report, ruc, template, null, signal, {}, { civilStatus: evidence, extraOriginals: [original] });
    const pending = await readFile(join(report, 'pendientes.md'), 'utf8');
    assert.match(pending, /K Estado civil\. Pendiente de verificación en T-Registro/);
    assert.doesNotMatch(pending, /TR5|FV 3800|FV 1605|FV 710/);
    python([
        'import sys', 'from openpyxl import load_workbook', 's = load_workbook(sys.argv[1]).active',
        'assert s["K7"].value == "CASADO" and s["K8"].value is None and s["I7"].value is None',
    ], join(report, 'beneficiario-final.xlsx'));
    await writeFile(evidence, JSON.stringify({ ...saved, fichaSha256: 'a'.repeat(64) }));
    await assert.rejects(collectCompany(report, ruc, template, null, signal, {}, { civilStatus: evidence }), /SHA-256 de la Ficha RUC/);
});

test('el CLI individual acepta una autorización de 25 y reusa los archivos de ese RUC sin tocar el piloto', async t => {
    const workspace = await tempDir(t);
    await cp('src', join(workspace, 'src'), { recursive: true });
    await cp('scraper.mjs', join(workspace, 'scraper.mjs'));
    const configPath = join(workspace, 'operacion.json');
    const template = join(workspace, 'plantilla.xlsx');
    fixtureTemplate(template);
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const templateHash = hash(await readFile(template));
    const otherRucs = Array.from({ length: 24 }, (_, i) => String(20000000001 + i));
    const empresas = [...otherRucs, ruc].map(ruc => ({ ruc, autorizada: true, referencia: 'Constancia de prueba' }));
    const config = { backend: 'sin-backend', salida: 'entregas', plantilla: 'plantilla.xlsx', muestra: 'plantilla.xlsx', piloto: [],
        empresas, excel: { aprobado: true, referencia: 'Aprobación de prueba', plantillaSha256: templateHash, muestraSha256: templateHash } };
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(join(workspace, 'indice_sol.json'), JSON.stringify({ empresas: [...empresas, { ruc: '30000000000' }] }));
    const archive = join(workspace, 'outputs', 'piloto-archivado');
    const key = 'empresa-' + hash(ruc).slice(0, 16);
    const folder = join(archive, key);
    await mkdir(folder, { recursive: true });
    const progress = '{"estado":"interrumpido"}\n';
    await writeFile(join(archive, 'progreso.json'), progress);
    const pdf = certifiedPartnersPdf();
    const sha256 = hash(pdf);
    await writeFile(join(folder, 'ficha-ruc.pdf'), pdf);
    await writeFile(join(folder, 'normalizado.json'), JSON.stringify({ empresa: { ruc: { valor: ruc } }, fichaRuc: { sha256 } }));
    const first = { documento: '00000001', nombre: 'PERSONA PRIMERA', fechaNacimiento: '1990-03-08',
        via: 'registro_individual', campos: { estadoCivil: 'CASADO' } };
    const second = { documento: '00000002', nombre: 'PERSONA SEGUNDA', fechaNacimiento: '1991-04-09',
        via: 'busqueda_persona', campos: { estadoCivil: 'SOLTERA' } };
    const originalEvidence = JSON.stringify({ ruc, fichaSha256: sha256, consultas: [first] });
    await writeFile(join(folder, 't-registro-estado-civil.json'), originalEvidence);
    await writeFile(join(folder, 't-registro-consultas.json'), JSON.stringify({ fichaSha256: sha256, consultas: [second] }));

    const run = (mode, ...args) => spawnSync(process.execPath,
        ['scraper.mjs', '--procesar-sol', mode, '--config', configPath, ...args], { cwd: workspace, encoding: 'utf8', timeout: 15_000 });
    assert.match(run('--validar-ficha').stderr, /exactamente tres empresas/);
    assert.match(run('--validar-integral', '--ruc', ruc).stderr, /exactamente tres empresas/);
    assert.match(run('--validar-ficha', '--ruc', '30000000000').stderr, /autorización documentada y única/);
    const ficha = run('--validar-ficha', '--ruc', ruc);
    assert.equal(ficha.status, 0, ficha.stderr);
    const original = JSON.parse(ficha.stdout);
    assert.equal(original.estado, 'ficha_archivada');
    assert.ok(original.archivo.startsWith(join(workspace, 'outputs', 'individual-sol', key)));
    assert.deepEqual(await readFile(original.archivo), pdf);
    const civil = run('--estado-civil', '--ruc', ruc);
    assert.equal(civil.status, 0, civil.stderr);
    const evidence = JSON.parse(civil.stdout);
    assert.equal(evidence.verificados, 2);
    assert.equal(evidence.pendientes, 0);
    assert.deepEqual(JSON.parse(await readFile(evidence.archivo, 'utf8')).consultas, [first, second]);
    assert.deepEqual(await readdir(join(workspace, 'outputs', 'individual-sol')), [key]);
    assert.equal(await readFile(join(archive, 'progreso.json'), 'utf8'), progress);
    assert.equal(await readFile(join(folder, 't-registro-estado-civil.json'), 'utf8'), originalEvidence);
});

test('una interrupción de SOL permite publicar el parcial local y conserva el punto de reanudación', async t => {
    const output = await tempDir(t);
    const template = join(output, 'plantilla.xlsx');
    fixtureTemplate(template);
    const pdf = fixturePdf(undefined, [], true);
    const options = { rucs: [ruc, differentRuc], output, template, templateHash: 'ficticia', minutes: 1, pilot: false, lockHeld: true };
    const accessError = new SolAccessError('Acceso sin confirmación.', 'respuesta_sin_confirmar');
    await assert.rejects(executePilot({ ...options, collect: async folder => {
        await writeFile(join(folder, 'ficha-ruc.pdf'), pdf);
        throw accessError;
    } }), { code: 'respuesta_sin_confirmar' });
    const first = await prepareLocalPilot(options);
    const [record, waiting] = first.empresas;
    assert.equal(record.estado, 'interrumpida');
    assert.equal(record.codigoError, 'respuesta_sin_confirmar');
    assert.equal(record.expedienteParcial.estado, 'preparado');
    assert.equal(waiting.expedienteParcial.estado, 'pendiente_de_ficha');
    const internal = join(output, record.carpeta);
    const partial = join(internal, 'parcial');
    const published = await publishExpediente(join(output, 'entrega'), ruc, partial, { partial: true });
    assert.equal(await readFile(join(output, 'entrega', published.carpeta, 'Ficha-RUC.pdf')).then(bytes => bytes.equals(pdf)), true);
    assert.match(await readFile(join(partial, 'pendientes.md'), 'utf8'), /Tabla de socios pendiente/);
    assert.match(published.tRegistro, /pendientes/);
    assert.match(published.declaraciones, /Pendientes/);
    assert.deepEqual(await prepareLocalPilot(options), first);
    const calls = [];
    const resumed = await executePilot({ ...options, collect: async (folder, expected) => {
        calls.push(expected);
        await mkdir(folder, { recursive: true });
        if (expected === ruc) assert.deepEqual(await readFile(join(folder, 'ficha-ruc.pdf')), pdf);
        for (const file of ['ficha-ruc.pdf', 'beneficiario-final.xlsx', 'pendientes.md', 'normalizado.json', 't-registro-consultas.json']) {
            await writeFile(join(folder, file), 'ficticio');
        }
    } });
    assert.deepEqual(calls, [ruc, differentRuc]);
    assert.equal(resumed.estado, 'completado');
    assert.equal(resumed.empresas[0].codigoError, undefined);
});

test('Chrome recorre ventana e iframe, comprueba la empresa y conserva los bytes originales', async t => {
    const output = await tempDir(t);
    const pdf = fixturePdf();
    let downloadRequests = 0;
    const server = createServer((request, response) => {
        if (request.url === '/original') {
            downloadRequests++;
            response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="simulado.pdf"' });
            response.end(pdf);
            return;
        }
        const pages = {
            '/': '<a href="/sesion" target="_blank">Mis trámites y consultas</a>',
            '/sesion': '<iframe src="/menu"></iframe>',
            '/menu': '<button hidden>RUC</button><script>' + JSON.stringify(FICHA_MENU)
                + '.concat("Descargar ficha RUC").reduceRight((next, label, index, labels) => {'
                + 'const button=document.createElement("button"); button.textContent=label;'
                + 'button.hidden=index!==0; button.onclick=()=>{button.hidden=true; next.hidden=false};'
                + 'document.body.append(button); return button'
                + '}, Object.assign(document.body.appendChild(document.createElement("div")), {hidden:true,'
                + 'innerHTML:\'<p>FICHA RUC: ' + ruc + '</p><a href="/original" target="_blank">Descargar</a>\'}));</script>',
            '/ambiguo': '<button>Ficha RUC</button><button>Ficha RUC</button>',
        };
        response.writeHead(pages[request.url] ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><body>' + (pages[request.url] ?? '') + '</body>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const entry = testEntry('http://127.0.0.1:' + server.address().port);
    await withBrowser(true, async (browser, context) => {
        await openPortal(context, entry);
        for (const label of FICHA_MENU) await clickControl(context, entry.origin, label);
        const inspection = await inspectPortal(context, entry.origin);
        assert.equal(inspection.ventanasAdicionales, 1);
        assert.equal(inspection.iframesDelOrigen, 1);
        await assert.rejects(downloadFichaRuc(browser, context, entry.origin, differentRuc, output), /RUC visible/);
        assert.equal(downloadRequests, 0);
        assert.deepEqual(await readdir(output), []);
        const popup = (await context.pages()).find(page => page.url().endsWith('/sesion'));
        await popup.reload();
        for (const label of FICHA_MENU) await clickControl(context, entry.origin, label);
        const result = await downloadFichaRuc(browser, context, entry.origin, ruc, output);
        assert.deepEqual(await readFile(result.path), pdf);
        assert.equal(result.sha256, createHash('sha256').update(pdf).digest('hex'));
        assert.equal(downloadRequests, 1);
        assert.equal((await readdir(output)).length, 1);
        await popup.goto(new URL('/ambiguo', entry));
        await assert.rejects(clickControl(context, entry.origin, 'Ficha RUC'), /ambiguo/);
    });
});

test('el adaptador oficial usa los selectores observados y valida el aviso en un iframe de otro origen', async t => {
    const output = await tempDir(t);
    const pdf = fixturePdf(undefined, ['Fecha: 07/12/2026', 'Hora: 14:30'], true);
    const template = join(output, 'plantilla.xlsx');
    fixtureTemplate(template);
    const menuUrl = 'https://e-menu.sunat.gob.pe/';
    const fichaUrl = 'https://ww1.sunat.gob.pe/';
    const html = body => ({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><body>' + body });
    const permitted = '<div id="divOpcionServicio2">Empresas</div><ul>'
        + '<li id="nivel1_10"><span>Mi RUC y otros registros</span></li>'
        + '<li id="nivel2_10_1"><span>Mis datos del RUC</span></li>'
        + '<li id="nivel3_10_1_1"><span>RUC</span></li>'
        + '<li id="nivel4_10_1_1_1_1"><span>Ficha RUC</span></li></ul>'
        + '<iframe id="iframeApplication" hidden></iframe><script>'
        + 'document.querySelector("#nivel4_10_1_1_1_1 > span").onclick = () => {'
        + 'const frame = document.querySelector("#iframeApplication"); frame.hidden = false; frame.src = '
        + JSON.stringify(fichaUrl) + ';};</script>';
    let noticeRuc = differentRuc;
    let downloadRequests = 0;
    await withBrowser(true, async (browser, context) => {
        const page = await context.newPage();
        await page.setRequestInterception(true);
        page.on('request', request => {
            const url = request.url();
            if (url === menuUrl) return request.respond(html(permitted));
            if (url === fichaUrl) return request.respond(html('<strong>FICHA RUC: ' + ruc + '</strong>'
                + '<form action="/aviso"><input type="submit" value="Descargar Ficha RUC"></form>'));
            if (url === fichaUrl + 'aviso' || url === fichaUrl + 'aviso?') return request.respond(html('<div class="container">'
                + '<h1>FICHA RUC ' + noticeRuc + '</h1><p>AVISO IMPORTANTE</p>'
                + '<button id="btnAceptar" onclick="location.href=\'/original\'">Descargar</button></div>'));
            if (url === fichaUrl + 'original') {
                downloadRequests++;
                return request.respond({
                    contentType: 'application/pdf',
                    headers: { 'Content-Disposition': 'attachment; filename="simulado.pdf"' },
                    body: pdf,
                });
            }
            return request.abort();
        });
        await page.goto(menuUrl);
        const session = new SolSession(context, page, ruc);
        await session.waitForAccess();
        assert.equal((await session.verifyCompany()).url(), fichaUrl);
        const wrongCompany = new SolSession(context, page, differentRuc);
        await assert.rejects(wrongCompany.verifyCompany(), /no coincide/);
        await page.goto(menuUrl);
        await assert.rejects(downloadOfficialFichaRuc(browser, context, page, output), /RUC de la ficha autenticada/);
        assert.equal(downloadRequests, 0);
        noticeRuc = ruc;
        await page.goto(menuUrl);
        const result = await downloadOfficialFichaRuc(browser, context, page, output);
        assert.deepEqual(await readFile(result.path), pdf);
        assert.equal(downloadRequests, 1);
        const stale = join(output, 'anterior.pdf');
        await writeFile(stale, fixturePdf(undefined, ['Fecha: 06/12/2026', 'Hora: 23:59'], true));
        const signal = new AbortController().signal;
        const sol = { browser, context, page, check: async () => {} };
        await page.goto(menuUrl);
        const downloaded = {};
        await collectCompany(join(output, 'integral'), ruc, template, sol, signal, downloaded,
            { emissionDate: '2026-12-07', extraOriginals: [stale] });
        assert.equal(downloaded.ficha, 'descargada');
        assert.deepEqual(await readFile(join(output, 'integral', 'ficha-ruc.pdf')), pdf);
        assert.equal(downloadRequests, 2);
        const reused = {};
        await page.goto(menuUrl);
        await collectCompany(join(output, 'reutilizado'), ruc, template, sol, signal, reused,
            { emissionDate: '2026-12-07', extraOriginals: [stale, result.path] });
        assert.equal(reused.ficha, 'archivada');
        assert.deepEqual(await readFile(join(output, 'reutilizado', 'ficha-ruc.pdf')), pdf);
        assert.equal(downloadRequests, 2);
        assert.equal(await page.$eval('iframe', frame => frame.hidden), true);
    });
});

test('el verificador del piloto permite la transición de Ficha RUC y conserva los bloqueos', async t => {
    const output = await tempDir(t);
    const pdf = fixturePdf();
    const menuUrl = 'https://e-menu.sunat.gob.pe/';
    const fichaUrl = 'https://ww1.sunat.gob.pe/ficha';
    const noticeUrl = 'https://ww1.sunat.gob.pe/aviso';
    const pdfUrl = 'https://ww1.sunat.gob.pe/original';
    const loginUrl = 'https://api-seguridad.sunat.gob.pe/';
    const foreignUrl = 'https://ww1.sunat.gob.pe.example/ficha';
    const showFrame = 'document.querySelector("#menu").hidden=true;document.querySelector("iframe").src=';
    const menu = action => '<div id="menu"><div id="divOpcionServicio2">Empresas</div><ul>'
        + '<li id="nivel1_10"><span>Mi RUC y otros registros</span></li>'
        + '<li id="nivel2_10_1"><span>Mis datos del RUC</span></li>'
        + '<li id="nivel3_10_1_1"><span>RUC</span></li>'
        + '<li id="nivel4_10_1_1_1"><span>Ficha RUC</span></li></ul></div><iframe></iframe>'
        + '<script>document.querySelector("#nivel4_10_1_1_1").onclick=()=>{' + action + '};</script>';
    const ficha = value => '<strong>FICHA RUC: ' + value + '</strong>'
        + '<form action="/aviso"><input type="submit" value="Descargar Ficha RUC"></form>';
    const cases = [
        { name: 'menú oculto', action: showFrame + JSON.stringify(fichaUrl), surface: 'marco' },
        { name: 'misma pestaña', action: 'location.href=' + JSON.stringify(fichaUrl), surface: 'pagina' },
        { name: 'formulario de acceso en el aviso', action: showFrame + JSON.stringify(fichaUrl),
            notice: '<iframe src="' + loginUrl + '"></iframe>', error: /volvió a mostrar el formulario/, reachesNotice: true },
        { name: 'restricción de acceso', action: showFrame + JSON.stringify(fichaUrl),
            extra: '<p>Acceso denegado</p>', error: /SOL detuvo la operación por autorización/ },
        { name: 'RUC distinto', action: showFrame + JSON.stringify(fichaUrl),
            heading: differentRuc, error: /cambió de empresa/ },
        { name: 'origen incorrecto', action: showFrame + JSON.stringify(foreignUrl),
            frameUrl: foreignUrl, error: /contexto y origen autorizados/ },
    ];
    await withBrowser(true, async (browser, context) => {
        for (const [index, scenario] of cases.entries()) {
            await t.test(scenario.name, async () => {
                const page = await context.newPage();
                try {
                    let noticeRequests = 0;
                    let pdfRequests = 0;
                    await page.setRequestInterception(true);
                    const html = body => ({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><body>' + body });
                    page.on('request', request => {
                        const url = request.url();
                        if (url === menuUrl) return request.respond(html(menu(scenario.action)));
                        if (url === fichaUrl || url === foreignUrl) {
                            return request.respond(html(ficha(scenario.heading ?? ruc) + (scenario.extra ?? '')));
                        }
                        if (url === loginUrl) return request.respond(html('<input type="password">'));
                        if (url === noticeUrl || url === noticeUrl + '?') {
                            noticeRequests++;
                            return request.respond(html('<div class="container"><h1>FICHA RUC ' + ruc + '</h1>'
                                + '<p>AVISO IMPORTANTE</p><button id="btnAceptar" onclick="location.href=\'/original\'">Descargar</button></div>'
                                + (scenario.notice ?? '')));
                        }
                        if (url === pdfUrl) {
                            pdfRequests++;
                            return request.respond({ contentType: 'application/pdf', body: pdf,
                                headers: { 'Content-Disposition': 'attachment; filename="fixture.pdf"' } });
                        }
                        return request.abort();
                    });
                    await page.goto(menuUrl);
                    const session = new SolSession(context, page, ruc);
                    await session.waitForAccess();
                    const check = () => checkPilotFichaSession(session, async () => {
                        for (const candidate of await linkedSolPages(page)) {
                            const restriction = await portalRestriction(candidate);
                            if (restriction) throw new LabError('SOL detuvo la operación por ' + restriction + '.');
                        }
                    });
                    const events = [];
                    let frame;
                    if (scenario.frameUrl) {
                        await page.click('#nivel4_10_1_1_1');
                        frame = await page.waitForFrame(frame => frame.url() === scenario.frameUrl);
                    }
                    const result = downloadOfficialFichaRuc(browser, context, page, output, frame, ruc, index + '.pdf',
                        check, event => events.push(event));
                    if (scenario.error) {
                        await assert.rejects(result, scenario.error);
                        assert.equal(noticeRequests, Number(Boolean(scenario.reachesNotice)));
                        assert.equal(pdfRequests, 0);
                    } else {
                        const downloaded = await result;
                        assert.equal(await session.status(), 'menu_no_confirmado');
                        assert.equal(events.filter(event => event.control).length, 5);
                        assert.equal(events.find(event => event.etapa === 'ficha_visible').contexto, scenario.surface);
                        assert.deepEqual(await readFile(downloaded.path), pdf);
                        assert.equal(noticeRequests, 1);
                        assert.equal(pdfRequests, 1);
                    }
                } finally {
                    await page.close();
                }
            });
        }
    });
});
