import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LabError } from './session.mjs';

const exec = promisify(execFile);
export const fichaRucTitle = /\bReporte(?:\s+certificado)?\s+de\s+(?:la\s+)?Ficha\s+RUC\b/i;
const key = text => (text ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toUpperCase();

export async function readFichaTables(frame) {
    return frame.evaluate(() => {
        const normalize = s => s.normalize('NFD').replace(/\p{M}/gu, '').trim().toUpperCase();
        const clean = el => (el.innerText ?? '').replace(/\s+/g, ' ').trim();
        const tables = [...document.querySelectorAll('table')].filter(table => table.checkVisibility({ visibilityProperty: true }));
        const company = [];
        const representatives = [];
        const linked = [];
        for (const table of tables) {
            const rows = [...table.rows].filter(row => ![...row.cells].some(cell => cell.querySelector('table')));
            if (!rows.length) continue;
            const headers = [...rows[0].cells].map(clean);
            const isPeople = headers.some(header => normalize(header) === 'TIPO Y NRO.DOC.');
            if (isPeople && headers.some(header => normalize(header) === 'CARGO')) {
                representatives.push(...rows.slice(1).map(row => [...row.cells].map(clean)));
            } else if (isPeople && table.id === 'tabotrvin' && headers.some(header => normalize(header) === 'VINCULO')) {
                linked.push(...rows.slice(1).map(row => [...row.cells].map(clean)));
            } else {
                for (const row of rows) {
                    const cells = [...row.cells].map(clean);
                    if (cells.length === 3 && cells[1] === ':') company.push([cells[0], cells[2]]);
                }
            }
        }
        const rucs = [...new Set([...document.querySelectorAll('strong')].filter(el => el.checkVisibility({ visibilityProperty: true }))
            .flatMap(el => [...el.innerText.matchAll(/\bRUC\s*:\s*(\d{11})\b/gi)].map(match => match[1])))];
        return { rucs, company, representatives, linked };
    });
}

export function normalizeDate(value) {
    const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value ?? '');
    if (!parts) return null;
    const iso = [parts[3], parts[2], parts[1]].join('-');
    const date = new Date(iso + 'T00:00:00Z');
    return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== iso ? null : iso;
}

export function normalizePhone(value) {
    const source = value?.replace(/[\s().-]/g, '') ?? '';
    return /^\+?\d{6,15}$/.test(source) ? source : null;
}

export function normalizeBusinessMobile(value) {
    const original = value?.trim() ?? '';
    const split = /^(\d{1,3})\s*-\s*(9(?:[\s-]*\d){8})$/.exec(original);
    return {
        numero: normalizePhone(split ? split[2] : original),
        codigoConsignado: split?.[1] ?? null,
    };
}

export function normalizePercentage(value) {
    const text = value?.trim().replace(/\s*%$/, '').replace(',', '.') ?? '';
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
    const percent = Number(text);
    return percent <= 100 ? percent : null;
}

const documentTypes = new Map([
    ['DOC NACIONAL DE IDENTIDAD', ['DNI', /^\d{8}$/]],
    ['DOCUMENTO NACIONAL DE IDENTIDAD', ['DNI', /^\d{8}$/]],
    ['DNI', ['DNI', /^\d{8}$/]],
    ['CARNET DE EXTRANJERIA', ['CE', /^[A-Z0-9]{1,20}$/i]],
    ['CARNE DE EXTRANJERIA', ['CE', /^[A-Z0-9]{1,20}$/i]],
    ['PASAPORTE', ['PASAPORTE', /^[A-Z0-9]{1,20}$/i]],
    ['RUC', ['RUC', /^\d{11}$/]],
]);

export function readDocument(text) {
    const match = /^(.+?)\s*-\s*([A-Z0-9]+)$/i.exec(text);
    if (!match) return null;
    const type = documentTypes.get(key(match[1]));
    return type && type[1].test(match[2]) ? { tipo: type[0], numero: match[2].toUpperCase() } : null;
}

export async function readFichaPdf(file, signal) {
    try {
        const { stdout } = await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], {
            timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true, signal,
        });
        return stdout;
    } catch {
        throw new LabError('No se pudo extraer el texto del PDF de Ficha RUC.');
    }
}

function pdfSection(pdf, start, finish) {
    const offset = pdf.search(start);
    if (offset < 0) return '';
    const section = pdf.slice(offset);
    const end = section.slice(1).search(finish);
    return end < 0 ? section : section.slice(0, end + 1);
}

function field(value, section, label, verified = false) {
    return value === null || value === undefined || value === '' ? null : {
        valor: value,
        fuente: { documento: 'Ficha RUC', soporte: 'HTML', seccion: section, campo: label },
        contrastePdf: verified ? 'coincide' : 'no_confirmado',
    };
}

const businessLabels = {
    razonSocial: ['Apellidos y Nombres o Razón Social', null],
    tipoContribuyente: ['Tipo de Contribuyente', null],
    inicioActividades: ['Fecha de Inicio de Actividades', normalizeDate],
    fechaInscripcionRuc: ['Fecha de Inscripción', normalizeDate],
    estado: ['Estado del Contribuyente', null],
    dependencia: ['Dependencia SUNAT', null],
    nombreComercial: ['Nombre Comercial', null],
    actividadPrincipal: ['Actividad Económica Principal', null],
    telefonoFijo: ['Teléfono Fijo 1', normalizePhone],
    telefonoMovil: ['Teléfono Móvil 1', value => normalizeBusinessMobile(value).numero],
    correo: ['Correo Electrónico 1', null],
};

