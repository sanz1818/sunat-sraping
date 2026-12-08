import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export class LabError extends Error {}

export async function readExpectedRuc() {
    if (!process.stdin.isTTY) throw new LabError('Se requiere una terminal interactiva para introducir el RUC esperado.');
    const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
    try {
        console.log('Escribe el RUC autorizado de la empresa (entrada oculta) y presiona Enter.');
        const ruc = (await terminal.question('')).trim();
        if (!/^\d{11}$/.test(ruc)) throw new LabError('El RUC esperado debe tener 11 dígitos.');
        return ruc;
    } finally {
        terminal.close();
    }
}

export function testEntry(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new LabError('La URL de pruebas es inválida.');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const publicSol = /^(?:(?:www|e-menu|e-renta|api-seguridad|ww1)\.)?sunat\.gob\.pe$/i.test(url.hostname.replace(/\.$/, ''));
    if (publicSol || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
        || url.username || url.password || url.search || url.hash) {
        throw new LabError('Indica una URL HTTPS de pruebas autorizada, sin parámetros. Se admite HTTP local.');
    }
    return url;
}

export async function operatorSession(context, needsRuc, run) {
    if (!process.stdin.isTTY) throw new LabError('La sesión manual requiere una terminal interactiva.');
    const browserClosed = new AbortController();
    const browser = context.browser();
    const abort = () => browserClosed.abort();
    browser.once('disconnected', abort);
    const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const terminal = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
    const ask = async (prompt) => {
        console.log(prompt);
        try {
            return (await terminal.question('', { signal: browserClosed.signal })).trim();
        } catch {
            throw new LabError('Sesión manual interrumpida.');
        }
    };
    try {
        const confirmation = await ask(
            'Confirma el ambiente autorizado en Chrome. Ingresa manualmente con una sola empresa y resuelve los avisos del portal. '
            + 'Cuando veas el menú, vuelve a esta terminal y escribe LISTO.',
        );
        if (confirmation !== 'LISTO') throw new LabError('Sesión manual sin confirmar.');
        const expectedRuc = needsRuc ? await ask('Escribe aquí el RUC esperado (entrada oculta) y presiona Enter.') : null;
        if (needsRuc && !/^\d{11}$/.test(expectedRuc)) throw new LabError('El RUC esperado debe tener 11 dígitos.');
        return await run(expectedRuc);
    } finally {
        browser.off('disconnected', abort);
        terminal.close();
    }
}
