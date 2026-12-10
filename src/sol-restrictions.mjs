import { setTimeout as delay } from 'node:timers/promises';
import { isOfficialSunat, officialSessionStatus, onOrigin } from './navigation.mjs';
import { menuOrigin } from './sol-catalog.mjs';

const loginOrigin = 'https://api-seguridad.sunat.gob.pe';
const contactFrameSelector = 'iframe#ifrVCE';
const contactTitle = 'valida tus datos de contacto';
const contactRestriction = 'validación del portal que requiere intervención';
const informativeRestriction = 'aviso informativo del portal que requiere intervención';
const accessWindows = new WeakMap();
const windowTimeout = 5000;
const dialogSelector = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],.modal,.ui-dialog,.swal2-popup';
export const rejectedCredentials = /(?:usuario|clave(?: sol)?|contrasena|credenciales)(?:\s+(?:o|y)\s+(?:(?:la|el)\s+)?(?:usuario|clave(?: sol)?|contrasena)){0,2}\s+(?:(?:es|son)\s+)?(?:incorrect[oa]s?|invalid[oa]s?|no valid[oa]s?)\b|credenciales (?:rechazadas|no reconocidas)/;

export async function portalRestriction(page) {
    const frames = page.frames();
    if (frames.some(frame => /(?:recaptcha|hcaptcha|challenges\.cloudflare)/i.test(frame.url()))) return 'CAPTCHA';
    let contactValidation = false;
    let informative = false;
    for (const frame of frames.filter(frame => isOfficialSunat(frame.url()))) {
        const restriction = await frame.evaluate((isLogin, credentialPattern, title) => {
            const visible = element => element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
            const text = (document.body?.innerText ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
            if ([...document.querySelectorAll('input[id*="captcha" i], iframe[src*="captcha" i], [id*="captcha" i] img')]
                .some(visible) || /ingres[ea].{0,35}captcha|verific[ae].{0,25}(?:humano|captcha)/.test(text)) return 'CAPTCHA';
            if (isLogin && new RegExp(credentialPattern).test(text)) return 'credenciales_rechazadas';
            if (/acceso denegado|no (?:esta|se encuentra) autorizado|no (?:tiene|cuenta con) (?:permiso|autorizacion)|(?:usuario|clave|contrasena|credenciales).{0,35}(?:incorrect[oa]s?|invalid[oa]s?|bloquead[oa]s?)|revisa tu clave sol/.test(text)) return 'autorización';
            if (/demasiadas solicitudes|access denied|too many requests|solicitud bloqueada|acceso restringido|servicio (?:no disponible|temporalmente suspendido)|intente mas tarde/.test(text)) return 'restricción';
            if ([...document.querySelectorAll('#btnFinalizarValidacionDatos')].some(visible)) return 'contact_marker';
            if (text.split('\n').some(line => line.trim().replace(/\s+/g, ' ') === title)) return 'contact_title';
            return null;
        }, onOrigin(frame.url(), loginOrigin), rejectedCredentials.source, contactTitle).catch(() => null);
        if (restriction === 'contact_marker' || restriction === 'contact_title') {
            const host = frame.parentFrame() ? await frame.frameElement().catch(() => null) : null;
            const knownFrame = await host?.evaluate((el, selector) => el.matches(selector)
                ? { visible: el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) } : null,
                contactFrameSelector).catch(() => null);
            await host?.dispose().catch(() => {});
            contactValidation ||= knownFrame ? knownFrame.visible : restriction === 'contact_marker';
        } else if (restriction) return restriction;
        if (!informative && onOrigin(page.url(), menuOrigin)) {
            const host = frame.parentFrame() ? await frame.frameElement().catch(() => null) : null;
            try {
                const visible = host ? await host.evaluate(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).catch(() => false)
                    : frame === page.mainFrame();
                informative = visible && await frame.evaluate(informativeWindow, dialogSelector, Boolean(host), true).catch(() => false);
            } finally {
                await host?.dispose().catch(() => {});
            }
        }
    }
    if (informative) return informativeRestriction;
    return contactValidation ? contactRestriction : null;
}