function meaningful(value) {
    return value && !/^(?:[-–—]+|NO REGISTRA|NO DECLARADO)$/i.test(value) ? value : null;
}

function normalizePeople(rows, section, source, linked, conflicts) {
    const persons = new Map();
    const pdfLines = source.split(/\r?\n/);
    for (const [index, row] of rows.entries()) {
        const [id, name, birth, role, since, residence, portion] = row;
        const document = readDocument(id ?? '');
        if (!document || !meaningful(name) || !meaningful(role)) {
            conflicts.push({ seccion: section, registro: index + 1, motivo: 'Identidad o vínculo incompleto' });
            continue;
        }
        const identity = document.tipo + ':' + document.numero;
        const numberTest = new RegExp('(?:^|[^A-Z0-9])' + document.numero + '(?![A-Z0-9])', 'i');
        const occurrences = pdfLines.flatMap((line, i) => numberTest.test(line) ? [i] : []);
        const blockLines = occurrences.length === 1
            ? pdfLines.slice(Math.max(0, occurrences[0] - 7), occurrences[0] + 2) : [];
        const personBlock = key(blockLines.join(' '));
        const nameWords = key(name).split(' ');
        let wordsFound = 0;
        for (const word of personBlock.split(' ')) {
            if (nameWords[wordsFound] === word) wordsFound++;
        }
        const roleLines = blockLines.filter(line => (' ' + key(line) + ' ').includes(' ' + key(role) + ' '));
        const identityInPdf = wordsFound === nameWords.length && roleLines.length === 1;
        const matchText = value => identityInPdf && Boolean(value) && personBlock.includes(key(value));
        const candidate = {
            documento: field(document, section, 'Tipo y Nro.Doc.', identityInPdf),
            nombre: field(name, section, 'Apellidos y Nombres', identityInPdf),
            fechaNacimiento: field(normalizeDate(birth), section, 'Fecha de Nacimiento', matchText(birth)),
            relacion: field(role, section, linked ? 'Vínculo' : 'Cargo', matchText(role)),
            fechaDesde: field(normalizeDate(since), section, 'Fecha Desde', matchText(since)),
        };
        if (linked) {
            candidate.residenciaDeclarada = field(meaningful(residence), section, 'Residencia', matchText(residence));
            const percentage = normalizePercentage(portion);
            const sameLine = roleLines.length === 1 ? roleLines[0] : '';
            const trailing = /(?:\s{2,})(\d+(?:[.,]\d+)?)[ \t]*%?[ \t]*$/.exec(sameLine);
            candidate.participacion = field(percentage, section, 'Porcentaje',
                identityInPdf && trailing !== null && normalizePercentage(trailing[1]) === percentage);
        }
        if (persons.has(identity) && JSON.stringify(persons.get(identity)) !== JSON.stringify(candidate)) {
            conflicts.push({ seccion: section, registro: index + 1, motivo: 'Datos incompatibles para el mismo documento' });
            persons.set(identity, null);
        } else if (!persons.has(identity)) {
            persons.set(identity, candidate);
        }
    }
    return [...persons.values()].filter(Boolean);
}

export function reconcileFicha(snapshot, pdf) {
    const ruc = snapshot.rucs.length === 1 ? snapshot.rucs[0] : '';
    const header = pdf.split(/informaci[oó]n\s+general\s+del\s+contribuyente/i)[0];
    if (!/^\d{11}$/.test(ruc) || !(header.match(/(?<!\d)\d{11}(?!\d)/g) ?? []).includes(ruc)) {
        throw new LabError('El RUC del HTML y el encabezado del PDF no coinciden.');
    }
    const companyPdf = key(pdf.split(/Representantes\s+Legales/i)[0]);
    const data = new Map(snapshot.company.map(([label, value]) => [key(label), meaningful(value)]));
    const empresa = { ruc: field(ruc, 'Encabezado', 'RUC', true) };
    for (const [name, [label, normalize]] of Object.entries(businessLabels)) {
        const value = data.get(key(label)) ?? null;
        empresa[name] = field(value && normalize ? normalize(value) : value, 'Datos del contribuyente', label,
            Boolean(value && companyPdf.includes(key(value))));
    }
    if (empresa.telefonoMovil) {
        const mobileLabel = businessLabels.telefonoMovil[0];
        const input = snapshot.company.find(([label]) => key(label) === key(mobileLabel))?.[1];
        empresa.telefonoMovil.codigoConsignado = normalizeBusinessMobile(input).codigoConsignado;
    }
    if (!empresa.razonSocial || empresa.razonSocial.contrastePdf !== 'coincide') {
        throw new LabError('La razón social no se pudo conciliar entre el HTML y el PDF.');
    }
    const incidencias = [];
    const representantes = normalizePeople(snapshot.representatives, 'Representantes Legales',
        pdfSection(pdf, /Representantes\s+Legales/i, /Otras\s+Personas\s+Vinculadas/i), false, incidencias);
    const vinculados = normalizePeople(snapshot.linked, 'Otras Personas Vinculadas',
        pdfSection(pdf, /Otras\s+Personas\s+Vinculadas/i, /Establecimientos\s+Anexos/i), true, incidencias);
    return { empresa, representantes, vinculados, incidencias };
}
