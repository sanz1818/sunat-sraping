import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readFichaPdf } from './beneficiario-data.mjs';
import {
    applyTRegistroConsultations, checkTemplate, complementarySources, prepareBeneficiario,
    reconcileCertifiedFicha, writeBeneficiarioExcel, writeBeneficiarioReports,
} from './beneficiario-final.mjs';
import { extractCertifiedFicha, fichaEmissionDate } from './beneficiario-pdf.mjs';
import { checkPdfTools, validateFichaRuc } from './download.mjs';
import { downloadOfficialFichaRuc, readOfficialFichaRuc, readOfficialRuc } from './ficha-ruc.mjs';
import { readCredentialCoverage, SolAccessError, verifyCredentialStorage, withPilotSol } from './pilot-sol.mjs';
import { LabError } from './session.mjs';
import { companyCheck, consultTRegistro } from './t-registro.mjs';
import { publishExpediente, writeProjectControl } from './project-delivery.mjs';
import { validateFichaInManualSession } from './sol-ficha-validation.mjs';
import { MenuRouteError } from './sol-menu.mjs';
import { withOfficialSession } from './sol-session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = input => createHash('sha256').update(input).digest('hex');
const companyKey = ruc => 'empresa-' + hash(ruc).slice(0, 16);
const digest = async path => hash(await readFile(path));
const documents = ['ficha-ruc.pdf', 'beneficiario-final.xlsx', 'pendientes.md', 'normalizado.json', 't-registro-consultas.json'];
const civilStatusFile = 't-registro-estado-civil.json';
const rucPattern = /^\d{11}$/;

async function optionalRead(path) {
    try { return await readFile(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return null;
}

async function optionalJson(path) {
    const data = await optionalRead(path);
    return data && JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
}

async function atomic(file, writer) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        await writer(temporary);
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true });
    }
}

const saveJson = (path, data) => atomic(path, temporary => writeFile(temporary, JSON.stringify(data, null, 2) + '\n',
    { encoding: 'utf8', flush: true }));

export function resolvePilotCompanies(index, approval) {
    return resolveCompanies(index, approval, true);
}

function resolveCompanies(index, approval, pilot) {
    if (!Array.isArray(index?.empresas) || index.empresas.some(entry => typeof entry?.ruc !== 'string' || !rucPattern.test(entry.ruc))) {
        throw new LabError('El índice SOL contiene una lista ausente o un RUC inválido.');
    }
    const indexed = new Set(index.empresas.map(entry => entry.ruc));
    if (!Array.isArray(approval?.empresas) || !approval.empresas.length || (pilot && approval.empresas.length !== 3)) {
        throw new LabError(pilot ? 'El piloto requiere una autorización documentada para exactamente tres empresas.'
            : 'El lote requiere una lista de empresas expresamente autorizadas.');
    }
    const rucs = approval.empresas.map(entry => entry?.ruc);
    if (new Set(rucs).size !== rucs.length || approval.empresas.some(entry => !indexed.has(entry?.ruc)
        || entry.autorizada !== true || typeof entry.referencia !== 'string' || !entry.referencia.trim())) {
        throw new LabError('Se requieren RUC distintos del índice con autorización y referencia explícitas.');
    }
    return { rucs, unique: indexed.size, duplicates: index.empresas.length - indexed.size };
}

export const parsePilotMinutes = value => {
    const minutes = Number(value ?? '60');
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes * 60_000 > 2_147_483_647) {
        throw new LabError('Indica un límite de ejecución en minutos mayor que cero.');
    }
    return minutes;
};

export function parseProductionBatchSize(value = 30) {
    if (!/^(?:30|50)$/.test(String(value))) throw new LabError('El tamaño del lote debe ser 30 o 50 empresas.');
    return Number(value);
}

