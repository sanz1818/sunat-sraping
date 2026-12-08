import { fichaRucTitle, normalizeBusinessMobile, normalizeDate, normalizePercentage, readDocument } from './beneficiario-data.mjs';
import { LabError } from './session.mjs';

const splitColumns = line => line.trim().split(/\s{2,}/);
const normalized = s => s.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
const section = (lines, start, end) => {
    const from = lines.findIndex(line => start.test(normalized(line.trim())));
    if (from < 0) return [];
    const to = lines.findIndex((line, index) => index > from && end.test(normalized(line.trim())));
    return lines.slice(from + 1, to < 0 ? undefined : to);
};

function evidence(value, seccion, campo) {
    return value === null || value === undefined || value === '' ? null : {
        valor: value,
        fuente: { documento: 'Ficha RUC certificada', soporte: 'PDF', seccion, campo },
        contrastePdf: 'fuente_pdf',
    };
}

export function fichaEmissionDate(pdf) {
    const dates = new Set([...pdf.matchAll(/^[\t ]*Fecha:[\t ]*(\d{2}\/\d{2}\/\d{4})[\t ]*\r?\n[\t ]*Hora:[\t ]*\d{2}:\d{2}/gmi)]
        .map(match => normalizeDate(match[1])).filter(Boolean));
    return dates.size === 1 ? [...dates][0] : null;
}

export function extractLegalRepresentatives(pdf) {
    const seccion = 'Representantes Legales';
    const lines = section(pdf.split(/\r?\n|\f/), /^REPRESENTANTES LEGALES$/,
        /^(?:OTRAS PERSONAS VINCULADAS|ESTABLECIMIENTOS ANEXOS)$/);
    const representantes = [];
    const incidencias = [];
    const headers = lines.flatMap((line, i) => /APELLIDOS Y NOMBRES\s+CARGO\s+FECHA DESDE/.test(normalized(line)) ? [i] : []);
    for (const [index, start] of headers.entries()) {
        const header = normalized(lines[start]);
        const nameStart = header.indexOf('APELLIDOS') - 7;
        const roleStart = header.indexOf('CARGO') - 9;
        const untilNext = lines.slice(start + 2, headers[index + 1] === undefined ? undefined : headers[index + 1] - 1);
        const blocks = untilNext.join('\n').split(/\n(?:[ \t]*\n)+/).map(block => block.split('\n'));
        for (const block of blocks.filter(group => group.some(line => line.slice(nameStart, roleStart).trim())
            && group.some(line => /\d{2}\/\d{2}\/\d{4}|\s{2,}-\s{2,}-/.test(line)
                || /DOC\.? NACIONAL|EXTRANJER|PASAPORTE/i.test(line.slice(0, nameStart))))) {
            const contact = block.findIndex(line => /DIRECCION\s+UBIGEO\s+TELEFONO\s+CORREO/.test(normalized(line)));
            const identity = contact < 0 ? block : block.slice(0, contact);
            const doc = block.map(line => line.slice(0, nameStart).trim()).filter(Boolean).join(' ');
            const document = readDocument(doc.replace(/\s+([A-Z0-9]+)$/i, (match, number) =>
                doc.includes('-') ? match : ' - ' + number));
            const chronology = identity.map(line => /\s{2,}(\d{2}\/\d{2}\/\d{4}|[-–—])\s{2,}(\d{2}\/\d{2}\/\d{4}|[-–—])(?:\s{2,}(\d+|[-–—]))?\s*$/
                .exec(line.slice(roleStart))).filter(Boolean);
            const dates = chronology.length === 1 ? chronology[0] : null;
            const birthStart = dates ? roleStart + dates.index : header.indexOf('FECHA DESDE') - 14;
            const column = (rows, from, to) => rows.map(line => line.slice(from, to).trim()).filter(Boolean).join(' ');
            const name = column(identity, nameStart, roleStart);
            const role = column(identity, roleStart, birthStart);
            if (!document || !name || !role || /\d{2}\/\d{2}\//.test(role)) {
                incidencias.push({ seccion, registro: index + 1, motivo: 'Identidad o cargo del representante sin confirmar en el PDF' });
                continue;
            }
            const contacts = contact < 0 ? [] : block.slice(contact + 1);
            const contactLabel = normalized(block[contact] ?? '');
            const ubigeo = contactLabel.indexOf('UBIGEO') - 6;
            const phone = contactLabel.indexOf('TELEFONO') - 4;
            const email = phone + 16;
            const value = (from, to) => {
                const text = column(contacts, from, to);
                return /^[-–—]+$/.test(text) ? '' : text;
            };
            const telephone = value(phone, email);
            const mail = value(email);
            representantes.push({
                documento: evidence(document, seccion, 'Tipo y Número de Documento'),
                nombre: evidence(name, seccion, 'Apellidos y Nombres'),
                relacion: evidence(role, seccion, 'Cargo'),
                fechaNacimiento: evidence(normalizeDate(dates?.[1]), seccion, 'Fecha de Nacimiento'),
                fechaDesde: evidence(normalizeDate(dates?.[2]), seccion, 'Fecha Desde'),
                ordenRepresentacion: evidence(/^\d+$/.test(dates?.[3] ?? '') ? dates[3] : null, seccion, 'Nro. Orden de Representación'),
                direccion: evidence(value(nameStart, ubigeo), seccion, 'Dirección'),
                ubigeo: evidence(value(ubigeo, phone), seccion, 'Ubigeo'),
                telefono: evidence(/\d/.test(telephone) && /^[+\d() -]+$/.test(telephone) ? telephone : null, seccion, 'Teléfono'),
                correo: evidence(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) ? mail : null, seccion, 'Correo'),
            });
        }
    }
    if (lines.some(line => /Cargo/i.test(line)) && !representantes.length && !incidencias.length) {
        incidencias.push({ seccion, registro: 1, motivo: 'La estructura de identificación del representante requiere revisión' });
    }
    return { representantes, incidencias };
}

