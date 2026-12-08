import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { clickControl, confirmDialogCompany, onOrigin } from './navigation.mjs';
import { LabError } from './session.mjs';
import { fichaRucTitle } from './beneficiario-data.mjs';

const exec = promisify(execFile);
const maximumSize = 20 * 1024 * 1024;

export async function checkPdfTools() {
    await exec('pdftotext', ['-v'], { timeout: 5000, windowsHide: true }).catch(() => {
        throw new LabError('Se requiere pdftotext de Poppler en PATH.');
    });
}

export async function validateFichaRuc(file, expectedRuc, signal) {
    signal?.throwIfAborted();
    if ((await stat(file)).size > maximumSize) throw new LabError('El archivo supera el límite local de tamaño.');
    const bytes = await readFile(file);
    if (bytes.length > maximumSize || !/^%PDF-\d\.\d/.test(bytes.subarray(0, 12).toString('ascii'))
        || !/%%EOF[\t\n\r\f ]*$/.test(bytes.subarray(-1024).toString('ascii'))) {
        throw new LabError('La descarga no tiene una estructura PDF completa.');
    }
    const { stdout, stderr } = await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], {
        timeout: 15_000, maxBuffer: 512 * 1024, windowsHide: true, signal,
    }).catch(() => { throw new LabError('Poppler no pudo leer el PDF.'); });
    if (/syntax|error/i.test(stderr)) throw new LabError('Poppler detectó errores de estructura en el PDF.');
    const text = stdout.split('\f', 1)[0].normalize('NFKC');
    if (!fichaRucTitle.test(text)) throw new LabError('El PDF no contiene el título esperado de Ficha RUC.');
    const header = text.split(/informaci[oó]n\s+general\s+del\s+contribuyente/i)[0];
    const rucs = new Set(header.match(/(?<!\d)\d{11}(?!\d)/g) ?? []);
    if (rucs.size !== 1 || !rucs.has(expectedRuc)) {
        throw new LabError('El PDF no identifica de forma única el RUC esperado en su encabezado.');
    }
    return createHash('sha256').update(bytes).digest('hex');
}

async function receiveDownload(browser, context, origin, staging, trigger, expectedName) {
    const cdp = await browser.target().createCDPSession();
    let timer;
    try {
        await cdp.send('Browser.setDownloadBehavior', {
            behavior: 'allowAndName', browserContextId: context.id, downloadPath: staging, eventsEnabled: true,
        });
        let guid;
        const completed = new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new LabError('Chrome no completó la descarga. Revisa los avisos o el visor PDF.')), 45_000);
            cdp.on('Browser.downloadWillBegin', event => {
                if (guid || !onOrigin(event.url, origin) || !/^[a-f0-9-]{36}$/i.test(event.guid)
                    || (expectedName && event.suggestedFilename !== expectedName)) {
                    reject(new LabError('Descarga inesperada o de origen distinto al autorizado.'));
                    return;
                }
                guid = event.guid;
            });
            cdp.on('Browser.downloadProgress', event => {
                if (event.guid !== guid) return;
                if (event.state === 'canceled' || event.receivedBytes > maximumSize || event.totalBytes > maximumSize) {
                    reject(new LabError('Chrome canceló la descarga o se superó el límite local de tamaño.'));
                } else if (event.state === 'completed') {
                    resolve(join(staging, guid));
                }
            });
        });
        const [file] = await Promise.all([completed, trigger()]);
        return file;
    } finally {
        clearTimeout(timer);
        await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: context.id }).catch(() => {});
        await cdp.detach().catch(() => {});
    }
}

export async function saveFichaRuc(browser, context, origin, expectedRuc, output, trigger, filename) {
    return saveOriginal(browser, context, origin, output, trigger, {
        filename: filename ?? 'ficha-ruc-' + randomUUID() + '.pdf',
        validate: file => validateFichaRuc(file, expectedRuc),
    });
}

export async function saveOriginal(browser, context, origin, output, trigger, { filename, expectedName, validate }) {
    await mkdir(output, { recursive: true });
    const staging = await mkdtemp(join(output, '.temporal-'));
    try {
        const file = await receiveDownload(browser, context, origin, staging, trigger, expectedName);
        const sha256 = await validate(file);
        const path = join(output, filename);
        await rename(file, path);
        return { path, sha256 };
    } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    }
}

export async function downloadFichaRuc(browser, context, origin, expectedRuc, output) {
    await clickControl(context, origin, 'Descargar ficha RUC');
    await confirmDialogCompany(context, origin, expectedRuc);
    return saveFichaRuc(browser, context, origin, expectedRuc, output, () => clickControl(context, origin, 'Descargar'));
}
