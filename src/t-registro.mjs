import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { applicationOrigin, individualControls, individualMenu, labourReportsMenu, menuOrigin, menuTiming } from './sol-catalog.mjs';
import { hostVisible, MenuRouteError, navigateMenu } from './sol-menu.mjs';
import { normalizeDate } from './beneficiario-data.mjs';
import { saveOriginal } from './download.mjs';
import { isOfficialSunat, linkedSolPages, officialSessionStatus, onOrigin } from './navigation.mjs';
import { portalRestriction } from './sol-restrictions.mjs';
import { LabError } from './session.mjs';

const { grid, input, search, rowLink, detail, back } = individualControls;
const exec = promisify(execFile);
const personForm = Object.freeze({ type: '#tipDocIden', number: '#numDocIden', birth: '#fecNac', search: '#btnBuscar' });
const normalizedName = name => name.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toUpperCase();

export function companyCheck(session) {
    return async () => {
        await session.assertCompany();
        for (const page of await linkedSolPages(session.page)) {
            const restriction = await portalRestriction(page);
            if (restriction) throw new LabError('SOL detuvo la consulta por ' + restriction + '.');
        }
    };
}

class TRegistroPending extends Error {
    constructor(estado, detalle) {
        super(detalle);
        this.estado = estado;
    }
}

async function* applicationFrames(page) {
    for (const candidate of await linkedSolPages(page)) {
        if (!isOfficialSunat(candidate.url())) continue;
        for (const frame of candidate.frames().filter(frame => onOrigin(frame.url(), applicationOrigin))) {
            if (await hostVisible(frame) && onOrigin(frame.url(), applicationOrigin)) yield frame;
        }
    }
}

async function visibleGrids(page) {
    const matches = new Map();
    for await (const frame of applicationFrames(page)) {
        const documentTime = await frame.$eval(grid, el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
            ? performance.timeOrigin : null).catch(() => null);
        if (documentTime !== null && onOrigin(frame.url(), applicationOrigin)) matches.set(frame, documentTime);
    }
    return matches;
}

async function openTRegistro(page, check, { timeout, menuTimeout, diagnostic }) {
    await check();
    const previous = await visibleGrids(page);
    await navigateMenu(page, individualMenu, { check, diagnostic, controlTimeout: menuTimeout });
    const started = performance.now();
    let stale = 0;
    do {
        await check();
        const visible = await visibleGrids(page);
        const matches = [...visible].filter(([frame, documentTime]) => previous.get(frame) !== documentTime);
        stale = visible.size - matches.length;
        if (matches.length > 1) throw new TRegistroPending('consulta_ambigua', 'T-Registro mostró más de una lista de consultas visible.');
        if (matches.length === 1) {
            diagnostic({ etapa: 'consulta_t_registro_visible', esperaMs: Math.round(performance.now() - started), marcosPrevios: stale });
            return matches[0][0];
        }
        const remaining = timeout - (performance.now() - started);
        if (remaining <= 0) break;
        await delay(Math.min(menuTiming.poll, remaining));
    } while (true);
    diagnostic({ etapa: 'consulta_t_registro_no_visible', marcosPrevios: stale, esperaMs: Math.round(performance.now() - started) });
    throw new TRegistroPending('consulta_no_visible', stale
        ? 'Tras abrir «Registro individual» sólo quedó visible una lista anterior. Falta confirmar la transición a una consulta nueva.'
        : 'Se abrió «Registro individual», pero la lista de consultas de T-Registro no apareció dentro del tiempo de espera.');
}

async function readPerson(frame, socio, via, soloEstadoCivil) {
    const details = await frame.evaluate((detail, soloEstadoCivil) => {
        const content = selector => {
            const el = document.querySelector(selector);
            if (!el?.checkVisibility()) return '';
            return (el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text
                : el instanceof HTMLInputElement ? el.value : el.innerText)?.trim() ?? '';
        };
        return {
            identity: content(detail), fechaNacimiento: content('#tdFecha'), nombre: content('#tdFullName'),
            campos: soloEstadoCivil ? { estadoCivil: content('#tdEstadoCivil') } : {
                nacionalidad: content('#selNacionalidad') || content('#widget_selNacionalidad'),
                domicilio: content('#tdDireccion1'), telefono: content('#txtTelefono'),
                correo: content('#txtCorreo'), estadoCivil: content('#tdEstadoCivil'),
            },
        };
    }, detail, soloEstadoCivil);
    const ids = details.identity.match(/\b\d{8}\b/g);
    if (ids?.length !== 1 || ids[0] !== socio.C || normalizeDate(details.fechaNacimiento) !== socio.E
        || normalizedName(details.nombre) !== normalizedName(socio.D)) {
        throw new LabError('T-Registro devolvió una persona distinta de la ficha verificada.');
    }
    return { documento: socio.C, fechaNacimiento: socio.E, nombre: details.nombre, campos: details.campos, via };
}