function informativeWindow(dialogSelector, allowFrameBody, detectOnly) {
    const normalize = value => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const titleSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"],.modal-title,.modal-header,.ui-dialog-title,.swal2-title';
    const dialogs = [...document.querySelectorAll(dialogSelector)].filter(dialog => {
        if (!visible(dialog)) return false;
        const titles = [...dialog.querySelectorAll(titleSelector)]
            .filter(el => el.closest(dialogSelector) === dialog && visible(el)).map(el => normalize(el.innerText));
        const labelledBy = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '');
        if (labelledBy && visible(labelledBy)) titles.push(normalize(labelledBy.innerText));
        return titles.includes('informativo') && !titles.includes('valida tus datos de contacto');
    });
    if (!dialogs.length && allowFrameBody && document.body) {
        const lines = document.body.innerText.split('\n').map(normalize);
        if (lines.includes('informativo') && !lines.includes('valida tus datos de contacto')
            && !document.querySelector(dialogSelector)) dialogs.push(document.body);
    }
    return detectOnly ? dialogs.length > 0 : dialogs.length === 1 ? dialogs[0] : null;
}

async function clickWindowButton(page, frame, host, scope, label, title = null) {
    const choice = await frame.evaluateHandle((scope, label, title, dialogSelector) => {
        const normalize = value => value.toLowerCase().replace(/\s+/g, ' ').trim();
        const window = scope ?? document.body;
        if (!window?.isConnected || (title && !window.innerText.split('\n').some(line => normalize(line) === title))) return null;
        const choices = [...window.querySelectorAll('button,input[type="button"],input[type="submit"],a[href]')].filter(el => {
            const text = el instanceof HTMLInputElement ? el.value : el.innerText;
            return normalize(text) === label
                && (!scope || scope === document.body || el.closest(dialogSelector) === scope)
                && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                && !el.matches(':disabled,.disabled')
                && !el.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]');
        });
        return choices.length === 1 ? choices[0] : null;
    }, scope, label, title, dialogSelector);
    try {
        const button = choice.asElement();
        if (!button || !onOrigin(page.url(), menuOrigin) || !isOfficialSunat(frame.url())) return false;
        const point = await button.clickablePoint();
        if (host && !await host.evaluate((el, { x, y }) => document.elementFromPoint(x, y) === el, point)) return false;
        if (!await button.evaluate(el => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })) return false;
        await page.mouse.click(point.x, point.y);
        return true;
    } finally {
        await choice.dispose();
    }
}

async function dismissInformativeWindow(page) {
    const windows = [];
    try {
        for (const frame of page.frames().filter(frame => isOfficialSunat(frame.url()))) {
            if (frame !== page.mainFrame() && frame.parentFrame() !== page.mainFrame()) continue;
            const host = frame.parentFrame() ? await frame.frameElement() : null;
            const visible = !host || await host.evaluate(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
            const scope = visible ? await frame.evaluateHandle(informativeWindow, dialogSelector, Boolean(host), false) : null;
            windows.push({ frame, host, scope });
        }
        const candidates = windows.filter(({ scope }) => scope?.asElement());
        if (candidates.length !== 1) return false;
        const { frame, host, scope } = candidates[0];
        const wholeFrame = await scope.evaluate(el => el === document.body);
        if (!await clickWindowButton(page, frame, host, scope, 'finalizar')) return false;
        const deadline = Date.now() + windowTimeout;
        do {
            if (host && !await host.evaluate(el => el.isConnected
                && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).catch(() => false)) return true;
            if (!await scope.evaluate(el => el.isConnected
                && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).catch(() => false)) return true;
            if (wholeFrame && !await frame.evaluate(informativeWindow, dialogSelector, true, true).catch(() => false)) return true;
            await delay(100);
        } while (Date.now() < deadline);
        return false;
    } finally {
        await Promise.allSettled(windows.flatMap(({ host, scope }) => [host?.dispose(), scope?.dispose()]));
    }
}

async function deferContactValidation(page) {
    if (!onOrigin(page.url(), menuOrigin)) return false;
    const host = await page.$(contactFrameSelector);
    if (!host) return false;
    try {
        if (!await host.evaluate(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
            && !el.closest('[inert],[aria-hidden="true"]'))) return false;
        const frame = await host.contentFrame();
        if (!frame || !isOfficialSunat(frame.url())) return false;
        if (!await clickWindowButton(page, frame, host, null, 'continuar sin confirmar', contactTitle)) return false;
        const closed = await page.waitForFunction(selector => ![...document.querySelectorAll(selector)]
            .some(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })),
            { timeout: windowTimeout }, contactFrameSelector);
        await closed.dispose();
        return true;
    } finally {
        await host.dispose();
    }
}

