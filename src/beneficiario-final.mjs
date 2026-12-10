import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePhone, readFichaPdf, reconcileFicha } from './beneficiario-data.mjs';
import { extractCertifiedFicha, extractCertifiedPeople, extractLegalRepresentatives, extractRegistration } from './beneficiario-pdf.mjs';
import { validateFichaRuc } from './download.mjs';
import { LabError } from './session.mjs';

const writer = fileURLToPath(new URL('./write-beneficiario.py', import.meta.url));
const recognizedSocio = /^(?:SOCIO(?: ACCIONISTA)?|ACCIONISTA|SOCIA)$/i;
const columnLabels = {
    A: 'Correlativo', B: 'Tipo de documento', C: 'Número de documento', D: 'Nombres y apellidos',
    E: 'Fecha de nacimiento', F: 'Nacionalidad', G: 'Domicilio personal', H: 'Relación con la empresa',
    I: 'Teléfono personal', J: 'Correo electrónico personal', K: 'Estado civil', L: 'DNI del cónyuge',
    M: 'Régimen patrimonial', N: 'Tipo de valor', O: 'Número de valores', P: 'Participación',
    Q: 'Valor unitario nominal', R: 'Tipo de acciones', S: 'Fecha de inscripción en RR. PP.',
    T: 'Número de partida registral', V: 'Fecha de inicio de actividades', W: 'Correo de la empresa',
    X: 'Teléfono móvil de la empresa', Y: 'DNI del representante legal', Z: 'Nombre del representante legal',
    AA: 'Información de otras personas vinculadas',
};

const identificationFields = {
    nacionalidad: ['Nacionalidad', 'widget_selNacionalidad'],
    domicilio: ['Primera dirección', 'tdDireccion1'],
    telefono: ['Teléfono (código y número)', 'txtTelefono'],
    correo: ['Correo electrónico', 'txtCorreo'],
    estadoCivil: ['Estado Civil', 'tdEstadoCivil'],
};

