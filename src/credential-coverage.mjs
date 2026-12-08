import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCredentialCoverage } from './pilot-sol.mjs';
import { LabError } from './session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const validRuc = value => typeof value === 'string' && /^\d{11}$/.test(value);
const hasReference = value => typeof value === 'string' && Boolean(value.trim());

async function readJson(path, optional = false) {
    try {
        return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    } catch (error) {
        if (optional && error.code === 'ENOENT') return null;
        throw new LabError('No se pudo leer el índice o uno de los archivos de autorización.');
    }
}

export function indexCompanies(index) {
    if (!Array.isArray(index?.empresas) || !index.empresas.length || index.empresas.some(entry => !validRuc(entry?.ruc))) {
        throw new LabError('El índice SOL contiene una lista ausente o un RUC inválido.');
    }
    const indexed = new Map();
    for (const entry of index.empresas) {
        const item = indexed.get(entry.ruc) ?? { filasIndice: 0, mencionesOrigen: 0 };
        item.filasIndice++;
        item.mencionesOrigen += Math.max(entry.celdasRuc?.length ?? 0, 1);
        indexed.set(entry.ruc, item);
    }
    return indexed;
}

export function documentedAuthorizations(manifests) {
    const authorized = new Set();
    const withheld = new Set();
    for (const manifest of manifests) {
        if (!Array.isArray(manifest.empresas) || manifest.empresas.some(row => !validRuc(row?.ruc))) {
            throw new LabError('Un archivo de autorizaciones contiene una lista ausente o un RUC inválido.');
        }
        for (const row of manifest.empresas) {
            if (row.autorizada === true && hasReference(row.referencia)) authorized.add(row.ruc);
            else if (row.autorizada === false) withheld.add(row.ruc);
        }
    }
    for (const ruc of withheld) authorized.delete(ruc);
    return authorized;
}

export async function readAuthorizationManifests(explicit) {
    const defaults = process.env.LOCALAPPDATA
        ? ['aprobacion-piloto.json', 'aprobacion-lote.json'].map(file => join(process.env.LOCALAPPDATA, 'SUNAT-Documentos', file)) : [];
    const paths = explicit.length ? explicit : defaults;
    return (await Promise.all([...new Set(paths)].map(path => readJson(path, !explicit.length)))).filter(Boolean);
}

function coverageReport(index, rows, manifests) {
    const indexed = indexCompanies(index);
    const companies = new Map([...indexed].map(([ruc, counts]) => [ruc, {
        ruc, ...counts, credencialesActivas: 0, credencialesInactivas: 0,
    }]));
    for (const row of rows) {
        const company = companies.get(row.ruc);
        if (!company || ![true, false, null].includes(row.activo)) {
            throw new LabError('El almacén devolvió metadatos de credenciales inesperados.');
        }
        company[row.activo === true ? 'credencialesActivas' : 'credencialesInactivas']++;
    }
    const authorized = documentedAuthorizations(manifests);
    const empresas = [...companies.values()].map(company => {
        const totalCredenciales = company.credencialesActivas + company.credencialesInactivas;
        return {
            ...company, totalCredenciales,
            autorizacion: authorized.has(company.ruc) ? 'documentada' : 'pendiente',
        };
    });
    const total = test => empresas.filter(test).length;
    const sum = value => empresas.reduce((result, company) => result + value(company), 0);
    return {
        consultadoEn: new Date().toISOString(),
        autorizacionesConsultadas: manifests.length,
        resumen: {
            rucUnicosIndice: empresas.length,
            filasIndice: index.empresas.length,
            filasDuplicadasIndice: index.empresas.length - empresas.length,
            rucConMencionesRepetidasEnOrigen: total(company => company.mencionesOrigen > 1),
            empresasConCredencialesActivas: total(company => company.credencialesActivas > 0),
            empresasSinCredencialesRegistradas: total(company => company.totalCredenciales === 0),
            empresasSoloConCredencialesInactivas: total(company => company.credencialesActivas === 0 && company.credencialesInactivas > 0),
            empresasConCredencialesInactivas: total(company => company.credencialesInactivas > 0),
            empresasConCredencialesDuplicadas: total(company => company.totalCredenciales > 1),
            empresasConVariasCredencialesActivas: total(company => company.credencialesActivas > 1),
            registrosCredencialesInactivos: sum(company => company.credencialesInactivas),
            registrosCredencialesDuplicados: sum(company => Math.max(0, company.totalCredenciales - 1)),
            empresasPendientesDeAutorizacion: total(company => company.autorizacion === 'pendiente'),
        },
        empresas,
    };
}

export async function runCredentialCoverage(args) {
    let backend;
    const explicit = [];
    for (let i = 0; i < args.length; i += 2) {
        const [flag, value] = args.slice(i, i + 2);
        if (!value || value.startsWith('--')) throw new LabError('Indica una ruta después de cada opción de cobertura.');
        if (flag === '--backend' && !backend) backend = resolve(value);
        else if (flag === '--autorizaciones') explicit.push(resolve(value));
        else throw new LabError('Opciones inválidas para la cobertura de credenciales.');
    }
    if (!backend) throw new LabError('Indica la ruta del backend con --backend.');
    const index = await readJson(join(root, 'indice_sol.json'));
    const rucs = [...indexCompanies(index).keys()];
    const manifests = await readAuthorizationManifests(explicit);
    const metadata = await readCredentialCoverage(backend, rucs);
    const report = coverageReport(index, metadata, manifests);
    const folder = join(root, 'outputs', 'cobertura-sol');
    await mkdir(folder, { recursive: true });
    const target = join(folder, 'cobertura-' + report.consultadoEn.replace(/:/g, '-') + '.json');
    await writeFile(target, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    return target;
}
