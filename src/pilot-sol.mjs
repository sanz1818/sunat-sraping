import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withBrowser } from './browser.mjs';
import { isOfficialSunat, linkedSolPages, officialSessionStatus, onOrigin, openOfficialAccess, solSurfaceKind } from './navigation.mjs';
import { SolSession } from './sol-session.mjs';
import { LabError } from './session.mjs';
import { menuOrigin } from './sol-catalog.mjs';
import { createAssistedAccessCheck, portalAccessRestriction, rejectedCredentials } from './sol-restrictions.mjs';
import { accessFormState, observeAccessBootstrap, observeAccessForm } from './sol-access-trace.mjs';

export { portalRestriction } from './sol-restrictions.mjs';

const loginOrigin = 'https://api-seguridad.sunat.gob.pe';
const loginFields = ['#txtRuc', '#txtUsuario', '#txtContrasena'];

export class SolAccessError extends LabError {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}

function diagnostic(data) {
    console.error('[SOL] ' + JSON.stringify(data));
}

function backendRequest(backend, signal, request) {
    const failure = new LabError(request.cobertura ? 'Backend: no se pudo consultar la cobertura del almacén SOL.'
        : request.ruc ? 'Backend: falta una credencial SOL activa, única y legible para la empresa.'
            : 'Backend: no se confirmó la configuración, conexión o estructura del almacén SOL.');
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const child = fork(new URL('./backend-credential.mjs', import.meta.url), {
            cwd: backend, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        const timeout = setTimeout(() => child.kill(), 20_000);
        const abort = () => child.kill();
        signal.addEventListener('abort', abort, { once: true });
        child.once('message', result => result ? resolve(result) : reject(failure));
        child.once('error', () => reject(failure));
        child.once('exit', () => reject(failure));
        child.once('close', () => {
            clearTimeout(timeout);
            signal.removeEventListener('abort', abort);
        });
        child.send({ backend, ...request }, error => { if (error) reject(failure); });
    });
}

export async function verifyCredentialStorage(backend, rucs = [], signal = new AbortController().signal) {
    await backendRequest(backend, signal, { verificar: true });
    for (const ruc of rucs) await backendRequest(backend, signal, { verificar: true, ruc });
    return rucs.length;
}

export function readCredentialCoverage(backend, rucs) {
    return backendRequest(backend, new AbortController().signal, { cobertura: rucs });
}

export async function checkPilotFichaSession(session, check) {
    await check();
    if (!session.authenticated || session.page.isClosed() || !isOfficialSunat(session.page.url())) {
        throw new LabError('La sesión de la empresa se cerró o perdió su origen oficial.');
    }
    for (const candidate of await linkedSolPages(session.page)) {
        if ((await officialSessionStatus(candidate)).loginVisible) {
            throw new LabError('SUNAT volvió a mostrar el formulario de acceso durante la operación de Ficha RUC.');
        }
    }
}

async function findLoginFrame(page, check, signal) {
    const deadline = Date.now() + 20_000;
    do {
        await check();
        const frames = [];
        for (const frame of page.frames().filter(frame => onOrigin(frame.url(), loginOrigin))) {
            const complete = await frame.evaluate(selectors => selectors.every(selector => {
                const field = document.querySelector(selector);
                return field instanceof HTMLInputElement && !field.disabled
                    && field.checkVisibility({ visibilityProperty: true, opacityProperty: true });
            }), loginFields).catch(() => false);
            if (complete) frames.push(frame);
        }
        if (frames.length > 1) throw new LabError('Autenticación SOL: se detectaron dos formularios de acceso.');
        if (frames.length === 1) return frames[0];
        if (Date.now() >= deadline) break;
        await delay(250, undefined, { signal });
    } while (true);
    throw new LabError('Autenticación SOL: no se encontró el formulario completo en el origen autorizado.');
}

export async function waitForPilotMenu(page, ruc, check, signal, { timeout = 45_000, report = diagnostic } = {}) {
    const deadline = Date.now() + timeout;
    let last = '';
    let form = false;
    let menuOriginSeen = false;
    do {
        await check();
        const pages = await linkedSolPages(page);
        if (!pages.length) throw new SolAccessError('Autenticación SOL: se cerró el contexto tras el único envío.', 'acceso_interrumpido');
        const sessions = [];
        form = false;
        menuOriginSeen = false;
        for (const candidate of pages.filter(candidate => isOfficialSunat(candidate.url()))) {
            const session = new SolSession(page.browserContext(), candidate, ruc);
            const status = await session.status();
            form ||= status === 'acceso_pendiente';
            menuOriginSeen ||= onOrigin(candidate.url(), menuOrigin);
            if (status === 'menu_autenticado') sessions.push(session);
        }
        const state = { etapa: 'retorno_acceso', ventanas: pages.length, formularioVisible: form, menuVisible: sessions.length,
            tipos: [...new Set(pages.map(candidate => solSurfaceKind(candidate.url())))].sort() };
        const signature = JSON.stringify(state);
        if (signature !== last) { report(state); last = signature; }
        if (sessions.length > 1) throw new LabError('Autenticación SOL: se detectaron dos menús autenticados.');
        if (sessions.length === 1) {
            sessions[0].authenticated = true;
            return sessions[0];
        }
        if (Date.now() >= deadline) break;
        await delay(250, undefined, { signal });
    } while (true);
    const outcome = form ? 'el formulario siguió visible después de enviar el acceso'
        : menuOriginSeen ? 'SUNAT redirigió al origen del menú sin mostrar un control autenticado'
            : 'no se observó la redirección a un menú autenticado';
    throw new SolAccessError('Autenticación SOL: ' + outcome + '. Se hizo un único envío y el resultado quedó sin confirmar.',
        'respuesta_sin_confirmar');
}

