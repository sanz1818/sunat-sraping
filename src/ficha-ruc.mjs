import { setTimeout as delay } from 'node:timers/promises';
import { saveFichaRuc } from './download.mjs';
import { isOfficialSunat, linkedSolPages, officialSessionStatus, onOrigin, solSurfaceKind } from './navigation.mjs';
import { LabError } from './session.mjs';
import { readFichaTables } from './beneficiario-data.mjs';

import { applicationFrame as frameSelector, applicationOrigin as fichaOrigin, fichaControls, fichaMenu, menuOrigin } from './sol-catalog.mjs';
import { hostVisible, navigateMenu } from './sol-menu.mjs';
import { portalRestriction } from './sol-restrictions.mjs';

const { openNotice, openCaption, downloadButton, rucHeading } = fichaControls;

async function exactControl(frame, origin, selector, caption) {
    const control = await frame.waitForFunction((selector, expected) => {
        const normalize = value => value.replace(/\s+/g, ' ').trim().toLowerCase();
        return [...document.querySelectorAll(selector)].find(element => {
            const label = element instanceof HTMLInputElement ? element.value : element.innerText;
            return element.getClientRects().length > 0 && element.checkVisibility({ visibilityProperty: true })
                && !element.matches(':disabled') && normalize(label) === normalize(expected);
        });
    }, { timeout: 15_000 }, selector, caption).then(handle => handle.asElement()).catch(() => null);
    if (!control || !onOrigin(frame.url(), origin)) {
        await control?.dispose();
        throw new LabError('No se encontró el control esperado en Ficha RUC: ' + caption);
    }
    return control;
}

async function fichaSurfaces(page) {
    const pages = await linkedSolPages(page);
    const frames = pages.flatMap(candidate => candidate.frames().map(frame => ({ page: candidate, frame })));
    const legacyFrames = await Promise.all(frames.filter(({ frame }) => onOrigin(frame.url(), menuOrigin)).map(({ frame }) =>
        frame.$$eval(frameSelector, items => items.length).catch(() => 0)));
    const ready = [];
    let controls = 0;
    let headers = 0;
    for (const candidate of frames) {
        const { frame } = candidate;
        if (!onOrigin(frame.url(), fichaOrigin) || !isOfficialSunat(candidate.page.url())) continue;
        const signals = await frame.evaluate((selector, caption, heading) => {
            const visible = el => el.getClientRects().length > 0
                && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
            return {
                controls: [...document.querySelectorAll(selector)].filter(el => {
                    const label = el instanceof HTMLInputElement ? el.value : el.innerText;
                    return visible(el) && !el.disabled && label.replace(/\s+/g, ' ').trim().toLowerCase() === caption.toLowerCase();
                }).length,
                header: [...document.querySelectorAll(heading)].some(el => visible(el) && /\bRUC\s*:\s*\d{11}\b/i.test(el.innerText)),
            };
        }, openNotice, openCaption, rucHeading).catch(() => null);
        controls += signals?.controls ?? 0;
        headers += signals?.header ? 1 : 0;
        if (signals?.controls === 1 && signals.header && await hostVisible(frame)) ready.push(candidate);
        if (signals?.controls > 1 && signals.header && await hostVisible(frame)) {
            throw new LabError('Navegación de Ficha RUC: hay más de un control de apertura visible.');
        }
    }
    return {
        ready, diagnostic: {
            ventanas: pages.length, marcos: frames.length - pages.length,
            iframeConocido: legacyFrames.reduce((total, count) => total + count, 0), controlesFicha: controls, encabezadosRuc: headers,
            tipos: [...new Set(frames.map(({ frame }) => solSurfaceKind(frame.url())))].sort(),
        },
    };
}

export async function openOfficialFichaRuc(page, { timeout = 45_000, menuTimeout, check, diagnostic = () => {}, onMenuUnavailable } = {}) {
    const menu = page.mainFrame();
    if (!onOrigin(menu.url(), menuOrigin)) throw new LabError('Navegación de Ficha RUC: la sesión no está en el menú oficial.');
    const guard = async () => {
        await check?.();
        if (!check && ((await officialSessionStatus(page)).loginVisible || await portalRestriction(page))) {
            throw new LabError('SOL mostró un formulario de acceso o una restricción durante la navegación.');
        }
    };
    await guard();
    if (!(await fichaSurfaces(page)).ready.length) {
        try {
            await navigateMenu(page, fichaMenu, { check, diagnostic, controlTimeout: menuTimeout });
        } catch (error) {
            if (!onMenuUnavailable || !['control_no_detectado', 'control_oculto', 'control_no_utilizable'].includes(error.state)) throw error;
            await onMenuUnavailable(error);
            timeout = Math.max(timeout, 150_000);
        }
    }

    const started = Date.now();
    let last = '';
    do {
        await guard();
        const state = await fichaSurfaces(page);
        const signature = JSON.stringify(state.diagnostic);
        if (signature !== last) {
            diagnostic({ etapa: 'localizar_ficha', ...state.diagnostic });
            last = signature;
        }
        if (state.ready.length > 1) throw new LabError('Navegación de Ficha RUC: hay más de una ficha oficial visible.');
        if (state.ready.length === 1) {
            const { frame, page: documentPage } = state.ready[0];
            diagnostic({ etapa: 'ficha_visible', contexto: documentPage === page ? (frame.parentFrame() ? 'marco' : 'pagina') : 'ventana_hija',
                esperaMs: Date.now() - started, origen: solSurfaceKind(frame.url()) });
            return frame;
        }
        if (Date.now() - started >= timeout) break;
        await delay(250);
    } while (true);
    throw new LabError('Navegación de Ficha RUC: el menú respondió, pero no apareció una ficha visible en sus marcos o ventanas autorizados.');
}