async function consultIndividuals(page, socios, check, onConsultation, options) {
    const frame = await openTRegistro(page, check, options);
    const assertFrame = async () => {
        await check();
        if (!onOrigin(frame.url(), applicationOrigin)) throw new LabError('T-Registro cambió el origen de la consulta.');
    };
    const waitControl = async (selector, label, timeout) => {
        await assertFrame();
        try {
            const control = await frame.waitForSelector(selector, { visible: true, timeout });
            await control.dispose();
        } catch (error) {
            await assertFrame();
            if (error.name !== 'TimeoutError') throw error;
            throw new TRegistroPending('consulta_incompleta', 'T-Registro no mostró el control de «' + label + '» dentro del tiempo de espera.');
        }
        await assertFrame();
    };
    const missing = [];
    for (const socio of socios) {
        await waitControl(grid, 'Lista de consultas', 15_000);
        const controls = await frame.evaluate((inputSelector, buttonSelector) => {
            const visible = el => el?.checkVisibility({ visibilityProperty: true });
            const input = document.querySelector(inputSelector);
            const button = document.querySelector(buttonSelector);
            const filters = [...document.querySelectorAll('select')].filter(select => visible(select)
                && [...select.options].some(option => /^(?:n[uú]mero de documento)$/i.test(option.text.trim())));
            if (!visible(input) || !visible(button) || filters.length !== 1 || input.disabled || button.disabled) return null;
            const [select] = filters;
            const option = [...select.options].find(opt => /^n[uú]mero de documento$/i.test(opt.text.trim()));
            return select.id && { selector: '#' + CSS.escape(select.id), value: option.value };
        }, input, search);
        if (!controls) throw new TRegistroPending('consulta_incompleta', 'T-Registro no mostró un filtro inequívoco por número de documento.');
        await assertFrame();
        await frame.select(controls.selector, controls.value);
        await frame.$eval(input, input => { input.value = ''; });
        await frame.type(input, socio.C);
        await assertFrame();
        await frame.click(search);
        const birth = socio.E.split('-').reverse().join('/');
        const handle = await frame.waitForFunction((dni, birth, grid, rowLink) => {
            const rows = [...document.querySelectorAll(grid + ' tr')].filter(row => row.checkVisibility()
                && [...row.cells].some(cell => cell.innerText.trim() === dni));
            if (!rows.length) return false;
            const [row] = rows;
            if (rows.length !== 1 || ![...row.cells].some(cell => cell.innerText.trim() === birth)) return 'identidad';
            const links = [...row.querySelectorAll(rowLink)].filter(link => link.checkVisibility() && link.innerText.trim() === 'Modificar');
            return links.length === 1 ? links[0] : 'control';
        }, { timeout: 6000 }, socio.C, birth, grid, rowLink).catch(error => {
            if (error.name === 'TimeoutError') return null;
            throw error;
        });
        if (!handle) {
            await assertFrame();
            missing.push(socio);
            continue;
        }
        try {
            await assertFrame();
            if (!handle.asElement()) {
                if (await handle.jsonValue() === 'identidad') throw new LabError('La lista de T-Registro devolvió una identidad distinta o ambigua.');
                throw new TRegistroPending('consulta_incompleta', 'El registro individual no mostró un enlace de detalle único.');
            }
            await handle.asElement().click();
        } finally {
            await handle.dispose();
        }
        await waitControl(detail, 'Datos de identificación', 10_000);
        const result = await readPerson(frame, socio, 'registro_individual', options.soloEstadoCivil);
        await assertFrame();
        await onConsultation(result);
        await waitControl(back, 'Retornar', 5000);
        await frame.click(back);
    }
    return missing;
}

