import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBrowser, withBrowser } from './src/browser.mjs';
import { downloadFichaRuc, checkPdfTools, validateFichaRuc } from './src/download.mjs';
import { downloadOfficialFichaRuc } from './src/ficha-ruc.mjs';
import { checkTemplate } from './src/beneficiario-final.mjs';
import { clickControl, inspectPortal, openPortal, FICHA_MENU } from './src/navigation.mjs';
import { SolSession, withOfficialSession } from './src/sol-session.mjs';
import { readFichaPdf } from './src/beneficiario-data.mjs';
import { extractCertifiedFicha } from './src/beneficiario-pdf.mjs';
import { operatorSession, readExpectedRuc, testEntry, LabError } from './src/session.mjs';
import { companyCheck, downloadTRegistroReport } from './src/t-registro.mjs';
import { selectTRegistroCompany } from './src/t-registro-command.mjs';
import { checkBackend, collectIndividualCompany, runOperation, runPilot } from './src/pilot.mjs';
import { runCredentialCoverage } from './src/credential-coverage.mjs';
import { runSolImport } from './src/sol-import.mjs';

const output = fileURLToPath(new URL('./descargas/ficha-ruc/', import.meta.url));
const beneficiaryOutput = fileURLToPath(new URL('./descargas/beneficiario-final/', import.meta.url));
const labourOutput = fileURLToPath(new URL('./descargas/t-registro/', import.meta.url));
const defaultTemplate = fileURLToPath(new URL('./INFORMACION BENEFICIARIO FINAL (1)(1).xlsx', import.meta.url));
const help = 'node scraper.mjs --check-browser | --explorar | --ficha-ruc | --t-registro | --todo\n'
    + 'Para un ambiente de pruebas autorizado, usa --url-pruebas <URL>.\n'
    + 'Para una sesión oficial autorizada, usa --explorar --sol-oficial o --ficha-ruc --sol-oficial.\n'
    + 'node scraper.mjs --ficha-ruc --sol-oficial --avisos-manuales\n'
    + 'node scraper.mjs --t-registro --sol-oficial [--config <operacion-sol.json>] [--empresa <número> | --ruc <RUC>] [--ticket <ticket TR5>] [--entrada-manual]\n'
    + 'node scraper.mjs --beneficiario-final [--plantilla <archivo.xlsx>] [--pdf-ficha <original.pdf>] [--solo-pdf] [--evidencia-estado-civil <archivo.json>]\n'
    + 'node scraper.mjs --auditar-declaraciones --pdf-ficha <original.pdf>\n'
    + 'node scraper.mjs --verificar-credenciales --backend <ruta> [--aprobacion <archivo.json>]\n'
    + 'node scraper.mjs --cobertura-credenciales --backend <ruta> [--autorizaciones <archivo.json>]\n'
    + 'node scraper.mjs --simular-importacion-sol --archivo <archivo.xlsx> --backend <ruta> [--autorizaciones <archivo.json>]\n'
    + 'node scraper.mjs --importar-credenciales-sol --archivo <archivo.xlsx> --backend <ruta> --autorizaciones <archivo.json> --confirmar-plan <id>\n'
    + 'node scraper.mjs --procesar-sol [--config <operacion-sol.json>] [--validar-ficha | --validar-integral [--ruc <RUC>] | --comparar-acceso | --inspeccionar-ficha | --publicar-parcial]\n'
    + 'node scraper.mjs --procesar-sol [--validar-ficha | --estado-civil] --config <operacion-sol.json> --ruc <RUC autorizado>\n'
    + 'node scraper.mjs --procesar-sol --validar-ficha --avisos-manuales --config <operacion-sol.json> --ruc <RUC autorizado>\n'
    + 'node scraper.mjs --procesar-sol --produccion [--config <operacion-sol.json>] [--tamano-lote <30|50>] [--minutos <n>] [--validar-reducido]\n'
    + 'node scraper.mjs --control-sol [--config <operacion-sol.json>]\n'
    + 'node scraper.mjs --piloto --plantilla <archivo.xlsx> --muestra <archivo.xlsx> --aprobacion <archivo.json> --backend <ruta> [--minutos 60]\n'
    + 'node scraper.mjs --progreso-piloto --plantilla <archivo.xlsx> --muestra <archivo.xlsx> --aprobacion <archivo.json>\n'
    + 'node scraper.mjs --lote --plantilla <archivo.xlsx> --muestra <archivo.xlsx> --aprobacion <archivo.json> --aprobacion-piloto <archivo.json> --backend <ruta> [--minutos 60]\n'
    + 'node scraper.mjs --progreso-lote --plantilla <archivo.xlsx> --muestra <archivo.xlsx> --aprobacion <archivo.json> --aprobacion-piloto <archivo.json>';