export function extractRegistration(pdf) {
    const sectionName = 'Datos de la Persona Natural / Datos de la Empresa';
    const lines = pdf.split(/\r?\n|\f/);
    const start = lines.findIndex(line => normalized(line.trim()).replace(/\s+/g, ' ') === normalized(sectionName));
    if (start < 0) return {};
    const scoped = lines.slice(start + 1, start + 12).map(splitColumns);
    const date = scoped.find(row => /^FECHA(?: DE)? INSCRIPCION(?: EN(?: LOS)?)? RR\.?\s*PP\.?$/i
        .test(normalized(row[0] ?? '')))?.[1];
    const folio = scoped.find(row => normalized(row[0] ?? '') === 'NUMERO DE PARTIDA REGISTRAL')?.[1];
    return {
        fechaInscripcionRegistral: evidence(normalizeDate(date), sectionName, 'Fecha Inscripción RR.PP'),
        partidaRegistral: evidence(/^\d{1,20}$/.test(folio ?? '') ? folio : null,
            sectionName, 'Número de Partida Registral'),
    };
}

export function extractCertifiedFicha(pdf, { parcial = false } = {}) {
    const firstPage = pdf.split('\f')[0].split(/\r?\n/);
    const title = firstPage.findIndex(line => fichaRucTitle.test(line));
    const rucIndex = firstPage.findIndex((line, index) => index > title && /^\s*\d{11}\s*$/.test(line));
    if (title < 0 || rucIndex <= title + 1 || rucIndex > title + 5) throw new LabError('No se identificó el encabezado del PDF certificado.');
    const ruc = firstPage[rucIndex].trim();
    const nombre = firstPage.slice(title + 1, rucIndex).map(line => line.trim()).filter(Boolean).join(' ');
    const lookup = label => firstPage.map(splitColumns).find(columns => normalized(columns[0] ?? '') === label)?.[1] ?? null;
    const email = lookup('CORREO ELECTRONICO 1');
    const phone = lookup('TELEFONO MOVIL 1');
    const mobile = normalizeBusinessMobile(phone);
    const company = {
        ruc: evidence(ruc, 'Encabezado', 'RUC'),
        razonSocial: evidence(nombre, 'Encabezado', 'Razón social'),
        inicioActividades: evidence(normalizeDate(lookup('FECHA DE INICIO DE ACTIVIDADES')),
            'Información General del Contribuyente', 'Fecha de Inicio de Actividades'),
        correo: evidence(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? '') ? email : null,
            'Datos del Contribuyente', 'Correo Electrónico 1'),
        telefonoMovil: evidence(mobile.numero,
            'Datos del Contribuyente', 'Teléfono Móvil 1'),
        ...extractRegistration(pdf),
    };
    if (company.telefonoMovil) company.telefonoMovil.codigoConsignado = mobile.codigoConsignado;
    return { empresa: company, ...extractCertifiedPeople(pdf, { parcial }) };
}