async function consultMissingPeople(page, socios, check, onConsultation, { timeout, menuTimeout, diagnostic, soloEstadoCivil }) {
    for (const socio of socios) {
        await navigateMenu(page, labourReportsMenu, { check, controlTimeout: menuTimeout, diagnostic });
        const deadline = Date.now() + timeout;
        let match;
        do {
            await check();
            const matches = [];
            for await (const frame of applicationFrames(page)) {
                const value = await frame.evaluate(({ type, number, birth, search }) => {
                    const visible = el => el?.checkVisibility({ visibilityProperty: true }) && !el.closest('[aria-hidden="true"]');
                    const heading = [...document.querySelectorAll('h1,h2,h3,h4,legend,caption,td,span,[role="heading"]')]
                        .some(el => visible(el) && /^b[uú]squeda de persona$/i.test(el.innerText.trim()));
                    if (!heading || ![type, number, birth, search].every(selector => {
                        const controls = document.querySelectorAll(selector);
                        return controls.length === 1 && visible(controls[0]) && !controls[0].disabled && !controls[0].readOnly;
                    })) return null;
                    const button = document.querySelector(search);
                    if (!/^buscar$/i.test((button.value || button.innerText).trim())) return null;
                    const options = [...(document.querySelector(type).options ?? [])].filter(option => !option.disabled
                        && /^(?:L\.?\s*E\.?\s*\/\s*)?D\.?\s*N\.?\s*I\.?$|^DOCUMENTO NACIONAL DE IDENTIDAD$/i.test(option.text.trim()));
                    return options.length === 1 ? options[0].value : null;
                }, personForm).catch(() => null);
                if (value && onOrigin(frame.url(), applicationOrigin)) matches.push({ frame, value });
            }
            if (matches.length > 1) throw new LabError('T-Registro mostró más de un formulario de Búsqueda de Persona.');
            [match] = matches;
            if (match) break;
            await delay(menuTiming.poll);
        } while (Date.now() < deadline);
        if (!match) throw new TRegistroPending('busqueda_persona_no_visible', 'No se confirmó la pantalla de Búsqueda de Persona.');
        const { frame, value } = match;
        const guard = async () => {
            await check();
            if (!onOrigin(frame.url(), applicationOrigin) || !await hostVisible(frame)) throw new LabError('Cambió el marco de Búsqueda de Persona.');
        };
        await guard();
        await frame.select(personForm.type, value);
        for (const [selector, text] of [[personForm.number, socio.C], [personForm.birth, socio.E.split('-').reverse().join('/')]]) {
            await guard();
            await frame.$eval(selector, el => { el.value = ''; });
            await frame.type(selector, text);
        }
        await guard();
        await frame.click(personForm.search);
        const control = await frame.waitForSelector(detail, { visible: true, timeout }).catch(error => {
            if (error.name === 'TimeoutError') return null;
            throw error;
        });
        await guard();
        if (!control) throw new TRegistroPending('busqueda_persona_sin_resultado', 'Búsqueda de Persona no devolvió una ficha verificable.');
        await control.dispose();
        const result = await readPerson(frame, socio, 'busqueda_persona', soloEstadoCivil);
        await guard();
        await onConsultation(result);
    }
}

export async function consultTRegistro(page, socios, check, onConsultation, {
    timeout = 15_000, menuTimeout = timeout, diagnostic = () => {}, searchPerson = false, soloEstadoCivil = false,
} = {}) {
    if (!socios.length) return null;
    try {
        const options = { timeout, menuTimeout, diagnostic, soloEstadoCivil };
        const missing = await consultIndividuals(page, socios, check, onConsultation, options);
        if (searchPerson && missing.length) await consultMissingPeople(page, missing, check, onConsultation, options);
        return null;
    } catch (error) {
        if (!(error instanceof TRegistroPending) && !(error instanceof MenuRouteError)) throw error;
        const estado = error.state === 'control_restringido' ? 'control_no_utilizable' : error.state ?? error.estado;
        await check();
        if (page.isClosed() || !onOrigin(page.url(), menuOrigin)
            || (await officialSessionStatus(page)).loginVisible) {
            throw new LabError('La sesión SOL se interrumpió durante T-Registro.');
        }
        await check();
        const motivo = error instanceof MenuRouteError ? error.message + ' Se comprobó el menú de T-Registro.' : error.message;
        diagnostic({ etapa: 't_registro_pendiente', estado, detalle: motivo });
        return { estado, detalle: motivo };
    }
}

