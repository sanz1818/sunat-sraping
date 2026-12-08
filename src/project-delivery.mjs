import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LabError } from './session.mjs';

const writer = fileURLToPath(new URL('./write-control.py', import.meta.url));
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex');

export function expedienteName(ruc, business) {
    if (!/^\d{11}$/.test(ruc) || typeof business !== 'string' || !business.trim()) {
        throw new LabError('El expediente requiere RUC y razón social documentados.');
    }
    const name = business.normalize('NFC').replace(/[<>:"/\\|?*\p{C}]/gu, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 85).replace(/[. ]+$/, '');
    if (!name) throw new LabError('No se pudo formar un nombre de carpeta con la razón social.');
    return ruc + ' - ' + name;
}

async function copyChecked(source, target) {
    const original = await sha(source);
    const existing = await sha(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    const conflict = new LabError('Existe un documento distinto en la carpeta de entrega. Revisa los dos originales.');
    if (existing) {
        if (existing !== original) throw conflict;
        return;
    }
    const staged = target + '.' + randomUUID() + '.tmp';
    try {
        await copyFile(source, staged);
        if (await sha(staged) !== original) throw new LabError('El original local cambió mientras se copiaba.');
        try {
            await link(staged, target);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (await sha(target) !== original) throw conflict;
        }
    } finally {
        await rm(staged, { force: true });
    }
}

export async function publishExpediente(output, ruc, source, { partial = false } = {}) {
    const data = JSON.parse(await readFile(join(source, 'normalizado.json'), 'utf8'));
    if (data.empresa?.ruc?.valor !== ruc || !data.fichaRuc?.sha256
        || await sha(join(source, 'ficha-ruc.pdf')) !== data.fichaRuc.sha256) {
        throw new LabError('El expediente local no coincide con el RUC o con el hash de su Ficha RUC.');
    }
    const razonSocial = data.empresa.razonSocial?.valor;
    const company = expedienteName(ruc, razonSocial);
    const carpeta = partial ? join(company, 'Parcial') : company;
    const folder = join(output, carpeta);
    await mkdir(join(folder, 'T-Registro'), { recursive: true });
    await mkdir(join(folder, 'Declaraciones'), { recursive: true });
    const copies = [
        ['beneficiario-final.xlsx', 'Beneficiario-final.xlsx'],
        ['ficha-ruc.pdf', 'Ficha-RUC.pdf'],
        ['pendientes.md', 'Pendientes.md'],
    ];
    const labor = JSON.parse(await readFile(join(source, 't-registro-consultas.json'), 'utf8'));
    if (labor.fichaSha256 && labor.fichaSha256 !== data.fichaRuc.sha256) {
        throw new LabError('La evidencia de T-Registro no corresponde a la Ficha RUC archivada.');
    }
    const consultasTRegistro = Array.isArray(labor.consultas) ? labor.consultas.length : 0;
    if (consultasTRegistro) copies.push(['t-registro-consultas.json', join('T-Registro', 'Consultas-verificadas.json')]);
    for (const [name, destination] of copies) {
        await copyChecked(join(source, name), join(folder, destination));
    }
    const fields = new Set();
    let pendientes = 0;
    for (const row of data.registrosExcel ?? []) {
        if (row.condicionBeneficiarioFinal === 'pendiente_de_validacion') fields.add('Condición de beneficiario final');
        for (const field of row.campos ?? []) {
            fields.add(field.columna);
            pendientes++;
        }
    }
    return {
        razonSocial, carpeta, excel: 'Generado', fichaRuc: 'Original verificado',
        tRegistro: consultasTRegistro ? consultasTRegistro + ' consultas conciliadas. PDF original pendiente'
            : partial ? 'Consulta y reporte pendientes' : 'Reporte original pendiente',
        declaraciones: 'Pendientes de consulta y descarga', pendientes,
        campos: [...fields].join(', '),
    };
}

export async function writeProjectControl(output, rows) {
    await mkdir(output, { recursive: true });
    const target = join(output, 'Control-general.xlsx');
    const staged = join(output, '.Control-general-' + randomUUID() + '.xlsx');
    try {
        await new Promise((resolve, reject) => {
            const child = spawn('python', [writer, staged], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
            const failure = new LabError('No se pudo generar Control-general.xlsx. Comprueba Python con openpyxl y cierra el Excel si está abierto.');
            const timer = setTimeout(() => child.kill(), 30_000);
            child.stdin.on('error', () => {});
            child.on('error', () => reject(failure));
            child.on('close', code => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(failure);
            });
            child.stdin.end(JSON.stringify(rows));
        });
        await rename(staged, target).catch(() => { throw new LabError('Cierra Control-general.xlsx para actualizarlo. El progreso quedó guardado.'); });
    } finally {
        await rm(staged, { force: true });
    }
    return target;
}
