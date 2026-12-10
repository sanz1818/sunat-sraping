import { setTimeout as delay } from 'node:timers/promises';
import { LabError } from './session.mjs';
import { fichaControls, fichaMenu, menuAuthenticated } from './sol-catalog.mjs';

const PUBLIC_ENTRY = 'https://www.sunat.gob.pe/sol.html';
const PUBLIC_CONTROL = 'a[href="javascript:tramiteConsulta()"]';
const LOGIN_ORIGIN = 'https://api-seguridad.sunat.gob.pe';
export const FICHA_MENU = fichaMenu.steps.slice(1).map(([, label]) => label);
const FICHA_ACTIONS = [fichaControls.openCaption, 'Descargar'];
const TEST_ENTRY_LABEL = 'Mis trámites y consultas';

async function surfaces(context, origin) {
    return (await context.pages())
        .filter(page => onOrigin(page.url(), origin))
        .flatMap(page => page.frames().filter(frame => onOrigin(frame.url(), origin)));
}

export function onOrigin(value, origin) {
    return URL.canParse(value) && new URL(value).origin === origin;
}

async function matches(context, origin, label) {
    const found = [];
    for (const frame of await surfaces(context, origin)) {
        // La guía oficial aporta los rótulos. Los controles deben ser visibles y habilitados.
        const list = await frame.evaluateHandle((label) => {
            const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
            const expected = normalize(label);
            const controls = 'a,button,[role="button"],[role="menuitem"],input[type="button"],input[type="submit"]';
            return Array.from(document.querySelectorAll(controls)).filter(element => {
                if (element.matches(':disabled') || element.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]')
                    || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
                const caption = element instanceof HTMLInputElement ? element.value : element.innerText;
                return [caption, element.getAttribute('aria-label')].some(text => text && normalize(text) === expected);
            });
        }, label).catch(() => null);
        if (!list) continue;
        try {
            for (const handle of (await list.getProperties()).values()) found.push(handle);
        } finally {
            await list.dispose();
        }
    }
    return found;
}

export async function clickControl(context, origin, label, timeout = 12_000) {
    const deadline = Date.now() + timeout;
    do {
        const found = await matches(context, origin, label);
        try {
            if (found.length > 1) throw new LabError('Control ambiguo en el portal: ' + label);
            if (found.length === 1) {
                await found[0].asElement().click().catch(() => {
                    throw new LabError('El control cambió antes del clic: ' + label);
                });
                return true;
            }
        } finally {
            await Promise.allSettled(found.map(handle => handle.dispose()));
        }
        await delay(250);
    } while (Date.now() < deadline && context.browser().connected);
    if (timeout === 0) return false;
    throw new LabError('Control no disponible: ' + label + '. Revisa la sesión, los avisos y los permisos en Chrome.');
}

export async function openPortal(context, entry, onResponse) {
    const page = await context.newPage();
    if (onResponse) page.on('response', onResponse);
    const url = entry?.href ?? PUBLIC_ENTRY;
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
    if (!response?.ok() || !onOrigin(page.url(), new URL(url).origin)) {
        throw new LabError('La entrada no respondió o redirigió fuera del origen autorizado.');
    }
    if (!entry) {
        await page.waitForSelector(PUBLIC_CONTROL, { visible: true, timeout: 10_000 }).catch(() => {
            throw new LabError('Cambió el control de Mis trámites y consultas en la entrada pública.');
        });
        return page;
    }
    await clickControl(context, entry.origin, TEST_ENTRY_LABEL, 0);
    return page;
}