const comparableName = value => (value ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toUpperCase();

export function applyTRegistroConsultations(data, consultations) {
    const updated = structuredClone(data);
    const consulted = new Set();
    for (const consultation of consultations) {
        const matches = updated.vinculados.filter(person => recognizedSocio.test(person.relacion.valor)
            && person.documento.valor.tipo === 'DNI' && person.documento.valor.numero === consultation.documento
            && person.fechaNacimiento?.valor === consultation.fechaNacimiento
            && comparableName(person.nombre.valor) === comparableName(consultation.nombre));
        if (matches.length !== 1) throw new LabError('Una respuesta de T-Registro no coincide con un único socio del piloto.');
        const [person] = matches;
        if (consulted.has(person)) throw new LabError('Hay más de una consulta de T-Registro para el mismo socio.');
        consulted.add(person);
        const registroIndividual = consultation.via === 'registro_individual';
        const details = {};
        for (const [name, [label, selector]] of Object.entries(identificationFields)) {
            const raw = typeof consultation.campos?.[name] === 'string' ? consultation.campos[name].trim() : '';
            if (!raw || /^(?:[-—]+|seleccione.*|no (?:registra|informado|disponible))$/i.test(raw)) continue;
            const value = name === 'telefono' ? normalizePhone(raw)
                : name === 'correo' ? (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : null) : raw;
            if (value) details[name] = {
                valor: value,
                fuente: {
                    documento: 'T-Registro (SUNAT SOL)', soporte: 'Consulta de identificación',
                    seccion: registroIndividual ? 'Registro individual / Datos de Identificación' : 'Búsqueda de Persona',
                    campo: label, selector: '#' + (registroIndividual && name === 'nacionalidad' ? 'selNacionalidad' : selector),
                },
                contrastePdf: 'fuente_complementaria',
            };
        }
        person.datosTRegistro = details;
        person.verificacionTRegistro = {
            via: registroIndividual ? 'registro_individual'
                : consultation.via === 'busqueda_persona' ? 'busqueda_persona' : 'busqueda_persona_archivada',
            correoPersonalConfirmado: consultation.correoPersonalConfirmado === true,
            registroHistoricoSinCoincidencia: consultation.registroHistoricoSinCoincidencia === true,
            segundaDireccion: consultation.segundaDireccion ?? { estado: 'no_verificada' },
        };
    }
    return updated;
}

export function prepareBeneficiario(data) {
    const representative = data.representantes.length === 1 ? data.representantes[0] : null;
    const socios = data.vinculados.filter(person => recognizedSocio.test(person.relacion.valor));
    const pendientes = [];
    const filas = socios.map((socio, i) => {
        const verificacion = socio.verificacionTRegistro;
        const correo = socio.datosTRegistro?.correo;
        const desde = socio.fechaDesde?.valor.split('-').reverse().join('/');
        const linked = desde ? {
            ...socio.relacion, valor: socio.relacion.valor + ' desde el ' + desde,
            fuente: { ...socio.relacion.fuente, campo: 'Vínculo y Fecha Desde' },
            contrastePdf: socio.fechaDesde.contrastePdf === 'no_confirmado' ? 'no_confirmado' : socio.relacion.contrastePdf,
        } : null;
        const info = {
            B: socio.documento, C: socio.documento, D: socio.nombre, E: socio.fechaNacimiento,
            F: socio.datosTRegistro?.nacionalidad, G: socio.datosTRegistro?.domicilio,
            H: socio.relacion, I: socio.datosTRegistro?.telefono, J: verificacion?.correoPersonalConfirmado ? correo : null,
            K: socio.datosTRegistro?.estadoCivil, P: socio.participacion,
            S: data.empresa.fechaInscripcionRegistral, T: data.empresa.partidaRegistral,
            V: data.empresa.inicioActividades,
            W: data.empresa.correo, X: data.empresa.telefonoMovil,
            Y: representative?.documento?.valor.tipo === 'DNI' ? representative.documento : null,
            Z: representative?.nombre, AA: linked,
        };
        const row = { A: i + 1 };
        for (const [col, source] of Object.entries(info)) {
            if (!source) continue;
            row[col] = col === 'B' ? source.valor.tipo
                : (col === 'C' || col === 'Y') ? source.valor.numero : source.valor;
        }
        pendientes.push({
            filaExcel: i + 7,
            condicionBeneficiarioFinal: 'pendiente_de_validacion',
            campos: Object.keys(columnLabels).filter(col => row[col] === undefined)
                .map(col => ({ columna: col, campo: columnLabels[col], motivo: col === 'J' && correo
                    ? 'T-Registro muestra un correo de contacto. Falta confirmar que sea personal.'
                    : col === 'K' ? 'Pendiente de verificación en T-Registro.' : 'Sin evidencia asignable a esta fila' })),
            contrastePdfPendiente: Object.keys(info).filter(col => info[col]?.contrastePdf === 'no_confirmado'),
            fuentes: Object.fromEntries(Object.entries(info).filter(([, dato]) => dato).map(([col, dato]) => [col, dato.fuente])),
            verificacionTRegistro: verificacion,
        });
        return row;
    });
    return {
        razonSocial: data.empresa.razonSocial.valor, ruc: data.empresa.ruc.valor,
        filas, pendientes,
        representantes: data.representantes.map(person => ({
            tipo: person.documento.valor.tipo, documento: person.documento.valor.numero,
            nombre: person.nombre.valor, cargo: person.relacion.valor,
            nacimiento: person.fechaNacimiento?.valor, desde: person.fechaDesde?.valor,
            orden: person.ordenRepresentacion?.valor,
            direccion: person.direccion?.valor, ubigeo: person.ubigeo?.valor,
            telefono: person.telefono?.valor, correo: person.correo?.valor,
            fuente: person.documento.fuente.documento + ' / ' + person.documento.fuente.seccion,
        })),
    };
}

export async function writeBeneficiarioExcel(template, target, payload, signal) {
    await new Promise((resolve, reject) => {
        const child = spawn('python', [writer, template, target], {
            windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], signal,
        });
        child.on('error', () => reject(new LabError('Se requiere Python con lxml para preservar la plantilla.')));
        child.stdin.on('error', () => {});
        child.on('exit', code => {
            if (code === 0) resolve();
            else reject(new LabError(code === 2
                ? 'La plantilla no coincide con los 26 campos inspeccionados.'
                : 'No se pudo escribir el Excel conservando su formato y validaciones.'));
        });
        child.stdin.end(JSON.stringify(payload));
    });
}

