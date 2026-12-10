import { setTimeout as delay } from 'node:timers/promises';
import { maximizeWindow, withBrowser } from './browser.mjs';
import { openOfficialFichaRuc, readOfficialRuc } from './ficha-ruc.mjs';
import { isOfficialSunat, linkedSolPages, officialSessionStatus, openOfficialAccess, solSurfaceKind } from './navigation.mjs';
import { LabError } from './session.mjs';
import { menuOrigin } from './sol-catalog.mjs';
import { createAssistedAccessCheck, portalAccessRestriction } from './sol-restrictions.mjs';


export class SolSession {
    constructor(context, page, expectedRuc) {
        if (page.browserContext() !== context || (expectedRuc !== undefined && !/^\d{11}$/.test(expectedRuc))) {
            throw new LabError('El contexto o el RUC autorizado del piloto no es válido.');
        }
        this.page = page;
        this.expectedRuc = expectedRuc;
        this.authenticated = false;
        this.companyVerified = false;
    }

    async status() {
        if (this.page.isClosed()) return 'ventana_cerrada';
        const url = this.page.url();
        if (url === 'about:blank') return 'menu_no_confirmado';
        if (!isOfficialSunat(url)) return 'origen_no_verificado';
        const signals = await officialSessionStatus(this.page);
        if (signals.loginVisible) return this.authenticated ? 'sesion_expirada' : 'acceso_pendiente';
        if (signals.authenticated && new URL(this.page.url()).origin === menuOrigin) return 'menu_autenticado';
        return 'menu_no_confirmado';
    }

    async waitForAccess({ timeout = 15 * 60_000, onIntervention, check = async () => {} } = {}) {
        const deadline = Date.now() + timeout;
        let notified = false;
        do {
            await check();
            const state = await this.status();
            if (state === 'menu_autenticado') {
                this.authenticated = true;
                return;
            }
            if (state === 'acceso_pendiente' || state === 'sesion_expirada') {
                this.companyVerified = false;
                if (!onIntervention) throw new LabError('SUNAT mostró el formulario de acceso en el origen oficial. No hay una sesión de empresa reutilizable en este contexto.');
                if (!notified) {
                    onIntervention(state);
                    notified = true;
                }
            } else if (state !== 'menu_no_confirmado') {
                throw new LabError('Se detuvo SOL porque la ventana se cerró o su origen dejó de estar verificado.');
            }
            await delay(250);
        } while (Date.now() < deadline);
        throw new LabError('SUNAT no mostró un menú autenticado dentro del tiempo de espera.');
    }

    async verifyCompany(options) {
        if (!this.expectedRuc || await this.status() !== 'menu_autenticado') {
            throw new LabError('Se requiere una sesión autenticada y un RUC esperado para verificar la empresa.');
        }
        this.companyVerified = false;
        const ficha = await openOfficialFichaRuc(this.page, options);
        if (await readOfficialRuc(ficha) !== this.expectedRuc) throw new LabError('La Ficha RUC abierta no coincide con la empresa piloto.');
        this.companyVerified = true;
        return ficha;
    }

    async assertCompany() {
        if (!this.companyVerified || await this.status() !== 'menu_autenticado') {
            this.companyVerified = false;
            throw new LabError('La sesión de la empresa dejó de estar verificada. Se requiere volver a cotejar el RUC.');
        }
    }
}

export async function withOfficialSession(run, { expectedRuc, onIntervention, timeout, onManualEntry,
    allowContactDeferral = Boolean(expectedRuc), assistedWindows = false } = {}) {
    return withBrowser(false, async (browser, context) => {
        const diagnostic = data => console.error('[SOL] ' + JSON.stringify(data));
        let transportError;
        let watchingAccess = true;
        const onResponse = response => {
            if (!watchingAccess || response.request().resourceType() !== 'document' || !isOfficialSunat(response.url())) return;
            const http = response.status();
            diagnostic({ etapa: 'respuesta_documento_acceso', destino: solSurfaceKind(response.url()), http,
                setCookiePresente: Object.hasOwn(response.headers(), 'set-cookie') });
            if ([401, 403, 429, 502, 503].includes(http)) transportError ??= http;
        };
        const page = await openOfficialAccess(context, onResponse, { onManualEntry, diagnostic });
        await maximizeWindow(page);
        const session = new SolSession(context, page, expectedRuc);
        const checkTransport = () => {
            if (transportError) throw new LabError('SUNAT devolvió HTTP ' + transportError + ' durante el acceso SOL.');
        };
        const checkAssisted = assistedWindows && createAssistedAccessCheck(() => linkedSolPages(page), { check: checkTransport });
        const checkAccess = async () => {
            checkTransport();
            const restriction = checkAssisted ? await checkAssisted() : await portalAccessRestriction([page], allowContactDeferral);
            if (restriction) throw new LabError('SOL detuvo el acceso por ' + restriction + '.');
            checkTransport();
        };
        await session.waitForAccess({ onIntervention, timeout, check: checkAccess });
        await checkAccess();
        watchingAccess = false;
        const checkFichaAccess = checkAssisted ? async () => {
            await checkAccess();
            if (page.isClosed() || !onOrigin(page.url(), menuOrigin) || (await officialSessionStatus(page)).loginVisible) {
                throw new LabError('La sesión SOL dejó de estar disponible para Ficha RUC.');
            }
        } : undefined;
        const ficha = expectedRuc ? await session.verifyCompany({ check: checkFichaAccess }) : null;
        if (ficha) await session.assertCompany();
        return run({ browser, context, page, ficha, session, checkFichaAccess });
    });
}