export async function openOfficialAccess(context, onResponse, { onManualEntry, onAccessPage, diagnostic = () => {}, timeout } = {}) {
    const page = await openPortal(context, null, onResponse);
    const observed = new Set();
    const children = new Set();
    let failedStatus;
    const observe = child => {
        if (observed.has(child)) return;
        observed.add(child);
        onAccessPage?.(child);
        child.on('response', response => {
            if (response.request().resourceType() === 'document' && isOfficialSunat(response.url())
                && [401, 403, 429, 502, 503].includes(response.status())) failedStatus ??= response.status();
            onResponse?.(response);
        });
    };
    const onTarget = target => {
        if (target.type() === 'page' && target.opener() === page.target()) children.add(target);
    };
    const onPopup = popup => {
        children.add(popup.target());
        observe(popup);
    };
    context.on('targetcreated', onTarget);
    page.on('popup', onPopup);
    try {
        if (onManualEntry) {
            await page.bringToFront();
            await onManualEntry();
        } else await page.click(PUBLIC_CONTROL);
        const deadline = Date.now() + (timeout ?? (onManualEntry ? 150_000 : 45_000));
        let last;
        do {
            if (page.isClosed()) throw new LabError('Se cerró la portada antes de confirmar el acceso SOL.');
            if (failedStatus) throw new LabError('SUNAT devolvió HTTP ' + failedStatus + ' en la ventana de acceso SOL.');
            const current = context.targets();
            current.forEach(onTarget);
            const targets = current.filter(target => children.has(target));
            const stages = targets.map(target => solSurfaceKind(target.url()));
            const signature = JSON.stringify(stages);
            if (signature !== last) {
                diagnostic({ etapa: 'ventana_acceso', ventanas: stages.length, tipos: stages });
                last = signature;
            }
            if (targets.length > 1) throw new LabError('SUNAT abrió más de una ventana de acceso.');
            const [target] = targets;
            if (target?.url().startsWith('chrome-error:')) throw new LabError('Chrome mostró un error de carga en la ventana de acceso SOL.');
            if (target) {
                const popup = await target.page();
                if (popup) observe(popup);
                if (popup && isOfficialSunat(popup.url())) {
                    const status = await popup.evaluate(() => performance.getEntriesByType('navigation')[0]?.responseStatus).catch(() => undefined);
                    if ([401, 403, 429, 502, 503].includes(status)) {
                        throw new LabError('SUNAT devolvió HTTP ' + status + ' en la ventana de acceso SOL.');
                    }
                    for (const frame of popup.frames().filter(frame => onOrigin(frame.url(), LOGIN_ORIGIN))) {
                        const form = await frame.evaluate(() => ['#txtRuc', '#txtUsuario', '#txtContrasena'].every(selector => {
                            const inputs = document.querySelectorAll(selector);
                            return inputs.length === 1 && inputs[0] instanceof HTMLInputElement
                                && inputs[0].checkVisibility({ visibilityProperty: true, opacityProperty: true });
                        })).catch(() => false);
                        if (!form || !onOrigin(frame.url(), LOGIN_ORIGIN)) continue;
                        await popup.bringToFront();
                        diagnostic({ etapa: 'formulario_oficial_visible', contexto: frame.parentFrame() ? 'marco' : 'pagina' });
                        return popup;
                    }
                }
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await delay(Math.min(250, remaining));
        } while (true);
        throw new LabError(children.size ? 'La ventana de SOL se abrió, pero no mostró el formulario oficial dentro del plazo.'
            : 'SUNAT no abrió la ventana de autenticación.');
    } finally {
        context.off('targetcreated', onTarget);
        page.off('popup', onPopup);
    }
}

export function isOfficialSunat(value) {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && /(^|\.)sunat\.gob\.pe$/.test(url.hostname);
}

export async function linkedSolPages(root) {
    const context = root.browserContext();
    const target = root.target();
    return (await context.pages()).filter(page => {
        if (page.isClosed()) return false;
        for (let candidate = page.target(); candidate; candidate = candidate.opener()) {
            if (candidate === target) return true;
        }
        return false;
    });
}

export function solSurfaceKind(url) {
    if (!isOfficialSunat(url)) return url === 'about:blank' ? 'pendiente' : 'otro';
    const host = new URL(url).hostname;
    if (host === 'api-seguridad.sunat.gob.pe') return 'acceso';
    if (host === 'e-menu.sunat.gob.pe') return 'menu';
    if (host === 'ww1.sunat.gob.pe') return 'aplicacion';
    return 'sunat';
}

export async function officialSessionStatus(page) {
    if (page.isClosed() || !isOfficialSunat(page.url())) return { authenticated: false, loginVisible: false };
    const frames = page.frames().filter(frame => isOfficialSunat(frame.url()));
    const signals = await Promise.all(frames.map(frame => frame.evaluate(selector => {
        const visible = el => el?.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        return {
            menu: [...document.querySelectorAll(selector)].some(visible),
            login: [...document.querySelectorAll('input[type="password"]')].some(visible),
        };
    }, menuAuthenticated).catch(() => ({}))));
    const loginVisible = signals.some(signal => signal.login);
    return { authenticated: !loginVisible && signals.some(signal => signal.menu), loginVisible };
}

export async function waitForOfficialSession(page, timeout = 15 * 60_000) {
    const deadline = Date.now() + timeout;
    do {
        if ((await officialSessionStatus(page)).authenticated) return;
        await delay(1000);
    } while (Date.now() < deadline && !page.isClosed());
    throw new LabError('No se detectó el menú autenticado de SUNAT.');
}

export async function inspectPortal(context, origin) {
    const frames = await surfaces(context, origin);
    const controls = [];
    for (const label of [TEST_ENTRY_LABEL, ...FICHA_MENU, ...FICHA_ACTIONS]) {
        const found = await matches(context, origin, label);
        if (found.length > 0) controls.push(label + ' (' + found.length + ')');
        await Promise.allSettled(found.map(handle => handle.dispose()));
    }
    return {
        ventanasAdicionales: Math.max(0, (await context.pages()).length - 1),
        iframesDelOrigen: frames.filter(frame => frame.parentFrame()).length,
        controlesVisibles: controls,
    };
}

export async function confirmDialogCompany(context, origin, expectedRuc) {
    const deadline = Date.now() + 12_000;
    do {
        const companies = new Set();
        for (const frame of await surfaces(context, origin)) {
            const rucs = await frame.evaluate(() => Array.from(
                (document.body?.innerText ?? '').matchAll(/\bFICHA\s+RUC\s*:\s*(\d{11})\b/gi), match => match[1],
            )).catch(() => []);
            for (const ruc of rucs) companies.add(ruc);
        }
        if (companies.size === 1 && companies.has(expectedRuc)) return;
        if (companies.size > 0) throw new LabError('El RUC visible en la ficha no coincide de forma única con la empresa esperada.');
        await delay(250);
    } while (Date.now() < deadline && context.browser().connected);
    throw new LabError('No se pudo confirmar el RUC en el aviso de descarga.');
}
