import { createRequire } from 'node:module';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LabError } from './session.mjs';

const require = createRequire(import.meta.url);

function installedChrome() {
    if (process.platform !== 'win32') return undefined;
    for (const base of new Set([process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA])) {
        if (!base) continue;
        const executable = join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
        if (statSync(executable, { throwIfNoEntry: false })?.isFile()) return executable;
    }
    throw new LabError('No se encontró Google Chrome instalado en Windows.');
}

function puppeteerPackage() {
    try {
        return require('puppeteer');
    } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        const backend = createRequire(join(homedir(), 'sunat-saas-backend', 'apps', 'api', 'package.json'));
        return backend('puppeteer');
    }
}

export async function withBrowser(headless, run) {
    const browser = await puppeteerPackage().launch({
        executablePath: installedChrome(),
        headless,
        defaultViewport: null,
        args: headless ? [] : ['--start-maximized'],
    });
    try {
        const context = await browser.createBrowserContext();
        return await run(browser, context);
    } finally {
        await browser.close();
    }
}

export async function maximizeWindow(page) {
    const session = await page.createCDPSession();
    try {
        const { windowId } = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
    } finally {
        await session.detach();
    }
}

export async function checkBrowser() {
    try {
        return await withBrowser(true, async (browser, context) => {
            const page = await context.newPage();
            await page.goto('data:text/html,<title>Prueba SOL</title>');
            if (await page.title() !== 'Prueba SOL') throw new Error();
            return (process.platform === 'win32' ? 'Google Chrome instalado operativo. ' : 'Chrome operativo. ') + await browser.version();
        });
    } catch {
        throw new LabError('No fue posible iniciar Chrome y cargar una página local con Puppeteer.');
    }
}
