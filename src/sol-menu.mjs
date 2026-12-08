import { setTimeout as delay } from 'node:timers/promises';
import { officialSessionStatus, onOrigin } from './navigation.mjs';
import { homeStep, menuOrigin, menuTiming } from './sol-catalog.mjs';
import { portalRestriction } from './sol-restrictions.mjs';
import { LabError } from './session.mjs';

export class MenuRouteError extends LabError {
    constructor(route, step, state, text) {
        super('Navegación de ' + route.name + ': ' + text + ' «' + step[1] + '».');
        this.state = state;
    }
}

export async function hostVisible(frame) {
    for (let child = frame; child.parentFrame(); child = child.parentFrame()) {
        const element = await child.frameElement().catch(() => null);
        if (!element) return false;
        try {
            if (!await element.evaluate(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                && el.getClientRects().length > 0 && !el.closest('[inert],[aria-hidden="true"]')).catch(() => false)) return false;
        } finally {
            await element.dispose();
        }
    }
    return true;
}

const disposeChoices = choices => Promise.allSettled(choices.map(({ element }) => element.dispose()));
const menuFrames = page => page.frames().filter(frame => onOrigin(frame.url(), menuOrigin));

export async function inspectFichaMenu(page) {
    const frames = [];
    for (const frame of menuFrames(page)) {
        if (!await hostVisible(frame)) continue;
        const menu = await frame.evaluate(() => [...document.querySelectorAll('[id^="divOpcionServicio"],[id^="nivel"],[id^="liBreadNivel"],'
            + '[role="menuitem"],#divSubMenuIzquierda :is(a,button,span)')]
            .flatMap(el => {
                if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.closest('[aria-hidden="true"]')) return [];
                const key = /^(?:nivel[1-4](?:_\d+){1,6}|divOpcionServicio\d+|liBreadNivel(?:Home|\d+))$/.test(el.id) ? el.id : undefined;
                const own = [...el.children].find(child => child.matches('span,a,button')) ?? el;
                const labels = [own.getAttribute('aria-label'), own.firstChild?.nodeType === Node.TEXT_NODE ? own.firstChild.textContent : null, own.innerText];
                const allowed = /^(?:Empresas|Personas|(?:Ir al )?Inicio|(?:(?:Mi|Mis) )?(?:RUC|datos del RUC)(?: y otros registros)?|Registro Único de Contribuyentes|(?:Reporte certificado de (?:la )?)?Ficha (?:del )?RUC)$/i;
                const label = labels.map(item => item?.replace(/\s+/g, ' ').trim()).find(item => item && allowed.test(item));
                return key || label ? [{ ...(key && { selector: '#' + key }), ...(label && { rotulo: label }),
                    ...(el.hasAttribute('aria-expanded') && { expandido: el.getAttribute('aria-expanded') === 'true' }) }] : [];
            }).slice(0, 45)).catch(() => []);
        frames.push({ contexto: frame.parentFrame() ? 'marco' : 'pagina', controles: menu });
    }
    return frames;
}

async function elements(frame, query, ...args) {
    const list = await frame.evaluateHandle(query, ...args).catch(() => null);
    if (!list) return [];
    try {
        const properties = await list.getProperties();
        return [...properties.entries()].filter(([key]) => /^\d+$/.test(key)).map(([, value]) => value.asElement()).filter(Boolean);
    } finally {
        await list.dispose();
    }
}

async function menuChoices(page, [selector, caption, aliases = [], alternatives], fallback = alternatives ?? null) {
    const choices = [];
    for (const frame of menuFrames(page)) {
        if (!await hostVisible(frame)) continue;
        const handles = await elements(frame, (selector, captions, fallback) => {
            const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
            const labels = new Set(captions.map(normalize));
            const visible = el => el.getClientRects().length > 0
                && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                && !el.closest('[aria-hidden="true"]');
            const restricted = el => el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]');
            const matches = items => [...items].filter(el => visible(el) && !restricted(el)
                && [el.innerText, el.getAttribute('aria-label'), el.title].some(label => label && labels.has(normalize(label))));
            const known = [...document.querySelectorAll(selector)];
            const exact = matches(known);
            if (exact.length || known.some(restricted)) return exact;
            return fallback ? matches(document.querySelectorAll(fallback)) : [];
        }, selector, [caption, ...aliases], fallback);
        if (onOrigin(frame.url(), menuOrigin)) choices.push(...handles.map(element => ({ frame, element })));
        else await Promise.allSettled(handles.map(element => element.dispose()));
    }
    return choices;
}

async function menuState(page, selector) {
    const totals = { present: 0, visible: 0, restricted: 0 };
    for (const frame of menuFrames(page)) {
        if (!await hostVisible(frame)) continue;
        const state = await frame.$$eval(selector, nodes => {
            const visible = nodes.filter(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                && !node.closest('[aria-hidden="true"]'));
            return { present: nodes.length, visible: visible.length, restricted: nodes.filter(node =>
                node.matches(':disabled') || node.closest('[inert],[aria-disabled="true"]')).length };
        }).catch(() => null);
        if (state) for (const key of Object.keys(totals)) totals[key] += state[key];
    }
    return totals;
}

async function checkMenu(page, check) {
    await check?.();
    if (page.isClosed() || !onOrigin(page.url(), menuOrigin)) throw new LabError('La sesión SOL dejó de mostrar el menú oficial.');
    if (!check && ((await officialSessionStatus(page)).loginVisible || await portalRestriction(page))) {
        throw new LabError('SOL mostró un formulario de acceso o una restricción durante la navegación.');
    }
}

