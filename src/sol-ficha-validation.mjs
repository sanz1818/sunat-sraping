import { setTimeout as delay } from 'node:timers/promises';
import { downloadOfficialFichaRuc } from './ficha-ruc.mjs';
import { isOfficialSunat, linkedSolPages, officialSessionStatus } from './navigation.mjs';
import { LabError } from './session.mjs';
import { inspectFichaMenu } from './sol-menu.mjs';
import { portalRestriction } from './sol-restrictions.mjs';
import { SolSession, withOfficialSession } from './sol-session.mjs';

const report = entry => console.error('[SOL] ' + JSON.stringify(entry));

export function validateFichaInManualSession(folder, expectedRuc, signal, continueValidation) {
    return withOfficialSession(async ({ browser, context, page }) => {
        const session = new SolSession(context, page, expectedRuc);
        let restriction;
        let lastSnapshot = '';
        let nextInspection = 0;
        let stage = 'inspeccion_menu';
        const onDialog = () => { restriction ??= 'aviso del portal'; };
        const onResponse = response => {
            if (isOfficialSunat(response.url()) && ['document', 'xhr', 'fetch'].includes(response.request().resourceType())
                && [401, 403, 429, 503].includes(response.status())) restriction ??= 'respuesta HTTP ' + response.status();
        };
        const observed = new Set();
        const observe = candidate => {
            if (observed.has(candidate)) return;
            observed.add(candidate);
            candidate.on('dialog', onDialog).on('response', onResponse).on('popup', observe);
        };
        const check = async () => {
            signal.throwIfAborted();
            if (page.isClosed()) throw new LabError('Se cerró la sesión dedicada.');
            for (const candidate of await linkedSolPages(page)) {
                observe(candidate);
                if (restriction) throw new LabError('Validación de Ficha RUC detenida por ' + restriction + '.');
                restriction ??= await portalRestriction(candidate);
                if (restriction) throw new LabError('Validación de Ficha RUC detenida por ' + restriction + '.');
            }
            if ((await officialSessionStatus(page)).loginVisible) throw new LabError('La sesión volvió al formulario de acceso.');
            if (stage === 'inspeccion_menu' && Date.now() >= nextInspection) {
                nextInspection = Date.now() + 800;
                const frames = await inspectFichaMenu(page);
                const signature = JSON.stringify(frames);
                if (signature !== lastSnapshot) {
                    lastSnapshot = signature;
                    report({ etapa: stage, marcos: frames });
                }
            }
        };
        try {
            await check();
            const ficha = await session.verifyCompany({ check, diagnostic: report, menuTimeout: 5000,
                onMenuUnavailable: () => report({ etapa: 'espera_apertura_manual', segundos: 150 }) });
            stage = 'descarga_verificada';
            const downloaded = await downloadOfficialFichaRuc(browser, context, page, folder, ficha, expectedRuc, 'ficha-ruc.pdf', check);
            await check();
            report({ etapa: stage, rucCoincide: true, sha256: downloaded.sha256 });
            stage = 'validacion_integral';
            await continueValidation({ browser, context, page, ficha, check, diagnostic: report });
        } catch (error) {
            if (restriction && !page.isClosed()) {
                report({ etapa: 'intervencion_manual', causa: restriction, segundos: 90 });
                for (let i = 0; i < 90 && !page.isClosed() && !signal.aborted; i++) await delay(1000);
            }
            throw error;
        } finally {
            for (const candidate of observed) candidate.off('dialog', onDialog).off('response', onResponse).off('popup', observe);
        }
    }, { timeout: 150_000, allowContactDeferral: true,
        onIntervention: () => report({ etapa: 'ingreso_manual_sin_envio_automatico' }) });
}