function reportSurface(action, ticket) {
    const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const visible = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        && !el.closest('[inert],[aria-hidden="true"]');
    const enabled = el => visible(el) && !el.matches(':disabled') && !el.closest('[aria-disabled="true"]');
    const caption = el => normalize(el instanceof HTMLInputElement ? el.value : el.innerText);
    const isTr5 = text => /^(?:tr5\s*:\s*)?datos laborales del trabajador(?:\s*\(tra\))?$/.test(normalize(text));
    const controls = [...document.querySelectorAll('button,a,input[type="button"],input[type="submit"]')];
    const tables = [...document.querySelectorAll('table')].filter(table => visible(table)
        && [...table.rows].some(row => [...row.cells].map(caption).join('|') === 'ticket|tipo de descarga|estado|archivo'));
    if (tables.length !== 1) return null;
    const rows = [...tables[0].rows].filter(row => visible(row) && row.cells.length === 4 && /^\d+$/.test(caption(row.cells[0])));
    const record = row => ({ ticket: caption(row.cells[0]), tipo: caption(row.cells[1]), estado: caption(row.cells[2]) });
    const matching = rows.filter(row => caption(row.cells[0]) === ticket);
    if (action === 'descargar') {
        if (matching.length !== 1 || record(matching[0]).estado !== 'terminado' || !isTr5(record(matching[0]).tipo)) return null;
        const links = [...matching[0].cells[3].querySelectorAll('a[href]')].filter(el => enabled(el) && /\.zip$/i.test(el.innerText.trim()));
        return links.length === 1 ? links[0] : null;
    }
    if (action === 'actualizar' || action === 'registrar pedido') {
        const matches = controls.filter(el => enabled(el) && caption(el) === action);
        return matches.length === 1 ? matches[0] : null;
    }
    if (action === 'criterio') {
        const radios = [...document.querySelectorAll('input[type="radio"]')].filter(el => enabled(el)
            && ([...el.labels ?? []].some(label => isTr5(label.innerText))
                || [el.parentElement, el.closest('td')].some(container => container
                    && container.querySelectorAll('input[type="radio"]').length === 1 && isTr5(container.innerText))));
        const select = [...document.querySelectorAll('select')].filter(enabled).flatMap(el =>
            [...el.options].filter(option => !option.disabled && isTr5(option.text)).map(option => ({ el, option })));
        if (radios.length + select.length !== 1) return null;
        return radios[0] ?? select[0].option;
    }
    return { time: performance.timeOrigin, rows: rows.map(row => {
        const data = record(row);
        return { ...data, tr5: isTr5(data.tipo) };
    }) };
}

async function reportControl(frame, action, ticket) {
    const handle = await frame.evaluateHandle(reportSurface, action, ticket);
    const element = handle.asElement();
    if (element) return element;
    await handle.dispose();
    throw new LabError('T-Registro no mostró un control único y habilitado para ' + action + '.');
}

async function validateReportZip(file) {
    await exec('python', ['-c', [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    files = [i for i in z.infolist() if not i.is_dir()]',
        '    if not files or sum(i.file_size for i in files) > 100 * 1024 * 1024 or z.testzip() is not None:',
        '        raise ValueError("ZIP inválido")',
    ].join('\n'), file], { timeout: 15_000, windowsHide: true }).catch(() => {
        throw new LabError('El archivo original no es un ZIP de reporte legible o supera el límite de validación.');
    });
    return createHash('sha256').update(await readFile(file)).digest('hex');
}