function notifyAccess(state) {
    console.log(state === 'sesion_expirada' ? 'SUNAT volvió a mostrar el acceso. Continúa manualmente en el mismo Chrome.'
        : 'SUNAT mostró el formulario de acceso. Autoriza sólo la empresa prevista en el Chrome dedicado.');
}

function reportFicha(result) {
    console.log('Ficha RUC verificada por estructura, título y RUC.');
    console.log('Archivo:', resolve(result.path));
    console.log('SHA-256:', result.sha256);
}

async function runBeneficiary(args) {
    const offline = args.includes('--solo-pdf');
    if (args.filter(arg => arg === '--solo-pdf').length > 1) throw new LabError('Indica --solo-pdf una sola vez.');
    args = args.filter(arg => arg !== '--solo-pdf');
    const options = new Map();
    for (let index = 0; index < args.length; index += 2) {
        const [flag, value] = [args[index], args[index + 1]];
        if (!['--plantilla', '--pdf-ficha', '--evidencia-estado-civil'].includes(flag) || !value || options.has(flag)) {
            throw new LabError('Opciones inválidas para --beneficiario-final. Ejecuta --help.');
        }
        options.set(flag, resolve(value));
    }
    const template = options.get('--plantilla') ?? defaultTemplate;
    await checkTemplate(template);
    await checkPdfTools();
    const original = options.get('--pdf-ficha');
    if (offline && !original) throw new LabError('--solo-pdf requiere --pdf-ficha con el original certificado.');
    const civilStatus = options.get('--evidencia-estado-civil');
    if (civilStatus && !offline) throw new LabError('--evidencia-estado-civil requiere --solo-pdf y --pdf-ficha.');
    const expectedRuc = original ? undefined : await readExpectedRuc();
    const result = await collectIndividualCompany(template, beneficiaryOutput,
        { original, expectedRuc, offline, onIntervention: notifyAccess, civilStatus });
    console.log('Expediente generado:', result.folder);
    console.log('Consultas conciliadas:', result.consultasTRegistro, 'de', result.socios);
}

async function runTRegistro([official, ...args]) {
    if (official !== '--sol-oficial') throw new LabError('T-Registro requiere --sol-oficial.');
    const options = new Map();
    const patterns = new Map([['--ruc', /^\d{11}$/], ['--ticket', /^\d+$/], ['--empresa', /^[1-9]\d*$/], ['--config', /^(?!--).+/u]]);
    for (let i = 0; i < args.length;) {
        const [flag, value] = args.slice(i, i + 2);
        if (flag === '--entrada-manual' && !options.has(flag)) {
            options.set(flag, true);
            i++;
            continue;
        }
        if (!value || !patterns.get(flag)?.test(value) || options.has(flag)) throw new LabError('Opciones inválidas de T-Registro. Ejecuta --help.');
        options.set(flag, value);
        i += 2;
    }
    const ruc = await selectTRegistroCompany({ config: options.get('--config'), empresa: options.get('--empresa'), ruc: options.get('--ruc') });
    return withOfficialSession(async sol => {
        console.log('Menú autenticado detectado.');
        const company = new SolSession(sol.context, sol.page, ruc);
        await company.verifyCompany();
        const result = await downloadTRegistroReport(sol, ruc, labourOutput, companyCheck(company), {
            ticket: options.get('--ticket'), onTicket: ticket => console.log('Ticket TR5', ticket),
        });
        console.log('Reporte original TR5:', resolve(result.path));
        console.log('SHA-256:', result.sha256);
    }, { onIntervention: notifyAccess, onManualEntry: options.has('--entrada-manual')
        ? () => console.log('Portada de SUNAT lista. Pulsa una sola vez «Ingresar» en «Mis trámites y consultas».')
        : undefined });
}

