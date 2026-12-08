import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { indexCompanies } from './credential-coverage.mjs';
import { LabError } from './session.mjs';

const xlsxReader = fileURLToPath(new URL('./read-sol-workbook.py', import.meta.url));
const rucPattern = /^\d{11}$/;
const hash = data => createHash('sha256').update(data).digest('hex');

export async function readWorkbook(path) {
    if (!/\.xlsx$/i.test(path)) throw new LabError('Indica un libro .xlsx local.');
    const source = await open(path, 'r').catch(() => {
        throw new LabError('No se pudo abrir el Excel indicado.');
    });
    let bytes;
    try {
        const { size } = await source.stat();
        if (size > 20 * 1024 * 1024) throw new LabError('El libro supera el tamaño admitido.');
        bytes = await source.readFile();
    } finally {
        await source.close();
    }
    const sha256 = hash(bytes);
    const buffer = await new Promise((resolve, reject) => {
        const child = spawn('python', [xlsxReader], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        const failure = new LabError('No se pudo leer el Excel. Verifica el formato, Python y openpyxl.');
        const chunks = [];
        let size = 0;
        const timeout = setTimeout(() => child.kill(), 30_000);
        child.stdout.on('data', chunk => {
            size += chunk.length;
            if (size <= 20 * 1024 * 1024) chunks.push(chunk);
            else child.kill();
        });
        child.stdin.on('error', () => {});
        child.on('error', () => reject(failure));
        child.on('close', code => {
            clearTimeout(timeout);
            if (code !== 0 || size > 20 * 1024 * 1024) reject(failure);
            else resolve(Buffer.concat(chunks));
            for (const chunk of chunks) chunk.fill(0);
        });
        child.stdin.end(bytes);
    }).finally(() => bytes.fill(0));
    const cells = [];
    try {
        for (let offset = 0; offset < buffer.length;) {
            if (buffer.length - offset < 13) throw new LabError('Lectura incompleta del Excel.');
            const size = buffer.readUInt32BE(offset + 9);
            const end = offset + 13 + size;
            if (end > buffer.length) throw new LabError('Lectura incompleta del Excel.');
            const flag = buffer.readUInt8(offset + 8);
            cells.push({
                sheet: buffer.readUInt16BE(offset), row: buffer.readUInt32BE(offset + 2),
                col: buffer.readUInt16BE(offset + 6), type: flag & 7, hidden: Boolean(flag & 8),
                text: buffer.toString('utf8', offset + 13, end),
            });
            offset = end;
        }
    } finally {
        buffer.fill(0);
    }
    return { cells, sha256 };
}

const cellKey = ({ sheet, row, col }) => sheet + ':' + row + ':' + col;
const location = ({ sheet, row, col }) => ({ hoja: sheet, fila: row, columna: col });

function classify(text) {
    const line = text.trim();
    const ruc = /^(?:R\.?U\.?C\.?|N[ÚU]MERO DE RUC)\s*(?:[:=]\s*)?(\d{11})?$/i.exec(line);
    if (ruc) return { kind: 'ruc', value: ruc[1] };
    if (/^(?:R\.?U\.?C\.?|N[ÚU]MERO DE RUC)\s*[:=]/i.test(line)) return { kind: 'ruc' };
    if (rucPattern.test(line)) return { kind: 'bare', value: line };
    const user = /^(?:USUARIO(?:\s+SOL)?|USUA|USU\.?|USER|CUENTA)\s*[:=]\s*(.*)$/i.exec(line);
    if (user) return { kind: 'user', value: user[1] };
    const password = /^(?:CLAVE(?:\s+SOL)?|CONTRASE[ÑN]A|PASSWORD)\s*[:=]\s*(.*)$/i.exec(line);
    if (password) return { kind: 'password', value: password[1] };
    if (/^(?:USUARIO|USUA|USU\.?|CUENTA)(?:\s|$)/i.test(line)) return { kind: 'user' };
    if (/^(?:CLAVE|CONTRASE[ÑN]A|PASSWORD)(?:\s|$)/i.test(line)) return { kind: 'password' };
    return { kind: 'other' };
}

function completePair(fields) {
    if (fields.length !== 2 || fields[0].kind === fields[1].kind) return null;
    const user = fields.find(field => field.kind === 'user')?.value;
    const password = fields.find(field => field.kind === 'password')?.value;
    const usable = value => value && value.length <= 128 && !/[\s\p{C}]/u.test(value)
        && !/^(?:[-–—]+|N\/A|S\/C|PENDIENTE|NULL|VAC[IÍ]O)$/i.test(value);
    return usable(user) && usable(password) ? { user, password } : null;
}

export function extractCredentialBlocks(cells) {
    const fieldAt = new Map();
    const rows = new Map();
    const rowKey = ({ sheet, row }) => sheet + ':' + row;
    for (const cell of cells) {
        if (cell.type !== 3 && !cell.text.trim()) continue;
        const fields = cell.text.split(/\r\n|\r|\n/).filter(line => line.trim()).map(classify);
        const entry = { ...location(cell), fields };
        fieldAt.set(cellKey(cell), entry);
        const row = rows.get(rowKey(cell)) ?? [];
        row.push(entry);
        rows.set(rowKey(cell), row);
    }
    const at = (cell, row, col) => fieldAt.get(cellKey({ ...cell, row, col }));
    const blocks = [];
    const withoutRuc = [];
    for (const cell of cells) {
        const entry = fieldAt.get(cellKey(cell));
        const anchors = entry?.fields.filter(field => field.kind === 'ruc' || field.kind === 'bare') ?? [];
        if (!anchors.length) continue;
        const identified = [...new Set(anchors.map(anchor => anchor.value).filter(Boolean))];
        if (identified.length !== 1) {
            if (!identified.length) withoutRuc.push(location(cell));
            for (const ruc of identified) blocks.push({ ruc, origin: location(cell), issue: 'varios_ruc_en_una_celda' });
            continue;
        }
        const [ruc] = identified;
        const block = { ruc, origin: location(cell), issue: 'campos_incompletos_o_sin_etiqueta' };
        const row = rows.get(rowKey(cell));
        const vertical = [1, 2].map(step => at(cell, cell.row + step, cell.col));
        const horizontal = [1, 2].map(step => at(cell, cell.row, cell.col + step));
        const single = entries => entries.every(part => part?.fields.length === 1) ? entries.map(part => part.fields[0]) : [];
        const candidates = [
            { fields: entry.fields.slice(1), isolated: row.length === 1, inline: true },
            { fields: entry.fields.length === 1 ? single(vertical) : [], isolated: row.length === 1
                && [1, 2].every(step => rows.get(rowKey({ ...cell, row: cell.row + step }))?.length === 1) },
            { fields: entry.fields.length === 1 ? single(horizontal) : [], isolated: row.length === 3, horizontal: true },
        ].map(candidate => ({ ...candidate, pair: completePair(candidate.fields) })).filter(candidate => candidate.pair);
        if (cell.hidden) {
            block.issue = 'bloque_en_hoja_oculta';
        } else if (anchors.length !== 1 || entry.fields[0] !== anchors[0] || candidates.length > 1
            || candidates.some(candidate => !candidate.isolated)) {
            block.issue = 'asociacion_ambigua';
        } else if (candidates.length === 1) {
            const [candidate] = candidates;
            const next = candidate.horizontal || candidate.inline ? null : at(cell, cell.row + 3, cell.col);
            if (next?.fields.some(field => ['user', 'password'].includes(field.kind))) block.issue = 'campos_adicionales_ambiguos';
            else {
                delete block.issue;
                block.pair = candidate.pair;
            }
        }
        blocks.push(block);
    }
    return { blocks, withoutRuc };
}

export function buildImportPlan(index, metadata, authorized, workbook) {
    const companies = indexCompanies(index);
    const present = new Set();
    const active = new Set();
    for (const row of metadata) {
        if (!companies.has(row.ruc) || ![true, false, null].includes(row.activo)) {
            throw new LabError('El almacén devolvió metadatos inesperados para la simulación.');
        }
        present.add(row.ruc);
        if (row.activo === true) active.add(row.ruc);
    }
    const { blocks, withoutRuc } = extractCredentialBlocks(workbook.cells);
    const groups = new Map();
    const shared = new Map();
    for (const block of blocks) {
        const group = groups.get(block.ruc) ?? [];
        group.push(block);
        groups.set(block.ruc, group);
        if (!block.pair) continue;
        const values = shared.get(block.pair.user) ?? new Map();
        const rucs = values.get(block.pair.password) ?? new Set();
        rucs.add(block.ruc);
        values.set(block.pair.password, rucs);
        shared.set(block.pair.user, values);
    }
    const candidates = [];
    const rows = [];
    for (const [ruc, group] of groups) {
        const complete = group.filter(block => block.pair);
        const first = complete[0]?.pair;
        const conflict = first && complete.some(block => block.pair.user !== first.user || block.pair.password !== first.password);
        const overlap = complete.some(block => shared.get(block.pair.user).get(block.pair.password).size > 1);
        const issue = group.some(block => block.issue);
        const reasons = [...new Set(group.map(block => block.issue).filter(Boolean))];
        if (conflict) reasons.push('credenciales_distintas_para_el_mismo_ruc');
        if (overlap) reasons.push('mismo_par_en_ruc_distintos');
        if (issue && first) reasons.push('bloque_adicional_sin_resolver');
        const certain = Boolean(first && !conflict && !overlap && !issue);
        const indexed = companies.has(ruc);
        const storeStatus = active.has(ruc) ? 'activa' : present.has(ruc) ? 'existente_no_activa' : indexed ? 'sin_registro' : 'fuera_del_indice';
        const permitted = indexed && authorized.has(ruc);
        const ready = certain && storeStatus === 'sin_registro' && permitted;
        if (ready) candidates.push({ ruc, ...first });
        rows.push({
            ruc: indexed ? ruc : null, enIndice: indexed, estadoAlmacen: storeStatus,
            autorizacion: permitted ? 'documentada' : 'pendiente',
            bloques: group.map(block => block.origin), bloquesCompletos: complete.length,
            duplicadosExactos: conflict ? 0 : Math.max(0, complete.length - 1),
            datosInequivocos: certain, aptaParaImportar: ready, incidencias: reasons,
        });
    }
    const pending = rows.filter(row => row.enIndice && row.estadoAlmacen !== 'activa');
    const summary = {
        rucUnicosIndice: companies.size,
        rucUnicosLibro: rows.length,
        rucDelLibroEnIndice: rows.filter(row => row.enIndice).length,
        rucDelLibroFueraDelIndice: rows.filter(row => !row.enIndice).length,
        empresasActivasExcluidasEnIndice: active.size,
        empresasActivasEncontradasEnLibro: rows.filter(row => row.estadoAlmacen === 'activa').length,
        empresasPendientesConCamposCompletos: pending.filter(row => row.bloquesCompletos > 0).length,
        empresasPendientesConDatosInequivocos: pending.filter(row => row.datosInequivocos).length,
        empresasSinRegistroConDatosInequivocos: pending.filter(row => row.datosInequivocos && row.estadoAlmacen === 'sin_registro').length,
        empresasConDatosInequivocosPendientesDeAutorizacion: pending.filter(row => row.datosInequivocos && row.autorizacion === 'pendiente').length,
        rucDelLibroConVariosBloques: rows.filter(row => row.bloques.length > 1).length,
        rucDelLibroConBloquesDuplicadosExactos: rows.filter(row => row.duplicadosExactos > 0).length,
        rucDelLibroConIncidencias: rows.filter(row => row.incidencias.length > 0).length,
        rucPendientesConIncidencias: pending.filter(row => row.incidencias.length > 0).length,
        rucPendientesConCredencialesEnConflicto: pending.filter(row => row.incidencias.includes('credenciales_distintas_para_el_mismo_ruc')).length,
        bloquesSinRucConfirmado: withoutRuc.length,
        empresasAptasParaImportar: candidates.length,
    };
    const planId = hash(['sol-import-v1', workbook.sha256, ...candidates.map(entry => entry.ruc).sort()].join('\n'));
    return { candidates, report: { planId, resumen: summary, bloquesSinRucConfirmado: withoutRuc, empresas: rows } };
}

export async function readImportIndex(path) {
    try {
        return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    } catch {
        throw new LabError('No se pudo leer el índice para la simulación.');
    }
}