async function scanAccessWindows(pages) {
    const pending = [];
    for (const page of pages) {
        const restriction = await portalRestriction(page);
        if (restriction === contactRestriction || restriction === informativeRestriction) pending.push({ page, restriction });
        else if (restriction) return { restriction };
    }
    if (pending.length > 1) return { restriction: pending[0].restriction };
    return pending[0] ?? { restriction: null };
}

async function handleAccessWindows(pages, page, restriction) {
    if (restriction === informativeRestriction) {
        if (!await dismissInformativeWindow(page)) return informativeRestriction;
        const deadline = Date.now() + windowTimeout;
        do {
            const next = await scanAccessWindows(pages);
            if (next.restriction === contactRestriction && next.page === page) break;
            if (next.restriction) return next.restriction;
            if (Date.now() >= deadline) return contactRestriction;
            await delay(100);
        } while (true);
    }
    const closed = await deferContactValidation(page);
    return (await scanAccessWindows(pages)).restriction ?? (closed ? null : contactRestriction);
}

export async function portalAccessRestriction(pages, allowContactDeferral) {
    const { page, restriction } = await scanAccessWindows(pages);
    if (restriction && (!allowContactDeferral || !page)) return restriction;
    const active = pages.find(candidate => accessWindows.has(candidate));
    if (active) return (await accessWindows.get(active)) ?? (await scanAccessWindows(pages)).restriction;
    if (!page) return null;
    const resolution = handleAccessWindows(pages, page, restriction).catch(() => restriction);
    accessWindows.set(page, resolution);
    return resolution;
}

export function createAssistedAccessCheck(getPages, { check = () => {}, signal, timeout = 120_000,
    onPause = () => console.error('SOL en pausa hasta 120 segundos. En el mismo Chrome, pulsa «Finalizar» en «Informativo» y «Continuar sin confirmar» si aparece habilitado.')
} = {}) {
    const timeoutReason = 'intervención manual vencida con los avisos pendientes o el menú SOL sin confirmar';
    let inProgress;
    let deadline;
    let assistedPage;

    const inspect = async () => {
        await check();
        signal?.throwIfAborted();
        const pages = await getPages();
        return { pages, ...await scanAccessWindows(pages) };
    };

    const waitForMenu = async () => {
        let clearSince;
        while (performance.now() < deadline) {
            const { pages, page, restriction } = await inspect();
            if (restriction && page !== assistedPage) return restriction;
            if (!pages.includes(assistedPage) || !onOrigin(assistedPage.url(), menuOrigin)) {
                return 'pérdida de la ventana oficial durante la intervención manual';
            }
            const contactVisible = await assistedPage.$$eval(contactFrameSelector, frames => frames.some(frame =>
                frame.checkVisibility({ visibilityProperty: true, opacityProperty: true })));
            const ready = !restriction && !contactVisible && (await officialSessionStatus(assistedPage)).authenticated;
            if (ready) {
                clearSince ??= performance.now();
                if (performance.now() - clearSince >= 750 && performance.now() < deadline) return null;
            } else clearSince = undefined;
            await delay(100, undefined, { signal });
        }
        return timeoutReason;
    };

    const checkAccess = async () => {
        const { page, restriction } = await inspect();
        if (!page || !onOrigin(page.url(), menuOrigin)) return restriction;
        if (assistedPage && assistedPage !== page) return restriction;
        if (deadline === undefined) {
            assistedPage = page;
            deadline = performance.now() + timeout;
            onPause();
        }
        let timer;
        try {
            const expired = new Promise(resolve => {
                timer = setTimeout(() => resolve(timeoutReason), Math.max(0, deadline - performance.now()));
            });
            return await Promise.race([waitForMenu(), expired]);
        } finally {
            clearTimeout(timer);
        }
    };

    return () => {
        inProgress ??= checkAccess().finally(() => { inProgress = undefined; });
        return inProgress;
    };
}