export async function downloadTRegistroReport({ browser, context, page }, ruc, output, check,
    { ticket, timeout = 180_000, onTicket = () => {} } = {}) {
    await check();
    const previousDocuments = new Map();
    for await (const frame of applicationFrames(page)) {
        const previous = await frame.evaluate(reportSurface, 'estado').catch(() => null);
        if (previous) previousDocuments.set(frame, previous.time);
    }
    await navigateMenu(page, labourReportsMenu, { check });
    const findReport = async () => {
        await check();
        const matches = [];
        for await (const frame of applicationFrames(page)) {
            const state = await frame.evaluate(reportSurface, 'estado').catch(() => null);
            if (state && state.time !== previousDocuments.get(frame) && onOrigin(frame.url(), applicationOrigin)) matches.push({ frame, state });
        }
        if (matches.length > 1) throw new LabError('T-Registro mostró varias tablas de pedidos.');
        return matches[0];
    };
    const wait = async (read, waitMs, interval = 250) => {
        const end = Date.now() + waitMs;
        do {
            const result = await read();
            if (result) return result;
            await delay(interval);
        } while (Date.now() < end);
        return null;
    };
    const initial = await wait(findReport, 15_000);
    if (!initial) throw new LabError('T-Registro no mostró la tabla de pedidos documentada.');
    const click = async (frame, action) => {
        await check();
        if (!onOrigin(frame.url(), applicationOrigin) || !await hostVisible(frame)) throw new LabError('Cambió el marco de T-Registro.');
        const control = await reportControl(frame, action);
        try { await control.click(); } finally { await control.dispose(); }
    };
    if (!ticket) {
        const previous = new Set(initial.state.rows.map(row => row.ticket));
        await check();
        if (!onOrigin(initial.frame.url(), applicationOrigin)) throw new LabError('Cambió el origen del reporte.');
        const criterion = await reportControl(initial.frame, 'criterio');
        try {
            if (await criterion.evaluate(el => el instanceof HTMLOptionElement)) {
                await criterion.evaluate(option => {
                    const select = option.closest('select');
                    select.value = option.value;
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                });
            } else await criterion.click();
            if (!await criterion.evaluate(el => el.checked ?? el.selected)) throw new LabError('El portal no conservó el criterio TR5.');
        } finally {
            await criterion.dispose();
        }
        await click(initial.frame, 'registrar pedido');
        const requested = await wait(async () => {
            const current = await findReport();
            const created = current?.state.rows.filter(row => !previous.has(row.ticket)) ?? [];
            if (created.length > 1 || (created.length === 1 && !created[0].tr5)) {
                throw new LabError('El nuevo ticket no corresponde de forma inequívoca al reporte TR5.');
            }
            return created[0];
        }, 15_000);
        if (!requested) throw new LabError('SUNAT no confirmó el ticket TR5 después de registrar el pedido.');
        ticket = requested.ticket;
    }
    onTicket(ticket);
    const ready = await wait(async () => {
        const current = await findReport();
        if (!current) return null;
        const rows = current.state.rows.filter(row => row.ticket === ticket);
        if (rows.length !== 1 || !rows[0].tr5) throw new LabError('El ticket indicado no identifica un pedido TR5 único.');
        if (rows[0].estado === 'terminado') return current.frame;
        if (!/^(?:registrado|pendiente|en proceso|procesando)$/.test(rows[0].estado)) {
            throw new LabError('SUNAT devolvió un estado inesperado para el ticket TR5.');
        }
        await delay(5000);
        await click(current.frame, 'actualizar');
        return null;
    }, timeout);
    if (!ready) throw new LabError('El pedido TR5 sigue pendiente en SUNAT.');
    await check();
    if (!onOrigin(ready.url(), applicationOrigin)) throw new LabError('Cambió el origen del reporte.');
    const link = await reportControl(ready, 'descargar', ticket);
    try {
        const name = await link.evaluate(el => el.innerText.trim());
        const identifiers = name.match(/(?<!\d)\d{11}(?!\d)/g) ?? [];
        if (identifiers.some(value => value !== ruc)) throw new LabError('El archivo del ticket muestra un RUC distinto del esperado.');
        return await saveOriginal(browser, context, applicationOrigin, output, async () => {
            await check();
            if (!onOrigin(ready.url(), applicationOrigin)) throw new LabError('Cambió el origen de la descarga.');
            await link.click();
        }, { filename: 't-registro-tr5-' + randomUUID() + '.zip', expectedName: name, validate: async file => {
            await check();
            return validateReportZip(file);
        } });
    } finally {
        await link.dispose();
    }
}