async function clickChoice(page, { frame, element }, step, route, check) {
    await checkMenu(page, check);
    const valid = onOrigin(frame.url(), menuOrigin) && await hostVisible(frame) && await element.evaluate((el, captions) => {
        const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
        const labels = new Set(captions.map(normalize));
        return el.isConnected && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
            && !el.matches(':disabled') && !el.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]')
            && [el.innerText, el.getAttribute('aria-label'), el.title].some(label => label && labels.has(normalize(label)));
    }, [step[1], ...(step[2] ?? [])]).catch(() => false);
    if (!valid) throw new MenuRouteError(route, step, 'control_cambio', 'cambió el control antes de pulsar');
    await element.click();
}

async function pollStep(page, route, step, next, { controlTimeout, check, diagnostic, index }) {
    const started = performance.now();
    let waited = false;
    const leaf = route.steps.at(-1);
    const fallback = item => item[3] ?? (item === leaf ? route.leafFallback : null);
    const report = (action, choice, known) => diagnostic({
        etapa: route.name === 'Ficha RUC' ? 'navegacion' : 'menu_t_registro',
        ruta: route.name, paso: index + 1, control: step[1], accion: action,
        ...(choice && { contexto: choice.frame.parentFrame() ? 'marco' : 'pagina', ubicacion: known ? 'selector_conocido' : 'rotulo_en_rama' }),
        cargaTardia: waited, esperaMs: Math.round(performance.now() - started),
    });
    do {
        await checkMenu(page, check);
        if (next) {
            const children = await menuChoices(page, next, fallback(next));
            await disposeChoices(children);
            if (children.length > 1) throw new MenuRouteError(route, next, 'control_ambiguo', 'hay varias coincidencias para');
            if (children.length === 1) {
                if ((await menuState(page, step[0])).restricted) {
                    throw new MenuRouteError(route, step, 'control_restringido', 'el control está deshabilitado para');
                }
                report('hijo_ya_visible');
                return;
            }
        }
        const choices = await menuChoices(page, step, fallback(step));
        try {
            if (choices.length > 1) throw new MenuRouteError(route, step, 'control_ambiguo', 'hay varias coincidencias para');
            if (choices.length === 1) {
                const [choice] = choices;
                const state = await choice.element.evaluate((el, selector) => ({
                    known: el.matches(selector), expanded: el.closest('[aria-expanded]')?.getAttribute('aria-expanded'),
                    busy: Boolean(el.closest('[aria-busy="true"]')),
                }), step[0]);
                if (next && state.expanded === 'true') {
                    report(state.busy ? 'rama_cargando' : 'rama_abierta');
                    return;
                }
                const elapsed = performance.now() - started;
                const settle = next && !state.expanded && elapsed < Math.min(menuTiming.branchSettle, controlTimeout);
                if (!state.busy && !settle) {
                    if (!state.known && (await menuState(page, step[0])).restricted) {
                        throw new MenuRouteError(route, step, 'control_restringido', 'el control conocido está deshabilitado para');
                    }
                    await clickChoice(page, choice, step, route, check);
                    report(state.known ? 'selector' : 'rotulo_exacto', choice, state.known);
                    return;
                }
            }
        } finally {
            await disposeChoices(choices);
        }
        const remaining = controlTimeout - (performance.now() - started);
        if (remaining <= 0) break;
        waited = true;
        await delay(Math.min(menuTiming.poll, remaining));
    } while (true);
    const state = await menuState(page, step[0]);
    diagnostic({ etapa: 'control_menu_no_confirmado', ruta: route.name, paso: index + 1, control: step[1],
        presentes: state.present, visibles: state.visible, deshabilitados: state.restricted, esperaMs: Math.round(performance.now() - started) });
    if (state.restricted) throw new MenuRouteError(route, step, 'control_restringido', 'el control está deshabilitado para');
    const reason = !state.present ? 'control_no_detectado' : !state.visible ? 'control_oculto' : 'control_no_utilizable';
    throw new MenuRouteError(route, step, reason,
        state.present ? 'el selector conocido no quedó utilizable para' : 'no se encontró el control esperado para');
}

export async function navigateMenu(page, route, { check, diagnostic = () => {},
    controlTimeout = menuTiming.control } = {}) {
    const options = { check, diagnostic, controlTimeout };
    await checkMenu(page, check);
    if (route.restoreHome) {
        const visibleBranch = await menuChoices(page, route.steps[1]);
        await disposeChoices(visibleBranch);
        if (!visibleBranch.length) {
            const choices = await menuChoices(page, homeStep);
            try {
                if (choices.length > 1) throw new MenuRouteError(route, homeStep, 'control_ambiguo', 'hay más de un control');
                if (choices.length === 1) {
                    await clickChoice(page, choices[0], homeStep, route, check);
                    diagnostic({ etapa: 'retorno_inicio', ruta: route.name });
                }
            } finally {
                await disposeChoices(choices);
            }
        }
    }
    try {
        for (const [index, step] of route.steps.entries()) {
            await pollStep(page, route, step, route.steps[index + 1], { ...options, index });
        }
    } catch (error) {
        if (route.name === 'Ficha RUC' && error instanceof MenuRouteError) {
            await checkMenu(page, check);
            diagnostic({ etapa: 'inspeccion_menu_sin_ficha', marcos: await inspectFichaMenu(page) });
        }
        throw error;
    }
}
