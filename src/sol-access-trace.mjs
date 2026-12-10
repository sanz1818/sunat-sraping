import { randomUUID } from 'node:crypto';
import { isOfficialSunat, solSurfaceKind } from './navigation.mjs';

const browserEvents = new Set(['pointer_control', 'pointer_otro', 'clic_control', 'clic_otro', 'submit', 'invalid', 'cambio', 'perdida_foco']);
const accessResources = new Set(['document', 'fetch', 'xhr', 'preflight', 'ping']);
const initializationResources = new Set(['script', 'xhr', 'fetch', 'preflight']);

export async function accessFormState(frame, selectors) {
    return frame.evaluate(selectors => {
        const control = document.querySelector('#btnAceptar');
        const fields = selectors.map(selector => document.querySelector(selector));
        const forms = new Set([control, ...fields].map(element => element?.form).filter(Boolean));
        const invalid = [...forms].flatMap(form => [...form.elements])
            .filter(element => element.willValidate && !element.validity.valid);
        return {
            documento: document.readyState,
            control: !control ? 'ausente' : control.type === 'submit' ? 'submit' : 'otro',
            formularioAsociado: Boolean(control?.form),
            omiteValidacionNativa: Boolean(control?.formNoValidate || control?.form?.noValidate),
            camposInvalidos: invalid.filter(element => fields.includes(element)).length,
            otrosControlesInvalidos: invalid.filter(element => !fields.includes(element)).length,
        };
    }, selectors).catch(() => ({ documento: 'no_observado' }));
}

export function observeAccessBootstrap() {
    const pages = new Set();
    const problems = new Map();
    let phase = 'antes_activacion';
    let omitted = 0;
    let finished = false;
    const record = (kind, detail) => {
        const key = JSON.stringify([phase, kind, detail]);
        const entry = problems.get(key);
        if (entry) entry.total++;
        else if (problems.size < 32) problems.set(key, { fase: phase, clase: kind, ...detail, total: 1 });
        else omitted++;
    };
    const resource = (request, outcome) => {
        const type = request.resourceType();
        if (!initializationResources.has(type)) return;
        record('recurso', { tipo: type, destino: solSurfaceKind(request.url()), resultado: outcome });
    };
    const onResponse = response => {
        if (response.status() >= 400) resource(response.request(), response.status());
    };
    const onFailure = request => resource(request, 'interrumpido');
    const onError = error => {
        const type = String(error).match(/\b(?:ReferenceError|TypeError|SyntaxError|RangeError|AggregateError)\b/)?.[0];
        record('javascript', { tipo: type ?? 'otro' });
    };
    const onConsole = message => {
        if (message.type() !== 'error') return;
        const value = message.text();
        if (/content security policy/i.test(value)) record('seguridad_navegador', { tipo: 'CSP' });
        else if (/\bCORS\b|cross-origin request blocked/i.test(value)) record('seguridad_navegador', { tipo: 'CORS' });
    };
    const observe = page => {
        if (finished || pages.has(page)) return;
        pages.add(page);
        page.on('response', onResponse).on('requestfailed', onFailure).on('pageerror', onError)
            .on('console', onConsole).on('popup', observe);
    };
    return {
        observe,
        markActivation: () => { phase = 'desde_activacion'; },
        finish: () => {
            if (finished) return;
            finished = true;
            for (const page of pages) {
                page.off('response', onResponse).off('requestfailed', onFailure).off('pageerror', onError)
                    .off('console', onConsole).off('popup', observe);
            }
            return { ventanasObservadas: pages.size, incidencias: [...problems.values()], incidenciasOmitidasPorLimite: omitted };
        },
    };
}

export async function observeAccessForm(page, frame, fields, onClick = () => {}) {
    const prefix = '[SOL-ENVIO-' + randomUUID() + '] ';
    const events = [];
    const requests = new Map();
    const pages = new Set();
    let omittedRequests = 0;
    let active = false;
    const onConsole = message => {
        if (!active || !message.text().startsWith(prefix)) return;
        const [event, trusted, focus] = message.text().slice(prefix.length).split(' ');
        if (!browserEvents.has(event) || !['0', '1'].includes(trusted) || !['0', '1'].includes(focus)) return;
        if (events.length < 32) events.push({ evento: event, confiable: trusted === '1', foco: focus === '1' });
        if (event === 'clic_control' && trusted === '1') onClick();
    };
    const onRequest = request => {
        const type = request.resourceType();
        const method = request.method();
        if (!active || !isOfficialSunat(request.url()) || (!accessResources.has(type) && method !== 'OPTIONS')) return;
        if (requests.size >= 64) {
            omittedRequests++;
            return;
        }
        const source = request.frame();
        const scope = source === frame ? 'formulario' : !source ? 'sin_marco'
            : source.page() === page ? 'otro_marco' : 'ventana_vinculada';
        requests.set(request, { metodo: method, tipo: type, contexto: scope,
            destino: solSurfaceKind(request.url()), redireccionesPrevias: request.redirectChain().length });
    };
    const onResponse = response => {
        const entry = requests.get(response.request());
        if (entry) entry.http = response.status();
    };
    const onFailure = request => {
        const entry = requests.get(request);
        if (entry) entry.interrumpida = true;
    };
    const observePage = target => {
        if (pages.has(target)) return;
        pages.add(target);
        target.on('request', onRequest).on('response', onResponse).on('requestfailed', onFailure).on('popup', observePage);
    };
    await frame.evaluate((prefix, fields) => {
        const write = (event, name) => console.debug(prefix + name + ' ' + Number(event.isTrusted) + ' ' + Number(document.hasFocus()));
        for (const [eventName, label] of [['pointerdown', 'pointer'], ['click', 'clic']]) {
            window.addEventListener(eventName, event => write(event, label + (event.composedPath().some(node => node.id === 'btnAceptar')
                ? '_control' : '_otro')), true);
        }
        const belongs = node => fields.some(selector => node === document.querySelector(selector));
        const sameForm = form => form && (document.querySelector('#btnAceptar')?.form === form
            || fields.some(selector => document.querySelector(selector)?.form === form));
        window.addEventListener('submit', event => {
            if (sameForm(event.target)) write(event, 'submit');
        }, true);
        for (const [name, label] of [['invalid', 'invalid'], ['change', 'cambio'], ['blur', 'perdida_foco']]) {
            window.addEventListener(name, event => {
                if (belongs(event.target) || (name === 'invalid' && sameForm(event.target.form))) write(event, label);
            }, true);
        }
    }, prefix, fields);
    page.on('console', onConsole);
    observePage(page);
    return {
        arm: () => { active = true; },
        finish: () => {
            active = false;
            page.off('console', onConsole);
            for (const target of pages) {
                target.off('request', onRequest).off('response', onResponse).off('requestfailed', onFailure).off('popup', observePage);
            }
            return { eventos: events, solicitudes: [...requests.values()], solicitudesOmitidasPorLimite: omittedRequests };
        },
    };
}