async function main([mode, flag, url, ...rest]) {
    if (!mode || mode === '--help') {
        console.log(help);
        return;
    }
    if (mode === '--beneficiario-final') {
        return runBeneficiary([flag, url, ...rest].filter(value => value !== undefined));
    }
    if (mode === '--t-registro') return runTRegistro([flag, url, ...rest].filter(value => value !== undefined));
    if (mode === '--verificar-credenciales') {
        const checked = await checkBackend([flag, url, ...rest].filter(value => value !== undefined));
        console.log('Almacén SOL disponible.' + (checked ? ' Credenciales activas y legibles verificadas: ' + checked + '.' : ''));
        return;
    }
    if (mode === '--cobertura-credenciales') {
        const target = await runCredentialCoverage([flag, url, ...rest].filter(value => value !== undefined));
        console.log('Reporte local de cobertura', target);
        return;
    }
    if (mode === '--simular-importacion-sol' || mode === '--importar-credenciales-sol') {
        const apply = mode === '--importar-credenciales-sol';
        const result = await runSolImport([flag, url, ...rest].filter(value => value !== undefined), apply);
        console.log(apply ? 'Credenciales nuevas importadas:' : 'Reporte local de simulación:', result);
        return;
    }
    if (mode === '--procesar-sol' || mode === '--control-sol') {
        const result = await runOperation([flag, url, ...rest].filter(value => value !== undefined), mode === '--control-sol');
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (['--piloto', '--progreso-piloto', '--lote', '--progreso-lote'].includes(mode)) {
        const kind = mode.endsWith('piloto') ? 'piloto' : 'lote';
        const progress = mode.startsWith('--progreso');
        const result = await runPilot([flag, url, ...rest].filter(value => value !== undefined), { kind, progress });
        if (progress) {
            console.log(JSON.stringify(result ?? { estado: 'sin_ejecucion' }, null, 2));
        } else console.log('Ejecución completada. Progreso, tiempos y expedientes en', result);
        return;
    }
    if (mode === '--auditar-declaraciones') {
        if (flag !== '--pdf-ficha' || !url || rest.length) throw new LabError('Indica un único certificado original mediante --pdf-ficha.');
        const ruc = extractCertifiedFicha(await readFichaPdf(url)).empresa.ruc.valor;
        await validateFichaRuc(url, ruc);
        return withOfficialSession(async () => {
            throw new LabError('Empresa confirmada. Los controles de consulta de FV 3800, 1605 y 710 aún requieren comprobación en SOL.');
        }, { expectedRuc: ruc, timeout: 12_000 });
    }
    const assistedWindows = mode === '--ficha-ruc' && flag === '--sol-oficial' && url === '--avisos-manuales';
    const official = flag === '--sol-oficial' && (!url || assistedWindows) && ['--explorar', '--ficha-ruc'].includes(mode);
    if (rest.length || (flag && !official && (flag !== '--url-pruebas' || !url))
        || !['--check-browser', '--explorar', '--ficha-ruc', '--todo'].includes(mode)
        || (mode === '--check-browser' && flag)) {
        throw new LabError('Uso incorrecto. Ejecuta --help.');
    }
    if (mode === '--check-browser') {
        console.log(await checkBrowser());
        return;
    }
    if (mode === '--todo') throw new LabError('--todo requiere que ambos descargadores estén validados en un ambiente autorizado.');
    if (mode === '--ficha-ruc' && !url && !official) {
        throw new LabError('Ficha RUC requiere --sol-oficial o --url-pruebas en un ambiente autorizado.');
    }
    if (mode === '--ficha-ruc') await checkPdfTools();
    if (official) {
        return withOfficialSession(async ({ browser, context, page, checkFichaAccess }) => {
            console.log('Menú autenticado detectado.');
            if (mode === '--ficha-ruc') reportFicha(await downloadOfficialFichaRuc(browser, context, page, output,
                undefined, undefined, undefined, checkFichaAccess));
            else console.log(await inspectPortal(context, new URL(page.url()).origin));
        }, { onIntervention: notifyAccess, allowContactDeferral: mode === '--ficha-ruc', assistedWindows });
    }
    const entry = url ? testEntry(url) : null;
    await withBrowser(false, async (browser, context) => {
        await openPortal(context, entry);
        if (!entry) {
            console.log('Entrada pública verificada. Para un acceso autorizado usa --sol-oficial o --url-pruebas.');
            return;
        }
        await operatorSession(context, mode === '--ficha-ruc', async (expectedRuc) => {
            if (mode === '--explorar') {
                console.log(await inspectPortal(context, entry.origin));
                return;
            }
            for (const label of FICHA_MENU) await clickControl(context, entry.origin, label);
            reportFicha(await downloadFichaRuc(browser, context, entry.origin, expectedRuc, output));
        });
    });
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    console.error(error instanceof LabError ? error.message : 'Error de ejecución. Revisa Chrome y las dependencias del laboratorio.');
    process.exitCode = 1;
}