export async function checkTemplate(template) {
    if (!/\.xlsx$/i.test(template)) throw new LabError('Indica la plantilla original .xlsx.');
    await access(template).catch(() => { throw new LabError('No se encontró la plantilla original. Usa --plantilla con su ruta.'); });
}

export const complementarySources = [
    { fuente: 'T-Registro', estado: 'ruta_de_consulta_observada', detalle: 'Pantalla y descarga documental sin validar. Sin datos incorporados.' },
    { fuente: 'Derechohabientes', estado: 'menu_observado', detalle: 'Consulta por persona pendiente. Sin datos incorporados.' },
    { fuente: 'FV 1605', estado: 'consulta_pendiente', detalle: 'La guía identifica el formulario de registro. La ruta de consulta histórica autorizada queda por verificar.' },
    { fuente: 'FV 3800', estado: 'consulta_publicada_pendiente', detalle: 'La consulta de declaraciones informativas requiere comprobar disponibilidad y permiso.' },
];

async function saveRun(staging, output, data, payload, sha256, sources) {
    await writeBeneficiarioReports(staging, data, payload, sha256, sources);
    const key = createHash('sha256').update(payload.ruc).digest('hex').slice(0, 16);
    const company = join(output, 'empresa-' + key);
    await mkdir(company, { recursive: true });
    const folder = join(company, 'consulta-' + randomUUID());
    await rename(staging, folder);
    return { folder, socios: payload.filas.length };
}