export async function readOfficialFichaRuc(ficha) {
    if (!onOrigin(ficha.url(), fichaOrigin)) throw new LabError('La ficha cambió de origen.');
    const sections = [
        ['Repleg', 'Representantes Legales', 'Cargo'],
        ['Pervin', 'Otras Personas Vinculadas', 'Vínculo'],
    ];
    for (const [id, label, column] of sections) {
        const loaded = await ficha.evaluate(column => [...document.querySelectorAll('table')].some(table =>
            table.checkVisibility({ visibilityProperty: true }) && [...table.rows[0]?.cells ?? []]
                .some(cell => !cell.querySelector('table') && cell.innerText.trim() === column)), column);
        if (loaded) continue;
        const selector = "td.minmax > img[onclick^=\"opcboton('1'\"][onclick*=\"" + id + "\"]";
        const expander = await ficha.waitForSelector(selector, { visible: true, timeout: 10_000 }).catch(() => null);
        if (!expander) throw new LabError('No se encontró el bloque de consulta: ' + label);
        try {
            const matches = await expander.evaluate((el, label) => el.closest('table').querySelector('td.beta')
                ?.innerText.trim() === label, label);
            if (!matches) throw new LabError('Cambió el control de consulta: ' + label);
            await expander.click();
            await ficha.waitForFunction(column => [...document.querySelectorAll('table')].some(table =>
                table.checkVisibility({ visibilityProperty: true }) && [...table.rows[0]?.cells ?? []]
                    .some(cell => !cell.querySelector('table') && cell.innerText.trim() === column)), {
                timeout: 12_000,
            }, column).catch(() => { throw new LabError('SUNAT no mostró la tabla de ' + label + '.'); });
        } finally { await expander.dispose(); }
    }
    return readFichaTables(ficha);
}

export async function downloadOfficialFichaRuc(browser, context, page, output, existingFrame, expected, filename, check, diagnostic) {
    const ficha = existingFrame ?? await openOfficialFichaRuc(page, { check, diagnostic });
    const confirmSurface = async () => {
        await check?.();
        const documentPage = ficha.page();
        const linked = await linkedSolPages(page);
        if (!linked.includes(documentPage) || !isOfficialSunat(documentPage.url()) || !isOfficialSunat(ficha.url())
            || !onOrigin(ficha.url(), fichaOrigin) || !await hostVisible(ficha)) {
            throw new LabError('Descarga de Ficha RUC: el documento dejó de estar visible en su contexto y origen autorizados.');
        }
    };
    await confirmSurface();
    const open = await exactControl(ficha, fichaOrigin, openNotice, openCaption);
    let expectedRuc;
    try {
        await confirmSurface();
        expectedRuc = await readOfficialRuc(ficha);
        if (expected && expected !== expectedRuc) throw new LabError('La ficha cambió de empresa antes de la descarga.');
        await open.click();
    } finally {
        await open.dispose();
    }

    const button = await exactControl(ficha, fichaOrigin, downloadButton, 'Descargar');
    try {
        const confirmNotice = async () => {
            await confirmSurface();
            const agrees = await button.evaluate((element, expected) => {
                const notice = element.closest('div.container')?.innerText ?? '';
                const rucs = new Set(notice.match(/(?<!\d)\d{11}(?!\d)/g) ?? []);
                return /FICHA\s+RUC/i.test(notice) && /AVISO\s+IMPORTANTE/i.test(notice)
                    && rucs.size === 1 && rucs.has(expected);
            }, expectedRuc);
            if (!agrees) throw new LabError('El aviso de descarga no confirma el RUC de la ficha autenticada.');
        };
        await confirmNotice();
        return await saveFichaRuc(browser, context, fichaOrigin, expectedRuc, output, async () => {
            await confirmNotice();
            await button.click();
        }, filename);
    } finally {
        await button.dispose();
    }
}

export async function readOfficialRuc(frame) {
    if (!onOrigin(frame.url(), fichaOrigin)) throw new LabError('No se verificó el origen HTTPS de la Ficha RUC.');
    const rucs = await frame.$$eval(rucHeading, elements => [...new Set(elements
        .filter(el => el.checkVisibility({ visibilityProperty: true }))
        .flatMap(el => Array.from(el.innerText.matchAll(/\bRUC\s*:\s*(\d{11})\b/gi), match => match[1])))]);
    if (rucs.length !== 1 || !onOrigin(frame.url(), fichaOrigin)) throw new LabError('La ficha autenticada no muestra un RUC único en el origen oficial.');
    return rucs[0];
}
