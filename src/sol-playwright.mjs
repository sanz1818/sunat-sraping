import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readFichaPdf } from './beneficiario-data.mjs';
import { extractCertifiedFicha } from './beneficiario-pdf.mjs';
import { validateFichaRuc } from './download.mjs';
import { LabError } from './session.mjs';
import { applicationFrame, applicationOrigin as fichaOrigin, fichaControls, fichaMenu, menuOrigin } from './sol-catalog.mjs';

const entryUrl = 'https://www.sunat.gob.pe/sol.html';
const entryOrigin = new URL(entryUrl).origin;
const loginOrigin = 'https://api-seguridad.sunat.gob.pe';
const publicEntry = 'a[href="javascript:tramiteConsulta()"]';
const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

function playwright() {
    const require = createRequire(import.meta.url);
    try {
        return require('playwright');
    } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        return require(join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime',
            'dependencies', 'node', 'node_modules', 'playwright'));
    }
}

async function clickVerified(page, origin, selector, label) {
    if (new URL(page.url()).origin !== origin) throw new LabError('Cambió el origen del menú.');
    const control = page.locator(selector);
    await control.waitFor({ state: 'visible', timeout: 12_000 });
    if (await control.count() !== 1 || normalize(await control.innerText()) !== normalize(label)
        || new URL(page.url()).origin !== origin) throw new LabError('El control de consulta no coincide con el rótulo observado.');
    await control.click({ timeout: 5_000, noWaitAfter: true });
}

async function verifyCompany(page, ruc) {
    for (const [index, [selector, label]] of fichaMenu.steps.entries()) {
        const next = fichaMenu.steps[index + 1];
        if (next && await page.locator(next[0]).isVisible()) continue;
        if (next && await page.locator(selector).evaluate(el => el.closest('[aria-expanded]')?.getAttribute('aria-expanded') === 'true',
            undefined, { timeout: 12_000 })) continue;
        await clickVerified(page, menuOrigin, selector, label);
    }
    const iframe = await page.waitForSelector(applicationFrame, { state: 'visible', timeout: 12_000 });
    const ficha = await iframe.contentFrame();
    if (!ficha) throw new LabError('El marco de la Ficha RUC no está disponible.');
    await ficha.waitForURL(url => url.origin === fichaOrigin, { timeout: 12_000 });
    const heading = ficha.locator(fichaControls.rucHeading + ':visible').filter({ hasText: /\bRUC\s*:\s*\d{11}\b/i });
    await heading.first().waitFor({ state: 'visible', timeout: 12_000 });
    if (await heading.count() !== 1 || new URL(ficha.url()).origin !== fichaOrigin
        || new URL(page.url()).origin !== menuOrigin
        || (await heading.innerText()).match(/\bRUC\s*:\s*(\d{11})\b/i)?.[1] !== ruc) {
        throw new LabError('La empresa autenticada no coincide de forma única con el certificado piloto.');
    }
}

async function waitForAccess(page, timeout, needsMenu) {
    const deadline = Date.now() + timeout;
    do {
        if (page.isClosed()) throw new LabError('Se cerró la ventana dedicada de Playwright.');
        const url = new URL(page.url());
        if (url.href !== 'about:blank' && ![entryOrigin, menuOrigin, loginOrigin].includes(url.origin)) {
            const indicator = url.protocol === 'https:' && /(^|\.)sunat\.gob\.pe$/.test(url.hostname)
                ? url.origin : url.protocol;
            throw new LabError('El acceso salió de los orígenes HTTPS verificados de SUNAT (' + indicator + ').');
        }
        const login = url.origin === loginOrigin && await page.locator('#txtContrasena').isVisible().catch(() => false);
        const menu = url.origin === menuOrigin && /\/MenuInternet\.htm$/i.test(url.pathname)
            && await page.locator(fichaMenu.steps[0][0]).isVisible().catch(() => false);
        if (menu && new URL(page.url()).origin === menuOrigin) return 'menu';
        if (!needsMenu && login && new URL(page.url()).origin === loginOrigin) return 'login';
        await delay(500);
    } while (Date.now() < deadline);
    throw new LabError(needsMenu ? 'No se confirmó el menú autenticado de SUNAT en cinco minutos.' : 'No se confirmó la pantalla oficial de acceso de SUNAT.');
}