export async function submitVerifiedForm(login, values, check, onReady = () => {}, activate, onCommit = () => {}) {
    await check();
    if (!onOrigin(login.url(), loginOrigin)) throw new LabError('Autenticación SOL: cambió el origen del formulario.');
    const loaded = await login.waitForFunction(() => document.readyState === 'complete', { timeout: 10_000 }).catch(error => {
        if (error.name !== 'TimeoutError') throw error;
        return null;
    });
    await loaded?.dispose();
    await check();
    if (!loaded) throw new LabError('Autenticación SOL: el documento de acceso no terminó de cargar dentro del plazo.');
    for (const [index, value] of values.entries()) {
        await check();
        if (!onOrigin(login.url(), loginOrigin)) throw new LabError('Autenticación SOL: cambió el origen del formulario.');
        const state = await login.$eval(loginFields[index], (field, expected) => {
            if (field.disabled || field.readOnly || !field.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 'inutilizable';
            return field.value === expected ? 'correcto' : field.value ? 'ocupado' : 'vacio';
        }, value);
        if (state === 'vacio') await login.type(loginFields[index], value);
        else if (state !== 'correcto') throw new LabError('Autenticación SOL: un campo no estaba disponible para completar el acceso.');
    }
    await check();
    const fieldsIntact = () => onOrigin(login.url(), loginOrigin) && login.evaluate((selectors, expected) => selectors.every((selector, index) => {
        const field = document.querySelector(selector);
        return field instanceof HTMLInputElement && !field.disabled && !field.readOnly && field.value === expected[index];
    }), loginFields, values);
    if (!await fieldsIntact()) throw new LabError('Autenticación SOL: el formulario no conservó los campos antes del envío.');
    if (!activate) {
        onCommit();
        await login.evaluate(selectors => {
            const field = document.activeElement;
            if (selectors.some(selector => field === document.querySelector(selector))) field.blur();
        }, loginFields);
        await check();
        if (!await fieldsIntact()) throw new LabError('Autenticación SOL: un campo cambió al perder el foco.');
    }
    const submit = await login.$('#btnAceptar');
    try {
        if (!submit || !onOrigin(login.url(), loginOrigin)
            || !await submit.evaluate(el => document.readyState === 'complete' && el.isConnected && el.checkVisibility()
                && !el.matches(':disabled') && !el.closest('[inert],[aria-disabled="true"]'))) {
            throw new LabError('Autenticación SOL: cambió el control de envío.');
        }
        await onReady();
        if (activate) await activate(submit);
        else await submit.click();
    } finally {
        await submit?.dispose().catch(() => {});
    }
}

export async function withPilotSol(backend, ruc, signal, run, { deferFicha = false, assistedWindows = false } = {}) {
    signal.throwIfAborted();
    return withBrowser(false, async (browser, context) => {
        const close = () => { void browser.close().catch(() => {}); };
        signal.addEventListener('abort', close, { once: true });
        let stopped;
        let page;
        let timer;
        let inspection = false;
        let sent = false;
        let trace;
        let manualClicked = false;
        let phase = 'Autenticación SOL';
        const bootstrap = observeAccessBootstrap();
        const stop = reason => {
            stopped ??= reason === 'credenciales_rechazadas'
                ? new SolAccessError('Autenticación SOL: SUNAT indicó que las credenciales eran incorrectas.', reason)
                : new SolAccessError(phase + ': SUNAT detuvo la operación por ' + reason + '.', 'restriccion_sol');
            close();
        };
        const checkSession = () => {
            signal.throwIfAborted();
            if (stopped) throw stopped;
        };
        const checkAssisted = assistedWindows && createAssistedAccessCheck(() => linkedSolPages(page), { check: checkSession, signal });
        const check = async () => {
            checkSession();
            const restriction = checkAssisted && sent ? await checkAssisted()
                : await portalAccessRestriction(await linkedSolPages(page), Boolean(run && sent && phase === 'Autenticación SOL'));
            if (restriction) stop(restriction);
            checkSession();
        };
        const onResponse = response => {
            if (isOfficialSunat(response.url()) && ['document', 'xhr', 'fetch'].includes(response.request().resourceType())
                && [401, 403, 429, 503].includes(response.status())) stop('respuesta HTTP ' + response.status());
        };
        const monitor = (candidate, observeResponses = true) => {
            if (observeResponses) candidate.on('response', onResponse);
            candidate.on('dialog', dialog => {
                const message = dialog.message().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
                stop(sent && phase === 'Autenticación SOL' && candidate.frames().some(frame => onOrigin(frame.url(), loginOrigin))
                    && rejectedCredentials.test(message) ? 'credenciales_rechazadas' : 'un aviso del portal');
            });
            candidate.on('popup', child => monitor(child));
        };
        try {
            signal.throwIfAborted();
            page = await openOfficialAccess(context, onResponse, { onAccessPage: bootstrap.observe });
            monitor(page, false);
            timer = setInterval(async () => {
                if (inspection || stopped) return;
                inspection = true;
                try { await check(); } catch { /* El flujo principal informa la causa. */ }
                finally { inspection = false; }
            }, 350);
            const login = await findLoginFrame(page, check, signal);
            diagnostic({ etapa: 'formulario_acceso', contexto: login.parentFrame() ? 'marco' : 'pagina',
                ...await accessFormState(login, loginFields) });
            const credential = await backendRequest(backend, signal, { ruc });
            trace = await observeAccessForm(page, login, loginFields, () => { if (!run) sent = manualClicked = true; });
            const activate = run ? undefined : async () => {
                diagnostic({ etapa: 'espera_clic_manual', segundos: 150 });
                const deadline = Date.now() + 150_000;
                while (!manualClicked && Date.now() < deadline) {
                    await check();
                    await delay(250, undefined, { signal });
                }
                if (!manualClicked) throw new LabError('Autenticación SOL: no se observó el clic manual autorizado.');
            };
            await submitVerifiedForm(login, [ruc, credential.usuario, credential.password], check, async () => {
                diagnostic({ etapa: 'control_acceso_listo', ...await accessFormState(login, loginFields) });
                bootstrap.markActivation();
                trace.arm();
                if (run) sent = true;
            }, activate, trace.arm);
            diagnostic({ etapa: 'acceso_enviado', modo: run ? 'automatico' : 'manual', camposVerificados: true });
            const session = await waitForPilotMenu(page, ruc, check, signal);
            diagnostic({ etapa: 'transporte_acceso', modo: run ? 'automatico' : 'manual', ...trace.finish() });
            trace = undefined;
            diagnostic({ etapa: 'carga_acceso', ...bootstrap.finish() });
            if (!run) return { estado: 'menu_autenticado', modo: 'manual' };
            phase = 'Navegación de Ficha RUC';
            await check();
            const verifyFicha = async () => {
                const ficha = await session.verifyCompany({ check, diagnostic });
                diagnostic({ etapa: 'ruc_visible_verificado' });
                return ficha;
            };
            const ficha = deferFicha ? null : await verifyFicha();
            phase = 'Consulta documental';
            const checkDocumentSession = async () => {
                await check();
                if (await session.status() !== 'menu_autenticado') {
                    throw new LabError('La sesión de la empresa dejó de mostrar el menú autenticado.');
                }
            };
            const result = await run({ browser, context, page: session.page, ficha, check: checkDocumentSession,
                checkFicha: () => checkPilotFichaSession(session, check), diagnostic, verifyFicha,
                setPhase: value => { phase = value; } });
            await check();
            return result;
        } catch (error) {
            if (stopped) throw stopped;
            signal.throwIfAborted();
            if (page) await check();
            if (error instanceof SolAccessError) throw error;
            if (phase === 'Autenticación SOL' && sent && !(error instanceof LabError)) {
                throw new SolAccessError('Autenticación SOL: la comunicación se interrumpió después del único intento de envío.', 'acceso_interrumpido');
            }
            if (error instanceof LabError) {
                if (/^(?:Autenticación SOL|Navegación de Ficha RUC|Descarga de Ficha RUC|Backend):/.test(error.message)) throw error;
                throw new LabError(phase + ': ' + error.message);
            }
            throw new LabError(phase + ': la sesión se interrumpió o cambió un control esperado.');
        } finally {
            if (trace) diagnostic({ etapa: 'transporte_acceso', modo: run ? 'automatico' : 'manual', ...trace.finish() });
            const load = bootstrap.finish();
            if (load) diagnostic({ etapa: 'carga_acceso', ...load });
            clearInterval(timer);
            signal.removeEventListener('abort', close);
        }
    });
}