export function extractCertifiedPeople(pdf, { parcial = false } = {}) {
    const lines = pdf.split(/\r?\n|\f/);
    const incidencias = [];
    const linkedSection = 'Otras Personas Vinculadas';
    const linked = section(lines, /^OTRAS PERSONAS VINCULADAS$/, /^ESTABLECIMIENTOS ANEXOS$/);
    const headers = linked.flatMap((line, index) => /TIPO Y NRO\.DOC\./.test(normalized(line)) && /VINCULO/.test(normalized(line)) ? [index] : []);
    const candidates = headers.flatMap((header, index) => {
        const block = linked.slice(header + 1, headers[index + 1]);
        const heading = normalized(linked[header]);
        const nameStart = heading.indexOf('APELLIDOS') - 5;
        const roleStart = heading.indexOf('VINCULO');
        const data = block.flatMap((line, i) => {
            const match = /\b(SOCIO(?: ACCIONISTA)?|SOCIA|ACCIONISTA)(?=\s{2,}|\s*$)/i.exec(line);
            return match && Math.abs(match.index - roleStart) <= 3 ? [{ line, i, match }] : [];
        });
        if (!data.length) return [];
        const [{ line, i, match }] = data;
        const dates = /^\s{2,}(\d{2}\/\d{2}\/\d{4}|[-–—])\s{2,}(\d{2}\/\d{2}\/\d{4}|[-–—])(?=\s{2,}|$)/
            .exec(line.slice(match.index + match[0].length));
        const firstNameRow = Math.max(0, i - 1);
        const name = block.slice(firstNameRow, i + 2)
            .map((row, offset) => row.slice(nameStart, firstNameRow + offset === i ? match.index : roleStart - 2).trim())
            .filter(Boolean).join(' ');
        const contact = block.findIndex(row => /DIRECCION\s+UBIGEO\s+TELEFONO\s+CORREO/.test(normalized(row)));
        const docColumnEnd = Math.max(21, nameStart);
        const docBits = block.map(row => row.slice(0, docColumnEnd).trim());
        const docType = /\bDOC\.?\s+NACIONAL\s+DE\s+IDENTIDAD\b/i.test(docBits.join(' '));
        const dnis = docBits.filter(value => /^\d{8}$/.test(value));
        const percentColumn = heading.indexOf('PORCENTAJE');
        const percent = /\s{2,}(\d+(?:[.,]\d+)?)\s*%?\s*$/.exec(line);
        const participation = percentColumn >= 0 && percent && percent.index + percent[0].indexOf(percent[1]) >= percentColumn - 4
            ? normalizePercentage(percent[1]) : null;
        if (data.length !== 1 || nameStart < 0 || !docType || dnis.length !== 1 || !name
            || !/^[\p{L}\p{M} .'’-]+$/u.test(name) || (contact >= 0 && Math.abs(i - contact) <= 1)
            || !dates || !heading.includes('FECHA DESDE')) {
            incidencias.push({ seccion: linkedSection, registro: index + 1, motivo: 'Estructura de socio no reconocida en el PDF' });
            return [];
        }
        return [{
            documento: evidence({ tipo: 'DNI', numero: dnis[0] }, linkedSection, 'Tipo y Nro.Doc.'),
            nombre: evidence(name, linkedSection, 'Apellidos y Nombres'),
            fechaNacimiento: evidence(normalizeDate(dates[1]), linkedSection, 'Fecha de Nacimiento'),
            relacion: evidence(match[1], linkedSection, 'Vínculo'),
            fechaDesde: evidence(normalizeDate(dates[2]), linkedSection, 'Fecha Desde'),
            participacion: evidence(participation, linkedSection, 'Porcentaje'),
        }];
    });
    if (!headers.length || !candidates.length) {
        incidencias.push({ seccion: linkedSection, registro: 0, motivo: 'Tabla de socios pendiente de reconstrucción con evidencia suficiente' });
    }
    if (!parcial && incidencias.length) {
        throw new LabError('No se pudo reconstruir con certeza la tabla de socios del PDF certificado.');
    }
    const counts = new Map();
    for (const { documento: { valor: { numero } } } of candidates) counts.set(numero, (counts.get(numero) ?? 0) + 1);
    const vinculados = candidates.filter((person, index) => {
        if (counts.get(person.documento.valor.numero) === 1) return true;
        if (!parcial) throw new LabError('El PDF no identifica de forma única a todos los socios.');
        incidencias.push({ seccion: linkedSection, registro: index + 1, motivo: 'Documento repetido en bloques de socios. Identidad pendiente.' });
        return false;
    });

    const legal = extractLegalRepresentatives(pdf);
    return { representantes: legal.representantes, vinculados, incidencias: [...incidencias, ...legal.incidencias] };
}