async function previousRuns(ruc, includeCivilStatus = false) {
    const company = join(root, 'descargas', 'beneficiario-final', companyKey(ruc));
    const entries = await readdir(company, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    return entries.filter(entry => entry.isDirectory() && (entry.name.startsWith('consulta-')
        || (includeCivilStatus && entry.name.startsWith('estado-civil-'))))
        .map(entry => join(company, entry.name));
}

async function reuseOriginal(folder, archives, ruc, signal, tracker, {
    emissionDate, extraOriginals = [], allowUnindexedArchives = false,
} = {}) {
    signal.throwIfAborted();
    const target = join(folder, 'ficha-ruc.pdf');
    const eligible = async path => {
        const sha256 = await validateFichaRuc(path, ruc, signal);
        if (emissionDate && fichaEmissionDate(await readFichaPdf(path, signal)) !== emissionDate) return null;
        return sha256;
    };
    if (await optionalRead(target)) {
        const result = await eligible(target);
        if (result) {
            tracker.ficha = 'reanudada';
            return result;
        }
    }
    const sources = [...extraOriginals.map(path => ({ path }))];
    for (const archive of archives) {
        const previous = await optionalJson(join(archive, 'normalizado.json'));
        if (allowUnindexedArchives && !previous) {
            sources.push({ path: join(archive, 'ficha-ruc.pdf') });
            continue;
        }
        if (previous?.empresa?.ruc?.valor !== ruc || !previous.fichaRuc?.sha256) continue;
        sources.push({ path: join(archive, 'ficha-ruc.pdf'), sha256: previous.fichaRuc.sha256 });
    }
    const loose = join(root, 'descargas', 'ficha-ruc');
    const originals = await readdir(loose, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    sources.push(...originals.filter(item => item.isFile() && /^ficha-ruc-[a-f0-9-]{36}\.pdf$/i.test(item.name))
        .map(file => ({ path: join(loose, file.name) })));
    for (const source of sources) {
        const result = await eligible(source.path).catch(() => null);
        signal.throwIfAborted();
        if (!result || (source.sha256 && result !== source.sha256)) continue;
        await copyOriginal(source.path, target, ruc, result, signal);
        tracker.ficha = 'archivada';
        return result;
    }
    return null;
}

async function copyOriginal(source, target, ruc, sha256, signal) {
    await mkdir(dirname(target), { recursive: true });
    await atomic(target, async temporary => {
        await copyFile(source, temporary);
        if (await validateFichaRuc(temporary, ruc, signal) !== sha256) throw new LabError('El original archivado cambió al copiarse.');
    });
}

async function prepareOriginal(folder, archives, ruc, sol, signal, tracker, options) {
    const reused = await reuseOriginal(folder, archives, ruc, signal, tracker, options);
    const checkFicha = sol?.checkFicha ?? sol?.check;
    await (sol?.ficha ? checkFicha : sol?.check)?.();
    if (reused) return { sha256: reused };
    if (!sol) throw new LabError('No se encontró un PDF original válido para la empresa.');
    let result;
    sol.setPhase?.('Descarga de Ficha RUC');
    sol.diagnostic?.({ etapa: 'descarga_ficha' });
    try {
        result = await downloadOfficialFichaRuc(sol.browser, sol.context, sol.page, folder, sol.ficha, ruc,
            'ficha-ruc.pdf', checkFicha, sol.diagnostic);
    } catch (error) {
        if (error instanceof MenuRouteError) throw error;
        if (error instanceof LabError && !error.message.startsWith('Descarga de Ficha RUC:')) {
            throw new LabError('Descarga de Ficha RUC: ' + error.message);
        }
        throw error;
    }
    sol.diagnostic?.({ etapa: 'pdf_verificado', rucCoincide: true });
    sol.setPhase?.('Consulta documental');
    tracker.ficha = 'descargada';
    return result;
}

function readMatchingEvidence(data, queries) {
    const selected = [];
    for (const query of queries ?? []) {
        if (selected.some(item => item.documento === query?.documento)) continue;
        try {
            applyTRegistroConsultations(data, [query]);
            selected.push(query);
        } catch (error) {
            if (!(error instanceof LabError)) throw error;
        }
    }
    return selected;
}

async function storedQueries(folder, archives, ruc, sha256, data, select = readMatchingEvidence) {
    const local = await optionalJson(join(folder, 't-registro-consultas.json'));
    const queries = select(data, local?.fichaSha256 === sha256 ? local.consultas ?? [] : []);
    for (const archive of archives) {
        const baseline = await optionalJson(join(archive, 'normalizado.json'));
        if (baseline?.empresa?.ruc?.valor !== ruc || baseline?.fichaRuc?.sha256 !== sha256) continue;
        const archived = await optionalJson(join(archive, 't-registro-consultas.json'));
        if (archived?.fichaSha256 && archived.fichaSha256 !== sha256) continue;
        for (const query of select(data, archived?.consultas ?? [])) {
            if (!queries.some(item => item.documento === query.documento)) queries.push(query);
        }
    }
    return queries;
}

function civilStatusQueries(data, queries) {
    return readMatchingEvidence(data, queries.filter(query => query && typeof query === 'object').map(({ documento, fechaNacimiento, nombre, via, campos }) => {
        const value = typeof campos?.estadoCivil === 'string' ? campos.estadoCivil.trim() : '';
        const status = value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toUpperCase();
        return {
            documento, fechaNacimiento, nombre, via,
            campos: /^(?:(?:SOLTER|CASAD|VIUD|DIVORCIAD|SEPARAD)(?:O|A|O ?\(A\)|O\/A)|CONVIVIENTE|UNION DE HECHO)$/.test(status)
                ? { estadoCivil: value } : {},
        };
    }).filter(query => query.campos.estadoCivil));
}

async function readCivilStatus(path, ruc, sha256, data) {
    const evidence = await optionalJson(path);
    if (!evidence || evidence.ruc !== ruc || evidence.fichaSha256 !== sha256 || !Array.isArray(evidence.consultas)) {
        throw new LabError('La evidencia de estado civil no corresponde al RUC y al SHA-256 de la Ficha RUC.');
    }
    return civilStatusQueries(data, evidence.consultas);
}

export async function collectCivilStatus(folder, ruc, signal, withSession, extraArchives = []) {
    const original = join(folder, 'ficha-ruc.pdf');
    const sha256 = await validateFichaRuc(original, ruc, signal).catch(error => {
        if (error.code === 'ENOENT') throw new LabError('Primero guarda la Ficha RUC de esta empresa con --validar-ficha.');
        throw error;
    });
    const data = extractCertifiedFicha(await readFichaPdf(original, signal), { parcial: true });
    if (data.empresa.ruc.valor !== ruc) throw new LabError('La Ficha RUC no identifica a la empresa seleccionada.');
    const path = join(folder, civilStatusFile);
    const previous = await optionalJson(path);
    const local = previous?.ruc === ruc && previous.fichaSha256 === sha256 && Array.isArray(previous.consultas)
        ? previous.consultas : [];
    const archives = [...await previousRuns(ruc, true), ...extraArchives];
    const archived = await storedQueries(folder, archives, ruc, sha256, data, civilStatusQueries);
    const sidecars = [];
    for (const archive of extraArchives) {
        const evidence = await optionalJson(join(archive, civilStatusFile));
        if (evidence?.ruc === ruc && evidence.fichaSha256 === sha256 && Array.isArray(evidence.consultas)) {
            sidecars.push(...evidence.consultas);
        }
    }
    const queries = civilStatusQueries(data, [...local, ...sidecars, ...archived]);
    const { filas } = prepareBeneficiario(data);
    const identificacionPendiente = data.incidencias.some(item => item.seccion === 'Otras Personas Vinculadas');
    const pending = filas.filter(row => row.B === 'DNI' && row.E && !queries.some(query => query.documento === row.C));
    const report = motivo => {
        const pendientes = filas.length - queries.length;
        return { estado: pendientes || identificacionPendiente ? 'pendiente_de_verificacion' : 'estado_civil_verificado',
            archivo: path, fichaSha256: sha256, verificados: queries.length, pendientes, identificacionPendiente, ...(motivo && { motivo }) };
    };
    const persist = motivo => saveJson(path, { ruc, ...report(motivo), consultas: queries });
    await persist();
    let pendingSource;
    if (pending.length) {
        pendingSource = await withSession(sol => {
            sol.setPhase('Consulta de T-Registro');
            return consultTRegistro(sol.page, pending, sol.check, async query => {
                applyTRegistroConsultations(data, [query]);
                queries.push(...civilStatusQueries(data, [query]));
                await persist();
            }, { diagnostic: sol.diagnostic, searchPerson: true, soloEstadoCivil: true });
        });
    }
    await persist(pendingSource?.detalle);
    return report(pendingSource?.detalle);
}

export async function collectCompany(folder, ruc, template, sol, signal, tracker, options) {
    const critical = async () => { signal.throwIfAborted(); await sol?.check(); };
    signal.throwIfAborted();
    await (sol?.ficha ? sol.checkFicha ?? sol.check : sol?.check)?.();
    if (sol?.ficha && await readOfficialRuc(sol.ficha) !== ruc) throw new LabError('El RUC de la ficha no coincide con la autorización de la empresa.');
    const snapshot = sol?.ficha ? await readOfficialFichaRuc(sol.ficha) : null;
    if (snapshot && (snapshot.rucs.length !== 1 || snapshot.rucs[0] !== ruc)) {
        throw new LabError('El RUC de la ficha no coincide con la autorización del piloto.');
    }
    const archives = [...await previousRuns(ruc), ...(options?.extraArchives ?? [])];
    const { sha256 } = await prepareOriginal(folder, archives, ruc, sol, signal, tracker, options);
    const pdf = await readFichaPdf(join(folder, 'ficha-ruc.pdf'), signal);
    let data;
    if (snapshot) {
        data = reconcileCertifiedFicha(snapshot, pdf);
    } else {
        data = extractCertifiedFicha(pdf, { parcial: true });
        if (data.empresa.ruc.valor !== ruc) throw new LabError('La extracción del PDF no coincide con el RUC autorizado.');
    }
    const evidencePath = join(folder, 't-registro-consultas.json');
    const civilStatus = options?.civilStatus;
    const queries = civilStatus ? await readCivilStatus(civilStatus, ruc, sha256, data)
        : await storedQueries(folder, archives, ruc, sha256, data);
    const persist = () => saveJson(evidencePath, { fichaSha256: sha256, consultas: queries });
    await persist();
    const { filas } = prepareBeneficiario(data);
    const pending = filas.filter(row => row.B === 'DNI' && row.E
        && !queries.some(query => query.documento === row.C));
    sol?.setPhase?.('Consulta de T-Registro');
    let pendingSource = !sol || options?.archiveOnlyTRegistro ? { estado: 'consulta_en_linea_pendiente',
        detalle: 'Se incorporaron las consultas archivadas que coinciden con la Ficha RUC.' } : undefined;
    if (sol && !pendingSource && pending.length && !sol.ficha && tracker.ficha !== 'descargada') {
        try {
            await sol.verifyFicha();
        } catch (error) {
            if (!(error instanceof MenuRouteError) || !['control_no_detectado', 'control_oculto', 'control_no_utilizable'].includes(error.state)) throw error;
            pendingSource = { estado: 'identidad_sesion_pendiente',
                detalle: 'Se reutilizó el PDF vigente. Falta cotejar el RUC visible de esta sesión antes de consultar T-Registro.' };
        }
    }
    if (sol && !pendingSource) pendingSource = await consultTRegistro(sol.page, pending, critical, async query => {
        applyTRegistroConsultations(data, [query]);
        queries.push(query);
        await persist();
    }, { diagnostic: sol.diagnostic, searchPerson: true });
    await critical();
    data = applyTRegistroConsultations(data, queries);
    const payload = prepareBeneficiario(data);
    const sources = civilStatus ? [{
        fuente: 'T-Registro',
        estado: payload.filas.every(row => row.K) && !data.incidencias.some(item => item.seccion === 'Otras Personas Vinculadas')
            ? 'estado_civil_verificado' : 'pendiente_de_verificacion',
        detalle: 'Estados civiles verificados: ' + queries.length + ' de ' + filas.length
            + '. La columna K queda en blanco cuando el estado civil está pendiente de verificación.',
    }] : [{
        fuente: 'T-Registro',
        estado: pendingSource?.estado ?? (queries.length ? 'identificacion_verificada' : 'sin_evidencia_conciliada'),
        detalle: 'Consultas conciliadas por documento, nacimiento y nombre: ' + queries.length + ' de ' + filas.length
            + '. ' + (pendingSource ? pendingSource.detalle + ' ' : '')
            + 'Los datos sin evidencia quedan pendientes. La descarga del reporte original sigue pendiente de validación.',
    }, ...complementarySources.slice(1)];
    await atomic(join(folder, 'beneficiario-final.xlsx'), temporary => writeBeneficiarioExcel(template, temporary, payload, signal));
    await writeBeneficiarioReports(folder, data, payload, sha256, sources);
    signal.throwIfAborted();
    tracker.socios = payload.filas.length;
    tracker.representantes = payload.representantes.length;
    tracker.consultasTRegistro = queries.length;
    if (pendingSource) tracker.pendienteTRegistro = pendingSource.estado;
}

export async function collectIndividualCompany(template, output, { original, expectedRuc, offline, onIntervention, civilStatus }) {
    const ruc = original ? extractCertifiedFicha(await readFichaPdf(original), { parcial: true }).empresa.ruc.valor : expectedRuc;
    if (original) await validateFichaRuc(original, ruc);
    const company = join(output, companyKey(ruc));
    const folder = join(company, (civilStatus ? 'estado-civil-' : 'consulta-') + randomUUID());
    const run = async sol => {
        await mkdir(company, { recursive: true });
        const staging = await mkdtemp(join(company, '.consulta-'));
        const tracker = {};
        try {
            await collectCompany(staging, ruc, template, sol, new AbortController().signal, tracker,
                { extraOriginals: original ? [original] : [], civilStatus });
            await rename(staging, folder);
        } finally {
            await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
        }
        return { folder, ...tracker };
    };
    if (offline) return run(null);
    return withOfficialSession(({ browser, context, page, session, ficha }) =>
        run({ browser, context, page, ficha, check: companyCheck(session) }), { expectedRuc: ruc, onIntervention });
}

async function runExclusive(run) {
    const lock = createServer(socket => socket.destroy());
    try {
        await new Promise((resolve, reject) => {
            lock.once('error', reject);
            lock.listen(47568, '127.0.0.1', resolve);
        });
    } catch {
        throw new LabError('Otro piloto está ejecutándose o el puerto local de exclusión está ocupado.');
    }
    try { return await run(); }
    finally { await new Promise(resolve => lock.close(resolve)); }
}

async function completedCompany(folder, templateHash) {
    const done = await optionalJson(join(folder, 'completado.json'));
    if (!done) return null;
    const checks = await Promise.all(documents.map(async file =>
        done.archivos?.[file] === await digest(join(folder, file)).catch(() => 'missing')));
    if (done.plantilla !== templateHash || checks.includes(false)) {
        throw new LabError('Un expediente completado cambió. Revisa su integridad antes de continuar.');
    }
    return done;
}

async function markCompany(folder, templateHash, result, signal) {
    const files = await Promise.all(documents.map(async file => {
        const path = join(folder, file);
        const handle = await open(path, 'r+');
        try {
            await handle.sync();
            return [file, hash(await handle.readFile())];
        } finally {
            await handle.close();
        }
    }));
    signal?.throwIfAborted();
    await saveJson(join(folder, 'completado.json'), { plantilla: templateHash, archivos: Object.fromEntries(files), resultado: result });
}

export async function prepareLocalPilot({ rucs, output, template, templateHash, signal = new AbortController().signal }) {
    const progressFile = join(output, 'progreso.json');
    const summary = await optionalJson(progressFile) ?? { estado: 'pendiente', empresas: [] };
    const saved = new Map(summary.empresas.map(company => [company.carpeta, company]));
    summary.empresas = rucs.map((ruc, i) => saved.get(companyKey(ruc)) ?? { orden: i + 1, carpeta: companyKey(ruc), estado: 'pendiente' });
    await mkdir(output, { recursive: true });
    for (const [i, company] of summary.empresas.entries()) {
        signal.throwIfAborted();
        const ruc = rucs[i];
        const folder = join(output, company.carpeta);
        const partial = join(folder, 'parcial');
        try {
            if (await completedCompany(folder, templateHash)) continue;
            const previous = await completedCompany(partial, templateHash);
            if (previous) {
                if (company.expedienteParcial?.estado !== 'publicado') company.expedienteParcial = previous.resultado;
                continue;
            }
            const archives = await previousRuns(ruc);
            const tracker = {};
            const sha256 = await reuseOriginal(folder, archives, ruc, signal, tracker);
            if (!sha256) {
                company.expedienteParcial = { estado: 'pendiente_de_ficha' };
                continue;
            }
            const original = join(folder, 'ficha-ruc.pdf');
            let data = extractCertifiedFicha(await readFichaPdf(original, signal), { parcial: true });
            if (data.empresa.ruc.valor !== ruc) throw new LabError('La extracción del PDF no coincide con el RUC autorizado.');
            const queries = await storedQueries(folder, archives, ruc, sha256, data);
            data = applyTRegistroConsultations(data, queries);
            const payload = prepareBeneficiario(data);
            await copyOriginal(original, join(partial, 'ficha-ruc.pdf'), ruc, sha256, signal);
            await saveJson(join(partial, 't-registro-consultas.json'), { fichaSha256: sha256, consultas: queries });
            await atomic(join(partial, 'beneficiario-final.xlsx'), temporary => writeBeneficiarioExcel(template, temporary, payload, signal));
            await writeBeneficiarioReports(partial, data, payload, sha256, [{
                fuente: 'T-Registro', estado: 'consulta_pendiente',
                detalle: 'Consultas archivadas conciliadas por documento, nacimiento y nombre: ' + queries.length + ' de ' + payload.filas.length
                    + '. La consulta complementaria y el reporte original quedan pendientes donde falta evidencia.',
            }, ...complementarySources.slice(1)]);
            const result = { estado: 'preparado', ficha: tracker.ficha, socios: payload.filas.length,
                representantes: payload.representantes.length, consultasTRegistro: queries.length,
                tRegistro: 'pendiente', declaraciones: 'pendientes' };
            await markCompany(partial, templateHash, result, signal);
            company.expedienteParcial = result;
        } catch (error) {
            signal.throwIfAborted();
            company.expedienteParcial = { estado: 'error_local', error: error instanceof LabError ? error.message
                : 'No se pudo preparar el expediente con los archivos locales.' };
        } finally {
            await saveJson(progressFile, summary);
        }
    }
    return summary;
}

export async function executePilot({ rucs, output, templateHash, minutes, collect, indexSummary, pilot = true, lockHeld = false,
    maxNew, eligible = () => true, afterCompany }) {
    const execute = async () => {
        const controller = new AbortController();
        const stopTime = new LabError('Se alcanzó el límite de ejecución.');
        const stopSignal = () => controller.abort(new LabError('El operador interrumpió la ejecución.'));
        const { signal } = controller;
        const timer = setTimeout(() => controller.abort(stopTime), minutes * 60_000);
        process.on('SIGINT', stopSignal);
        const started = performance.now();
        const companies = rucs.map((ruc, i) => ({ orden: i + 1, carpeta: companyKey(ruc), estado: 'pendiente' }));
        const summary = { ...indexSummary, limiteMinutos: minutes, estado: 'en_curso', empresas: companies };
        let processed = 0;
        let pending = false;
        const checkpoint = async () => {
            if (maxNew !== undefined) summary.procesadasEnEstaEjecucion = processed;
            summary.segundosEjecucion = Math.round((performance.now() - started) / 1000);
            await saveJson(join(output, 'progreso.json'), summary);
        };
        let current;
        let since;
        try {
            await mkdir(output, { recursive: true });
            const previous = await optionalJson(join(output, 'progreso.json'));
            const previousStates = new Map((previous?.empresas ?? []).map(company => [company.carpeta, company]));
            for (const company of companies) {
                const saved = previousStates.get(company.carpeta);
                if (saved) {
                    company.segundosIntentosPrevios = (saved.segundosIntentosPrevios ?? 0) + (saved.segundosUltimoIntento ?? 0);
                    if (saved.error) company.error = saved.error;
                    if (saved.codigoError) company.codigoError = saved.codigoError;
                    if (saved.expedienteParcial) company.expedienteParcial = saved.expedienteParcial;
                    if (maxNew !== undefined && ['en_curso', 'interrumpida'].includes(saved.estado)) {
                        company.estado = 'interrumpida';
                        company.error ??= 'La ejecución anterior se interrumpió antes de guardar el expediente.';
                    }
                }
                company.segundosIntentosPrevios ??= 0;
            }
            await checkpoint();
            for (const [i, company] of companies.entries()) {
                signal.throwIfAborted();
                const folder = join(output, company.carpeta);
                const done = await completedCompany(folder, templateHash);
                if (done) {
                    Object.assign(company, done.resultado, { estado: 'completada_en_ejecucion_anterior' });
                } else {
                    if (!eligible(rucs[i])) {
                        company.estado = 'pendiente_de_credencial';
                        continue;
                    }
                    if (maxNew !== undefined && processed >= maxNew) {
                        pending = true;
                        continue;
                    }
                    current = company;
                    since = performance.now();
                    if (maxNew !== undefined) {
                        company.estado = 'en_curso';
                        await checkpoint();
                    }
                    await mkdir(folder, { recursive: true });
                    await collect(folder, rucs[i], signal, company);
                    company.estado = 'completada';
                    delete company.error;
                    delete company.codigoError;
                    company.segundos = Math.round((performance.now() - since) / 100) / 10;
                    await markCompany(folder, templateHash, company, signal);
                    current = null;
                    processed++;
                    await checkpoint();
                    await afterCompany?.(folder, rucs[i], company);
                    continue;
                }
            }
            summary.estado = pending ? 'lote_limitado' : companies.some(company => company.estado === 'pendiente_de_credencial')
                ? 'pendiente_de_credenciales' : 'completado';
            if (pilot) {
                const samples = companies.map(company => company.segundos);
                summary.estimacion = {
                    empresas: indexSummary?.rucUnicosIndice ?? 140,
                    promedioSegundos: samples.reduce((total, seconds) => total + seconds, 0) / samples.length,
                    minimoObservadoSegundos: Math.min(...samples),
                    maximoObservadoSegundos: Math.max(...samples),
                    referencias: 'Tiempos de los intentos completados, incluida reapertura SOL. El rango observado no es un intervalo estadístico.',
                    fichasDescargadas: companies.filter(company => company.ficha === 'descargada').length,
                    fichasReutilizadas: companies.filter(company => ['archivada', 'reanudada'].includes(company.ficha)).length,
                };
                const total = summary.estimacion.empresas;
                summary.estimacion.horasCentrales = summary.estimacion.promedioSegundos * total / 3600;
                summary.estimacion.horasRangoObservado = [Math.min(...samples), Math.max(...samples)].map(seconds => seconds * total / 3600);
            }
        } catch (error) {
            const reason = signal.aborted ? signal.reason : error;
            summary.estado = 'detenido';
            summary.motivo = reason instanceof LabError ? reason.message : 'Fallo local en una etapa del piloto.';
            if (current) {
                current.estado = 'interrumpida';
                current.error = summary.motivo;
                if (typeof reason.code === 'string' && reason instanceof LabError) current.codigoError = reason.code;
                else delete current.codigoError;
                current.segundosUltimoIntento = Math.round((performance.now() - since) / 100) / 10;
            }
            if (reason instanceof LabError) throw reason;
            throw new LabError(summary.motivo);
        } finally {
            clearTimeout(timer);
            process.off('SIGINT', stopSignal);
            await checkpoint();
        }
        return summary;
    };
    return lockHeld ? execute() : runExclusive(execute);
}

function parseOptions(args, allowed) {
    const options = new Map();
    for (let i = 0; i < args.length; i += 2) {
        const [flag, value] = args.slice(i, i + 2);
        if (!allowed.includes(flag) || !value || value.startsWith('--') || options.has(flag)) {
            throw new LabError('Opciones inválidas. Ejecuta --help.');
        }
        options.set(flag, value);
    }
    return options;
}

export async function checkBackend(args) {
    const options = parseOptions(args, ['--backend', '--aprobacion']);
    if (!options.has('--backend')) throw new LabError('Indica la ruta del backend con --backend.');
    let rucs = [];
    if (options.has('--aprobacion')) {
        const index = await optionalJson(join(root, 'indice_sol.json'));
        const approval = await optionalJson(resolve(options.get('--aprobacion')));
        ({ rucs } = resolvePilotCompanies(index, approval));
    }
    return verifyCredentialStorage(resolve(options.get('--backend')), rucs);
}

const runFolder = (kind, rucs, template, sample) =>
    join(root, 'outputs', kind + '-' + hash(JSON.stringify([rucs, template, sample])).slice(0, 16));

function requireApprovedExcel(approval, templateHash, sampleHash) {
    if (approval?.excel?.aprobado !== true || typeof approval.excel.referencia !== 'string' || !approval.excel.referencia.trim()
        || approval.excel.plantillaSha256 !== templateHash || approval.excel.muestraSha256 !== sampleHash) {
        throw new LabError('La aprobación del contador debe corresponder al Excel de referencia y a la plantilla exactos.');
    }
}

export function operationCompanies(index, config) {
    const plan = resolveCompanies(index, config, false);
    const pilots = Array.isArray(config.piloto) && config.piloto.map(ruc => config.empresas.find(company => company.ruc === ruc));
    const { rucs: pilotRucs } = resolvePilotCompanies(index, { empresas: pilots });
    return { ...plan, pilotRucs };
}

function individualCompany(index, config, ruc) {
    const companies = Array.isArray(config.empresas) ? config.empresas.filter(company => company?.ruc === ruc) : [];
    if (!rucPattern.test(ruc) || companies.length !== 1 || companies[0].autorizada !== true
        || typeof companies[0].referencia !== 'string' || !companies[0].referencia.trim()) {
        throw new LabError('El RUC seleccionado requiere una autorización documentada y única en la configuración operativa.');
    }
    return resolveCompanies(index, { empresas: companies }, false);
}

async function individualArchives(ruc) {
    const outputs = join(root, 'outputs');
    const entries = await readdir(outputs, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    return entries.filter(entry => entry.isDirectory() && /^(?:piloto|lote|validacion-integral|produccion)-/.test(entry.name))
        .flatMap(entry => {
            const company = join(outputs, entry.name, companyKey(ruc));
            return [company, join(company, 'parcial')];
        });
}

async function projectRows(index, rucs, pilotRucs, coverage, destinations, templateHash, output) {
    const authorized = new Set(rucs);
    const pilots = new Set(pilotRucs);
    const states = new Map();
    const progressFiles = new Map();
    const updated = new Set();
    for (const destination of destinations) {
        const path = join(destination, 'progreso.json');
        const progress = await optionalJson(path);
        if (progress) progressFiles.set(path, progress);
        for (const item of progress?.empresas ?? []) states.set(item.carpeta, { item, path });
    }
    const rows = [];
    for (const ruc of new Set(index.empresas.map(item => item.ruc))) {
        const key = companyKey(ruc);
        const stored = coverage?.filter(record => record.ruc === ruc) ?? [];
        const active = stored.filter(record => record.activo === true).length;
        const previous = states.get(key)?.item;
        const row = { ruc, credencial: !coverage ? 'Sin consultar' : active === 1 ? 'Activa' : active > 1 ? 'Varias activas'
            : stored.length ? 'Sin credencial activa' : 'Sin registro' };
        const permitted = authorized.has(ruc);
        row.estado = !permitted ? 'Autorización pendiente' : coverage && active !== 1 ? 'Credencial pendiente'
            : pilots.has(ruc) ? 'Pendiente de piloto' : 'Pendiente de lote';
        if (permitted) {
            try {
                for (const destination of destinations) {
                    const source = join(destination, key);
                    const done = await completedCompany(source, templateHash);
                    if (!done) continue;
                    Object.assign(row, await publishExpediente(output, ruc, source), {
                        estado: 'Expediente con pendientes', segundos: done.resultado?.segundos,
                    });
                    break;
                }
                if (!row.excel) {
                    for (const destination of destinations) {
                        const partial = join(destination, key, 'parcial');
                        const done = await completedCompany(partial, templateHash);
                        if (!done) continue;
                        Object.assign(row, await publishExpediente(output, ruc, partial, { partial: true }), { estado: 'Expediente parcial publicado' });
                        const path = join(destination, 'progreso.json');
                        const record = progressFiles.get(path)?.empresas.find(item => item.carpeta === key);
                        if (record && record.expedienteParcial?.estado !== 'publicado') {
                            record.expedienteParcial = { ...done.resultado, estado: 'publicado', entrega: row.carpeta };
                            updated.add(path);
                        }
                        break;
                    }
                }
            } catch (error) {
                row.estado = 'Error en expediente';
                row.error = error instanceof LabError ? error.message : 'No se pudo publicar el expediente local.';
            }
            if (previous?.estado === 'interrumpida' && !row.error) {
                if (!row.excel) row.estado = 'Interrumpida';
                row.segundosUltimoIntento = previous.segundosUltimoIntento;
                row.error = previous.error;
            }
            if (previous?.expedienteParcial?.estado === 'error_local' && !row.excel && !row.error) {
                row.estado = 'Error en expediente parcial';
                row.error = previous.expedienteParcial.error;
            }
            if (!coverage && previous?.expedienteParcial?.estado === 'pendiente_de_ficha' && !row.excel && !row.error) {
                row.estado = 'Ficha RUC pendiente';
            }
        }
        rows.push(row);
    }
    for (const path of updated) await saveJson(path, progressFiles.get(path));
    return rows;
}

async function runProduction({ backend, coverage, index, rucs, output, template, templateHash, minutes, batchSize, reduced }) {
    const active = ruc => coverage.filter(row => row.ruc === ruc && row.activo === true).length === 1;
    const state = join(root, 'outputs', 'produccion-' + templateHash.slice(0, 16));
    const delivery = join(output, 'Produccion');
    const cap = reduced ? 1 : batchSize;
    const outputs = join(root, 'outputs');
    const previous = (await readdir(outputs, { withFileTypes: true })).filter(item => item.isDirectory()
        && /^(?:piloto|lote|validacion-integral)-/.test(item.name)).map(item => join(outputs, item.name));
    const rows = await projectRows(index, rucs, [], coverage, [state], templateHash, delivery);
    const byRuc = new Map(rows.map(row => [row.ruc, row]));
    await writeProjectControl(delivery, rows);
    let result;
    try {
        result = await executePilot({ rucs, output: state, templateHash, minutes, maxNew: cap, eligible: active, pilot: false,
            lockHeld: true, indexSummary: { rucUnicosIndice: rows.length, tamanoLote: batchSize, validacionReducida: reduced },
            collect: async (folder, ruc, signal, tracker) => {
                const extraArchives = previous.flatMap(path => {
                    const company = join(path, companyKey(ruc));
                    return [company, join(company, 'parcial')];
                });
                const options = { extraArchives, extraOriginals: extraArchives.map(path => join(path, 'ficha-ruc.pdf')),
                    archiveOnlyTRegistro: true };
                if (await reuseOriginal(folder, await previousRuns(ruc), ruc, signal, tracker, options)) {
                    const origin = tracker.ficha;
                    await collectCompany(folder, ruc, template, null, signal, tracker, options);
                    tracker.ficha = origin;
                    return;
                }
                await verifyCredentialStorage(backend, [ruc], signal);
                signal.throwIfAborted();
                await withPilotSol(backend, ruc, signal,
                    sol => collectCompany(folder, ruc, template, sol, signal, tracker, options), { deferFicha: true });
            },
            afterCompany: async (folder, ruc, company) => {
                const published = await publishExpediente(delivery, ruc, folder);
                Object.assign(byRuc.get(ruc), published, { estado: 'Expediente con pendientes', segundos: company.segundos });
                delete byRuc.get(ruc).error;
                delete byRuc.get(ruc).segundosUltimoIntento;
                await writeProjectControl(delivery, rows);
            },
        });
    } catch (error) {
        try {
            await writeProjectControl(delivery, await projectRows(index, rucs, [], coverage, [state], templateHash, delivery));
        } catch {
            console.error('No se actualizó el control. El progreso interno quedó guardado.');
        }
        throw error;
    }
    const control = await writeProjectControl(delivery, rows);
    const pendientesDePublicacion = rows.filter(row => row.estado === 'Error en expediente').length;
    return { estado: pendientesDePublicacion ? 'pendiente_de_publicacion' : result.estado,
        control, progreso: join(state, 'progreso.json'), limiteEmpresas: cap,
        procesadas: result.procesadasEnEstaEjecucion, expedientesPublicados: rows.filter(row => row.excel).length,
        pendientesAutorizadasConCredencial: result.empresas.filter((row, i) => ['pendiente', 'interrumpida'].includes(row.estado) && active(rucs[i])).length,
        pendientesDePublicacion,
        pendientesDeCredencial: result.empresas.filter(row => row.estado === 'pendiente_de_credencial').length,
        pendientesDeAutorizacion: rows.filter(row => row.estado === 'Autorización pendiente').length };
}

export async function runOperation(args, controlOnly = false) {
    const modes = args.filter(arg => ['--validar-ficha', '--estado-civil', '--publicar-parcial', '--validar-integral', '--comparar-acceso', '--inspeccionar-ficha', '--produccion'].includes(arg));
    if (modes.length > 1 || (controlOnly && modes.length)) throw new LabError('Opciones de operación incompatibles.');
    const [mode] = modes;
    const reduced = args.filter(arg => arg === '--validar-reducido').length;
    if (reduced > 1 || (reduced && mode !== '--produccion')) throw new LabError('--validar-reducido requiere --produccion.');
    const assistedWindows = args.filter(arg => arg === '--avisos-manuales').length;
    if (assistedWindows > 1 || (assistedWindows && mode !== '--validar-ficha')) throw new LabError('--avisos-manuales requiere --validar-ficha.');
    const allowed = mode === '--produccion' ? ['--config', '--tamano-lote', '--minutos']
        : ['--validar-integral', '--validar-ficha', '--estado-civil'].includes(mode) ? ['--config', '--ruc'] : ['--config'];
    const options = parseOptions(args.filter(arg => arg !== mode && arg !== '--validar-reducido' && arg !== '--avisos-manuales'), allowed);
    const defaultPath = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'SUNAT-Documentos', 'operacion-sol.json');
    const configPath = options.get('--config') ?? defaultPath;
    if (!configPath) throw new LabError('Indica la configuración local con --config.');
    const file = resolve(configPath);
    const config = await optionalJson(file);
    if (!config) throw new LabError('Falta operacion-sol.json. Configura las autorizaciones y la aprobación contable una sola vez.');
    const { backend: backendPath, plantilla, muestra, salida } = config;
    if ([backendPath, plantilla, muestra, salida].some(value => typeof value !== 'string' || !value.trim())) {
        throw new LabError('La configuración requiere backend, plantilla, muestra y carpeta de salida.');
    }
    const backend = resolve(dirname(file), backendPath);
    const template = resolve(dirname(file), plantilla);
    const sample = resolve(dirname(file), muestra);
    const output = resolve(dirname(file), salida);
    const minutes = parsePilotMinutes(options.get('--minutos') ?? config.minutos);
    const index = await optionalJson(join(root, 'indice_sol.json'));
    const individualRuc = ['--validar-ficha', '--estado-civil'].includes(mode) ? options.get('--ruc') : undefined;
    const { rucs, pilotRucs = [], unique, duplicates } = individualRuc ? individualCompany(index, config, individualRuc)
        : mode === '--produccion' ? resolveCompanies(index, config, false) : operationCompanies(index, config);
    await checkTemplate(template);
    await checkTemplate(sample);
    const [templateHash, sampleHash] = await Promise.all([digest(template), digest(sample)]);
    requireApprovedExcel(config, templateHash, sampleHash);
    const pilotOutput = runFolder('piloto', pilotRucs, templateHash, sampleHash);
    const batchOutput = runFolder('lote', rucs, templateHash, sampleHash);
    const destinations = [pilotOutput, batchOutput];
    return runExclusive(async () => {
        if (mode === '--produccion') {
            const batchSize = parseProductionBatchSize(options.get('--tamano-lote') ?? config.tamanoLote);
            await checkPdfTools();
            const coverage = await readCredentialCoverage(backend, [...new Set(index.empresas.map(item => item.ruc))]);
            return runProduction({ backend, coverage, index, rucs, output, template, templateHash, minutes, batchSize, reduced: Boolean(reduced) });
        }
        const localPilot = { rucs: pilotRucs, output: pilotOutput, template, templateHash };
        if (mode === '--publicar-parcial') {
            await checkPdfTools();
            await prepareLocalPilot(localPilot);
            const rows = await projectRows(index, rucs, pilotRucs, null, [pilotOutput], templateHash, output);
            const control = await writeProjectControl(output, rows);
            const publicados = rows.filter(row => row.estado === 'Expediente parcial publicado');
            return { control, estado: publicados.length ? 'parciales_publicados' : 'sin_parciales_publicados',
                expedientes: publicados.map(row => join(output, row.carpeta)) };
        }
        if (mode === '--validar-integral' || mode === '--comparar-acceso' || mode === '--inspeccionar-ficha') {
            const current = await optionalJson(join(pilotOutput, 'progreso.json'));
            const interrupted = current?.empresas.find(company => company.estado === 'interrumpida');
            const selected = options.get('--ruc');
            if (selected && !pilotRucs.includes(selected)) throw new LabError('El RUC debe estar autorizado en el piloto.');
            const order = selected ? pilotRucs.indexOf(selected) + 1 : interrupted?.orden ?? 1;
            const ruc = pilotRucs[order - 1];
            if (!ruc || (!selected && interrupted && interrupted.carpeta !== companyKey(ruc))) {
                throw new LabError('El punto de reanudación no identifica una empresa autorizada del piloto.');
            }
            if (mode !== '--inspeccionar-ficha') await verifyCredentialStorage(backend, [ruc]);
            if (mode === '--comparar-acceso') {
                const signal = AbortSignal.timeout(220_000);
                return withPilotSol(backend, ruc, signal);
            }
            await checkPdfTools();
            const validation = join(root, 'outputs', 'validacion-integral-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID().slice(0, 8));
            const company = companyKey(ruc);
            const prior = await readdir(join(root, 'outputs'), { withFileTypes: true });
            const originalOptions = { extraOriginals: [join(pilotOutput, company, 'ficha-ruc.pdf'),
                ...prior.filter(item => item.isDirectory() && item.name.startsWith('validacion-integral-'))
                    .map(item => join(root, 'outputs', item.name, company, 'ficha-ruc.pdf'))] };
            console.error('[SOL] ' + JSON.stringify({ etapa: 'validacion_integral', empresaPiloto: order, carpeta: basename(validation) }));
            const result = await executePilot({ rucs: [ruc], output: validation, templateHash, minutes: Math.min(minutes, 8),
                pilot: false, lockHeld: true, collect: (folder, expected, signal, tracker) => {
                    const collect = sol => collectCompany(folder, expected, template, sol, signal, tracker);
                    if (mode === '--inspeccionar-ficha') return validateFichaInManualSession(folder, expected, signal, async sol => {
                        await collect(sol);
                        tracker.ficha = 'descargada';
                    });
                    return withPilotSol(backend, expected, signal,
                        sol => collectCompany(folder, expected, template, sol, signal, tracker, originalOptions));
                } });
            const [done] = result.empresas;
            return { estado: 'validacion_integral_generada', empresaPiloto: order, carpeta: join(validation, done.carpeta),
                ficha: done.ficha, socios: done.socios, tRegistro: done.pendienteTRegistro ?? 'consulta_finalizada',
                consultasConciliadas: done.consultasTRegistro };
        }
        if (mode === '--validar-ficha' || mode === '--estado-civil') {
            const ruc = individualRuc ?? pilotRucs[0];
            const folder = join(individualRuc ? join(root, 'outputs', 'individual-sol') : pilotOutput, companyKey(ruc));
            const file = join(folder, 'ficha-ruc.pdf');
            await checkPdfTools();
            const controller = new AbortController();
            const stop = () => controller.abort(new LabError('La validación de una empresa fue interrumpida.'));
            const timer = setTimeout(() => controller.abort(new LabError('La validación alcanzó el límite de ejecución.')),
                Math.min(minutes, 4) * 60_000);
            process.on('SIGINT', stop);
            try {
                const extraArchives = individualRuc ? await individualArchives(ruc) : [];
                if (mode === '--estado-civil') {
                    return await collectCivilStatus(folder, ruc, controller.signal, async run => {
                        await verifyCredentialStorage(backend, [ruc], controller.signal);
                        return withPilotSol(backend, ruc, controller.signal, run);
                    }, extraArchives);
                }
                const tracker = {};
                const archives = [...await previousRuns(ruc, Boolean(individualRuc)), ...extraArchives];
                const reuseOptions = { allowUnindexedArchives: Boolean(individualRuc) };
                const existing = await reuseOriginal(folder, archives, ruc, controller.signal, tracker, reuseOptions);
                if (existing) return { estado: tracker.ficha === 'reanudada' ? 'ficha_existente_verificada' : 'ficha_archivada',
                    archivo: file, sha256: existing, rucCoincide: true };
                if (individualRuc) await verifyCredentialStorage(backend, [ruc], controller.signal);
                else {
                    const coverage = await readCredentialCoverage(backend, [ruc]);
                    if (coverage.filter(record => record.ruc === ruc && record.activo === true).length !== 1) {
                        throw new LabError('La empresa seleccionada del piloto carece de credencial SOL activa y única.');
                    }
                }
                const { sha256 } = await withPilotSol(backend, ruc, controller.signal, sol =>
                    prepareOriginal(folder, archives, ruc, sol, controller.signal, tracker, reuseOptions),
                { deferFicha: Boolean(individualRuc), assistedWindows: Boolean(assistedWindows) });
                return { estado: 'ficha_' + tracker.ficha, archivo: file, sha256, rucCoincide: true };
            } finally {
                clearTimeout(timer);
                process.off('SIGINT', stop);
            }
        }
        const coverage = await readCredentialCoverage(backend, [...new Set(index.empresas.map(item => item.ruc))]);
        const active = ruc => coverage.filter(record => record.ruc === ruc && record.activo === true).length === 1;
        const sinCredencialActivaUnica = rucs.filter(ruc => !active(ruc)).length;
        let result;
        let failure;
        let pilot = false;
        let estado = 'control_actualizado';
        try {
            if (!controlOnly) {
                estado = 'sin_empresas_habilitadas';
                const status = await optionalJson(join(pilotOutput, 'progreso.json'));
                pilot = status?.estado !== 'completado';
                let queue = pilotRucs;
                if (pilot && pilotRucs.some(ruc => !active(ruc))) {
                    throw new LabError('Hay una empresa del piloto sin credencial SOL activa y única.');
                }
                if (!pilot) {
                    for (const ruc of pilotRucs) {
                        if (!await completedCompany(join(pilotOutput, companyKey(ruc)), templateHash)) {
                            throw new LabError('Falta un expediente verificado del piloto.');
                        }
                    }
                    const remaining = rucs.filter(ruc => !pilotRucs.includes(ruc));
                    const approved = config.lote?.autorizado === true && typeof config.lote.referencia === 'string' && config.lote.referencia.trim();
                    if (remaining.length && !approved) throw new LabError('Piloto medido. Falta registrar la autorización de inicio del lote.');
                    queue = remaining.filter(active);
                }
                if (queue.length) {
                    await checkPdfTools();
                    result = await executePilot({
                        rucs: queue, output: pilot ? pilotOutput : batchOutput, templateHash, minutes, pilot, lockHeld: true,
                        indexSummary: { rucUnicosIndice: unique, duplicadosEliminados: duplicates },
                        collect: (folder, ruc, signal, tracker) => withPilotSol(backend, ruc, signal,
                            sol => collectCompany(folder, ruc, template, sol, signal, tracker)),
                    });
                    estado = pilot ? 'piloto_completado' : sinCredencialActivaUnica
                        ? 'lote_ejecutado_con_pendientes_de_acceso' : 'lote_ejecutado';
                }
            }
        } catch (error) {
            failure = error;
            if (pilot && error instanceof SolAccessError) await prepareLocalPilot(localPilot);
        }
        const rows = await projectRows(index, rucs, pilotRucs, coverage, destinations, templateHash, output);
        const control = await writeProjectControl(output, rows);
        if (failure) throw failure;
        return { control, estado, empresasAutorizadas: rucs.length, sinCredencialActivaUnica, piloto: result?.estimacion };
    });
}

export async function runPilot(args, { kind = 'piloto', progress = false } = {}) {
    const pilot = kind === 'piloto';
    const options = parseOptions(args, ['--plantilla', '--aprobacion', '--muestra', '--backend', '--minutos', '--aprobacion-piloto']);
    const required = ['--plantilla', '--muestra', '--aprobacion', ...(progress ? [] : ['--backend']), ...(pilot ? [] : ['--aprobacion-piloto'])];
    if (required.some(flag => !options.has(flag)) || (pilot && options.has('--aprobacion-piloto'))) {
        throw new LabError('Indica la plantilla, Excel de referencia y aprobación. La ejecución requiere backend y el lote requiere la aprobación del piloto.');
    }
    const minutes = parsePilotMinutes(options.get('--minutos'));
    const approval = await optionalJson(resolve(options.get('--aprobacion')));
    const index = await optionalJson(join(root, 'indice_sol.json'));
    const { rucs, unique, duplicates } = resolveCompanies(index, approval, pilot);
    const template = resolve(options.get('--plantilla'));
    const sample = resolve(options.get('--muestra'));
    const [templateHash, sampleHash] = await Promise.all([digest(template), digest(sample)]);
    if (!/\.xlsx$/i.test(basename(sample))) throw new LabError('Indica un Excel de referencia .xlsx.');
    requireApprovedExcel(approval, templateHash, sampleHash);
    const output = runFolder(kind, rucs, templateHash, sampleHash);
    if (progress) return await optionalJson(join(output, 'progreso.json'));
    const backend = resolve(options.get('--backend'));
    let queue = rucs;
    if (!pilot) {
        if (approval.lote?.autorizado !== true || typeof approval.lote.referencia !== 'string' || !approval.lote.referencia.trim()) {
            throw new LabError('El lote posterior requiere una autorización de inicio explícita.');
        }
        const pilotApproval = await optionalJson(resolve(options.get('--aprobacion-piloto')));
        requireApprovedExcel(pilotApproval, templateHash, sampleHash);
        const pilotRucs = resolvePilotCompanies(index, pilotApproval).rucs;
        const prior = runFolder('piloto', pilotRucs, templateHash, sampleHash);
        const status = await optionalJson(join(prior, 'progreso.json'));
        if (status?.estado !== 'completado') throw new LabError('Completa el piloto de tres empresas antes de iniciar el lote posterior.');
        for (const ruc of pilotRucs) {
            if (!await completedCompany(join(prior, companyKey(ruc)), templateHash)) {
                throw new LabError('Falta un expediente verificado del piloto.');
            }
        }
        queue = rucs.filter(ruc => !pilotRucs.includes(ruc));
        if (!queue.length) throw new LabError('Todas las empresas autorizadas para este lote ya se completaron en el piloto.');
    }
    await checkTemplate(template);
    await checkPdfTools();
    await executePilot({
        rucs: queue, output, templateHash, minutes, pilot,
        indexSummary: { rucUnicosIndice: unique, duplicadosEliminados: duplicates, completadasEnPilotoPrevio: rucs.length - queue.length },
        collect: (folder, ruc, signal, tracker) => withPilotSol(backend, ruc, signal,
            sol => collectCompany(folder, ruc, template, sol, signal, tracker)),
    });
    return output;
}