export async function writeBeneficiarioReports(staging, data, payload, sha256, sources) {
    await writeFile(join(staging, 'normalizado.json'), JSON.stringify({
        ...data, fichaRuc: { archivo: 'ficha-ruc.pdf', sha256 }, fuentesComplementarias: sources,
        registrosExcel: payload.pendientes,
    }, null, 2), 'utf8');
    const report = [
        '# Datos pendientes', '',
        'Socios incluidos en revisión: ' + payload.filas.length + '.',
        'La condición de beneficiario final queda pendiente para cada socio.', '',
        ...(payload.representantes.length ? ['Representantes legales documentados en la hoja «Representantes Legales»: '
            + payload.representantes.length + '.', ''] : []),
        '## Observaciones de la plantilla', '',
        '- A3 conserva como texto los once dígitos del RUC del certificado.',
        '- X contiene el número móvil. Si la ficha muestra un código separado, se conserva en el JSON sin tratarlo como prefijo internacional.',
        '- S y T usan las etiquetas registrales de la sección Datos de la Empresa de la Ficha RUC.',
        '- AA describe el vínculo y la fecha desde de la persona de esa misma fila, si constan en Otras Personas Vinculadas.',
        '',
        '## Fuentes complementarias', '',
        ...sources.map(item => '- ' + item.fuente + '. ' + item.detalle),
        '', '## Campos pendientes por fila', '',
        ...(payload.pendientes.length ? payload.pendientes.flatMap(item => [
            '### Fila ' + item.filaExcel, '',
            ...item.campos.map(field => '- ' + field.columna + ' ' + field.campo + '. ' + field.motivo),
            ...(item.verificacionTRegistro?.via === 'registro_individual'
                ? ['', 'DNI y fecha de nacimiento cotejados con la Ficha RUC en el registro activo.'] : []),
            ...(item.verificacionTRegistro?.via === 'busqueda_persona_archivada'
                ? ['', 'DNI y fecha de nacimiento cotejados con la Ficha RUC. Los datos complementarios proceden de la Búsqueda de Persona archivada.'] : []),
            ...(item.verificacionTRegistro?.registroHistoricoSinCoincidencia
                ? ['El socio no figuró en el listado activo. El filtro por DNI del historial no devolvió registros.'] : []),
            ...(item.verificacionTRegistro?.segundaDireccion?.estado === 'sin_valor'
                ? ['El detalle de segunda dirección se abrió con todos los campos de dirección vacíos.'] : []),
            ...(item.verificacionTRegistro?.segundaDireccion?.estado === 'no_verificada'
                ? ['Segunda dirección sin verificar.'] : []),
            ...(Object.entries(item.fuentes).some(([, source]) => source.documento === 'T-Registro (SUNAT SOL)')
                ? ['', 'Columnas respaldadas por T-Registro: ' + Object.entries(item.fuentes)
                    .filter(([, source]) => source.documento === 'T-Registro (SUNAT SOL)').map(([col]) => col).join(', ') + '.'] : []),
            ...(item.contrastePdfPendiente.length ? ['', 'Contraste PDF pendiente en ' + item.contrastePdfPendiente.join(', ') + '.'] : []), '',
        ]) : ['La Ficha RUC extraída no aportó socios identificados con tipo y número de documento.', '']),
        '## Representantes legales', '',
        ...payload.representantes.map((person, i) => {
            const missing = Object.entries({ nacimiento: 'fecha de nacimiento', desde: 'fecha desde', orden: 'orden de representación',
                direccion: 'dirección', ubigeo: 'ubigeo', telefono: 'teléfono', correo: 'correo' })
                .filter(([key]) => !person[key]).map(([, label]) => label);
            return '- Fila ' + (i + 4) + (missing.length ? '. Campos sin valor documentado: ' + missing.join(', ') + '.' : '. Campos documentados completos.');
        }),
        ...(data.incidencias.length ? ['', '## Incidencias de la Ficha RUC', '', ...data.incidencias.map(item =>
            '- ' + item.seccion + (item.registro ? ', registro ' + item.registro : '') + '. ' + item.motivo)] : []),
    ];
    await writeFile(join(staging, 'pendientes.md'), report.join('\n') + '\n', 'utf8');
}

export function reconcileCertifiedRepresentatives(data, pdf, certified = extractLegalRepresentatives(pdf)) {
    const identity = item => item.documento.valor.tipo + ':' + item.documento.valor.numero;
    const seen = new Set();
    data.incidencias.push(...certified.incidencias.filter(item => item.seccion === 'Representantes Legales'));
    data.representantes = certified.representantes.filter((item, index) => {
        const id = identity(item);
        const matches = data.representantes.filter(row => identity(row) === id
            && comparableName(row.nombre.valor) === comparableName(item.nombre.valor)
            && comparableName(row.relacion.valor) === comparableName(item.relacion.valor));
        if (matches.length === 1 && !seen.has(id)) {
            seen.add(id);
            return true;
        }
        data.incidencias.push({ seccion: 'Representantes Legales', registro: index + 1,
            motivo: 'Representante del PDF sin coincidencia individual en la ficha autenticada' });
        return false;
    }).concat(data.representantes.filter(row => !seen.has(identity(row))));
    return data;
}