async function run([pdf, extra]) {
    if (!pdf || extra) throw new LabError('Uso: node src/sol-playwright.mjs <ficha-ruc-certificada.pdf> | --comprobar-portada');
    const onlyPublic = pdf === '--comprobar-portada';
    const company = onlyPublic ? null : extractCertifiedFicha(await readFichaPdf(pdf)).empresa;
    if (company) await validateFichaRuc(pdf, company.ruc.valor);
    const { chromium } = playwright();
    const browser = await chromium.launch({ channel: 'chrome', headless: false });
    let phase = 'verificación de la portada';
    try {
        const context = await browser.newContext();
        const page = await context.newPage();
        const response = await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        if (!response?.ok() || page.url() !== entryUrl) throw new LabError('No se verificó la portada HTTPS de SUNAT.');
        const entry = page.locator(publicEntry);
        if (await entry.count() !== 1 || !await entry.isVisible() || (await entry.innerText()).trim() !== 'Ingresar') {
            throw new LabError('Cambió el control visible de Mis trámites y consultas.');
        }
        console.log('Portada oficial HTTPS y enlace de acceso confirmados.');
        phase = 'apertura del acceso oficial';
        const [sol] = await Promise.all([
            page.waitForEvent('popup', { timeout: 20_000 }),
            clickVerified(page, entryOrigin, publicEntry, 'Ingresar'),
        ]);
        const access = await waitForAccess(sol, 25_000, false);
        if (onlyPublic) {
            if (access !== 'login') throw new LabError('La prueba pública requiere un contexto dedicado sin sesión.');
            console.log('Origen oficial de autenticación y formulario visible confirmados.');
            return;
        }
        await sol.bringToFront();
        console.log('Ventana dedicada de Playwright abierta desde la portada oficial. Acceso manual en Chrome.');
        phase = 'espera de acceso manual';
        if (access !== 'menu') await waitForAccess(sol, 5 * 60_000, true);
        if (await sol.locator('input[type="password"]:visible').count()) throw new LabError('SUNAT sigue mostrando el formulario de autenticación.');
        phase = 'verificación de la empresa en la Ficha RUC';
        await verifyCompany(sol, company.ruc.valor);
        console.log('Sesión HTTPS y RUC piloto confirmados.');
        phase = 'identificación de candidatos en el menú';
        const menu = await sol.locator('#divSubMenuIzquierda [id^="nivel"]:visible').evaluateAll(nodes => nodes
            .filter(node => /^nivel[1-4]_\d+(?:_\d+)*$/.test(node.id) && node.children.length <= 2)
            .map(node => ({ id: node.id, title: node.innerText.trim() }))
            .filter(node => node.title.length <= 100 && /declaraciones|informativas|consulta general|1605|3800|beneficiario final/i.test(node.title)));
        console.log(JSON.stringify({ controlesCandidatos: menu }));
    } catch (error) {
        if (error instanceof LabError) throw error;
        throw new LabError('Playwright se detuvo durante la ' + phase + (error.name === 'TimeoutError' ? ' por tiempo agotado.' : '.'));
    } finally {
        await browser.close();
    }
}

try {
    await run(process.argv.slice(2));
} catch (error) {
    // Los errores de Playwright pueden incluir URLs de sesión o contenido de la página.
    console.error(error instanceof LabError ? error.message : 'No se completó la prueba de Playwright. Revisa el paso inmediatamente anterior.');
    process.exitCode = 1;
}