export function reconcileCertifiedFicha(snapshot, pdf) {
    const data = reconcileFicha(snapshot, pdf);
    const certified = extractCertifiedPeople(pdf, { parcial: true });
    reconcileCertifiedRepresentatives(data, pdf, certified);
    Object.assign(data.empresa, extractRegistration(pdf));
    const identity = person => person.documento.valor.tipo + ':' + person.documento.valor.numero;
    const html = new Map(data.vinculados.map(person => [identity(person), person]));
    for (const issue of certified.incidencias.filter(item => item.seccion === 'Otras Personas Vinculadas')) data.incidencias.push(issue);
    for (const [index, person] of certified.vinculados.entries()) {
        const record = html.get(identity(person));
        if (!record) {
            data.vinculados.push(person);
            data.incidencias.push({ seccion: 'Otras Personas Vinculadas', registro: index + 1,
                motivo: 'Socio documentado en el PDF sin una fila correspondiente en el HTML autenticado' });
            continue;
        }
        if (!recognizedSocio.test(record.relacion.valor) || comparableName(record.nombre.valor) !== comparableName(person.nombre.valor)) {
            data.incidencias.push({ seccion: 'Otras Personas Vinculadas', registro: index + 1,
                motivo: 'El nombre o vínculo del HTML difiere del PDF certificado. Se conserva la evidencia del PDF.' });
        }
        for (const [field, value] of Object.entries(person)) {
            if (value || record[field]?.contrastePdf !== 'coincide') record[field] = value;
        }
    }
    return data;
}

export async function generateFromCertifiedPdf(template, output, originalPdf) {
    const data = extractCertifiedFicha(await readFichaPdf(originalPdf));
    const payload = prepareBeneficiario(data);
    const sha256 = await validateFichaRuc(originalPdf, payload.ruc);
    await mkdir(output, { recursive: true });
    const staging = await mkdtemp(join(output, '.consulta-'));
    try {
        await copyFile(originalPdf, join(staging, 'ficha-ruc.pdf'));
        await writeBeneficiarioExcel(template, join(staging, 'beneficiario-final.xlsx'), payload);
        return await saveRun(staging, output, data, payload, sha256, complementarySources);
    } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    }
}

export async function generatePilotWithTRegistro(template, originalRun, output, evidence) {
    const previous = JSON.parse(await readFile(join(originalRun, 'normalizado.json'), 'utf8'));
    evidence ??= JSON.parse(await readFile(join(originalRun, 't-registro-consultas.json'), 'utf8'));
    if (!evidence.consultas?.length) throw new LabError('No hay consultas de T-Registro corroboradas para aplicar.');
    const originalPdf = join(originalRun, 'ficha-ruc.pdf');
    const sha256 = await validateFichaRuc(originalPdf, previous.empresa.ruc.valor);
    if (sha256 !== previous.fichaRuc?.sha256) throw new LabError('Cambió el archivo certificado de la empresa piloto.');
    const ficha = extractCertifiedFicha(await readFichaPdf(originalPdf));
    const data = applyTRegistroConsultations(ficha, evidence.consultas);
    const payload = prepareBeneficiario(data);
    const activos = evidence.consultas.filter(item => item.via === 'registro_individual').length;
    const sources = [
        {
            fuente: 'T-Registro',
            estado: 'identificacion_verificada',
            detalle: 'Se conciliaron por DNI y fecha de nacimiento ' + evidence.consultas.length + ' de ' + payload.filas.length
                + ' socios. Registro individual activo: ' + activos + '. Búsqueda de Persona archivada: '
                + (evidence.consultas.length - activos) + '.',
        },
        ...complementarySources.slice(1),
    ];
    await mkdir(output, { recursive: true });
    const staging = await mkdtemp(join(output, '.consulta-'));
    try {
        await copyFile(originalPdf, join(staging, 'ficha-ruc.pdf'));
        await writeFile(join(staging, 't-registro-consultas.json'), JSON.stringify(evidence, null, 2), 'utf8');
        await writeBeneficiarioExcel(template, join(staging, 'beneficiario-final.xlsx'), payload);
        return await saveRun(staging, output, data, payload, sha256, sources);
    } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    }
}
