import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBrowser } from '../src/browser.mjs';
import { openOfficialFichaRuc, readOfficialRuc } from '../src/ficha-ruc.mjs';
import { openOfficialAccess } from '../src/navigation.mjs';
import { portalRestriction, submitVerifiedForm, waitForPilotMenu } from '../src/pilot-sol.mjs';
import { LabError } from '../src/session.mjs';
import { companyCheck, consultTRegistro, downloadTRegistroReport } from '../src/t-registro.mjs';
import { SolSession } from '../src/sol-session.mjs';
import { createAssistedAccessCheck, portalAccessRestriction } from '../src/sol-restrictions.mjs';
import { selectTRegistroCompany } from '../src/t-registro-command.mjs';
import { accessFormState, observeAccessBootstrap, observeAccessForm } from '../src/sol-access-trace.mjs';

const menuUrl = 'https://e-menu.sunat.gob.pe/';
const loginUrl = 'https://api-seguridad.sunat.gob.pe/';
const appUrl = 'https://ww1.sunat.gob.pe/';
const marker = '20000000000';

test('Puppeteer abre Chrome instalado en Windows y crea un contexto sin cookies previas', async () => {
    await withBrowser(true, async (browser, context) => {
        const executable = browser.process();
        if (process.platform === 'win32') assert.match(executable.spawnfile, /[\\/]Google[\\/]Chrome[\\/]Application[\\/]chrome\.exe$/i);
        const profile = executable.spawnargs.find(value => value.startsWith('--user-data-dir='));
        assert.ok(profile);
        assert.doesNotMatch(profile, /[\\/]Google[\\/]Chrome[\\/]User Data(?:$|[\\/])/i);
        assert.equal((await context.cookies()).length, 0);
    });
});
const html = body => ({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><body>' + body });
const menu = action => '<div id="divOpcionServicio2">Empresas</div><ul>'
    + '<li id="nivel1_10"><span>Mi RUC y otros registros</span></li>'
    + '<li id="nivel2_10_1"><span>Mis datos del RUC</span></li>'
    + '<li id="nivel3_10_1_1"><span>RUC</span></li>'
    + '<li id="nivel4_10_1_1_1_1"><span>Ficha RUC</span></li></ul>'
    + '<script>globalThis.fichaClicks=0; document.querySelector("#nivel4_10_1_1_1_1").onclick=()=>{fichaClicks++;'
    + action + '};</script>';
const ficha = '<strong>FICHA RUC: ' + marker + '</strong><input type="submit" value="Descargar Ficha RUC">';

async function mockPages(page, fixture) {
    await page.setRequestInterception(true);
    page.on('request', request => Object.hasOwn(fixture, request.url())
        ? request.respond(html(fixture[request.url()])) : request.abort());
}

test('Ficha RUC encuentra un marco anidado con otro identificador que carga tarde sin volver a pulsar el menú', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: menu(`setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<iframe id="lienzo" src="${appUrl}capa"></iframe>'),650)`),
            [appUrl + 'capa']: '<iframe id="nuevoMarco" src="/ficha"></iframe>',
            [appUrl + 'ficha']: ficha,
        });
        await page.goto(menuUrl);
        const events = [];
        const frame = await openOfficialFichaRuc(page, { timeout: 5000, diagnostic: event => events.push(event) });
        assert.equal(await readOfficialRuc(frame), marker);
        assert.equal(await page.evaluate(() => globalThis.fichaClicks), 1);
        assert.equal(events.find(event => event.etapa === 'ficha_visible').contexto, 'marco');
        assert.equal(events.findLast(event => event.etapa === 'localizar_ficha').iframeConocido, 0);
        assert.doesNotMatch(JSON.stringify(events), /20000000000|https:/);
    });
});

test('Ficha RUC reconoce la ficha en una ventana vinculada y conserva el contexto de empresa', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        page.on('popup', popup => { void mockPages(popup, { [appUrl + 'ficha']: ficha }); });
        await mockPages(page, {
            [menuUrl]: menu(`const popup=open('about:blank','ficha');setTimeout(()=>{popup.location='${appUrl}ficha'},800)`),
        });
        await page.goto(menuUrl);
        const events = [];
        const frame = await openOfficialFichaRuc(page, { timeout: 5000, diagnostic: event => events.push(event) });
        assert.equal(await readOfficialRuc(frame), marker);
        assert.equal(events.find(event => event.etapa === 'ficha_visible').contexto, 'ventana_hija');
        assert.equal(await page.evaluate(() => globalThis.fichaClicks), 1);
    });
});

test('ignora una ficha oculta y una ficha fuera de los orígenes de SUNAT', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: menu(`document.body.insertAdjacentHTML('beforeend','<iframe hidden src="${appUrl}ficha"></iframe><iframe src="data:text/html,${encodeURIComponent(ficha)}"></iframe>')`),
            [appUrl + 'ficha']: ficha,
        });
        await page.goto(menuUrl);
        await assert.rejects(openOfficialFichaRuc(page, { timeout: 850 }), /Navegación de Ficha RUC.*no apareció/);
        assert.equal(await page.evaluate(() => globalThis.fichaClicks), 1);
    });
});

test('abre por rótulo un nodo renombrado sin volver a plegar la rama RUC ya desplegada', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fixture = menu(`document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>')`)
            .replaceAll('nivel4_10_1_1_1_1', 'nivel4_10_1_1_7_4')
            .replace('globalThis.fichaClicks=0;', 'globalThis.fichaClicks=0;'
                + 'document.querySelector("#nivel3_10_1_1").onclick=()=>document.querySelector("#nivel4_10_1_1_7_4").hidden=true;');
        await mockPages(page, { [menuUrl]: fixture, [appUrl + 'ficha']: ficha });
        await page.goto(menuUrl);
        const events = [];
        const frame = await openOfficialFichaRuc(page, { timeout: 3500, diagnostic: event => events.push(event) });
        assert.equal(await readOfficialRuc(frame), marker);
        assert.equal(events.find(event => event.etapa === 'navegacion' && event.paso === 4).accion, 'hijo_ya_visible');
        assert.equal(events.find(event => event.etapa === 'navegacion' && event.paso === 5).accion, 'rotulo_exacto');
        assert.equal(await page.evaluate(() => globalThis.fichaClicks), 1);
    });
});

test('distingue el formulario que permanece visible de un menú autenticado en una ventana vinculada', async () => {
    const context = {};
    const make = (url, signals, owner) => {
        const target = { opener: () => owner?.target() };
        return { target: () => target, browserContext: () => context, isClosed: () => false, url: () => url,
            frames: () => [{ url: () => url, evaluate: async () => signals }] };
    };
    const access = make(loginUrl, { login: true });
    const unlinked = make(menuUrl, { menu: true });
    const linked = make(menuUrl, { menu: true }, access);
    const events = [];
    const options = { timeout: 0, report: event => events.push(event) };
    const signal = new AbortController().signal;
    context.pages = async () => [access, unlinked];
    await assert.rejects(waitForPilotMenu(access, marker, async () => {}, signal, options),
        { code: 'respuesta_sin_confirmar', message: /Autenticación SOL.*formulario siguió visible.*único envío/ });
    context.pages = async () => [];
    await assert.rejects(waitForPilotMenu(access, marker, async () => {}, signal, options), { code: 'acceso_interrumpido' });
    context.pages = async () => [access, unlinked, linked];
    assert.equal((await waitForPilotMenu(access, marker, async () => {}, signal, options)).page, linked);
    assert.doesNotMatch(JSON.stringify(events), /20000000000|https:/);
});

test('SUNAT distingue el rechazo explícito en el acceso de un formulario visible y de una restricción', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [loginUrl]: '<input type="password"><div id="aviso" hidden>El usuario o la contraseña son incorrectos.</div>',
            [menuUrl]: 'Las credenciales son incorrectas.',
        });
        await page.goto(loginUrl);
        assert.equal(await portalRestriction(page), null);
        await page.$eval('#aviso', element => { element.hidden = false; });
        assert.equal(await portalRestriction(page), 'credenciales_rechazadas');
        await page.$eval('#aviso', element => { element.textContent = 'Acceso denegado'; });
        assert.equal(await portalRestriction(page), 'autorización');
        await page.goto(menuUrl);
        assert.equal(await portalRestriction(page), 'autorización');
    });
});

test('Valida tus datos de contacto permite Ficha RUC sólo con la opción oficial habilitada', async () => {
    await withBrowser(true, async (_browser, context) => {
        const contactUrl = appUrl + 'validacion-contacto';
        const blocked = 'validación del portal que requiere intervención';
        for (const [label, attributes, warning, restriction] of [
            ['Finalizar', '', '', blocked],
            ['Continuar sin confirmar', 'disabled', '', blocked],
            ['Continuar sin confirmar', 'hidden', '', blocked],
            ['Continuar sin confirmar', '', '<input id="captcha">', 'CAPTCHA'],
            ['Continuar sin confirmar', '', '<p>Acceso restringido</p>', 'restricción'],
            ['Continuar sin confirmar', '', `<iframe src="${loginUrl}"></iframe>`, 'credenciales_rechazadas'],
            ['Continuar sin confirmar', '', '', null],
        ]) {
            const page = await context.newPage();
            await mockPages(page, {
                [menuUrl]: menu(`document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>')`)
                    + warning + `<iframe id="ifrVCE" src="${contactUrl}"></iframe>`
                    + `<script>globalThis.deferrals=0;
                        addEventListener('message', event => {
                            if (event.data === 'aplazar') {
                                deferrals++;
                                setTimeout(() => { document.querySelector('#ifrVCE').hidden = true; }, 100);
                            }
                        });</script>`,
                [contactUrl]: '<h1>Valida tus datos de contacto</h1>'
                    + `<button id="btnFinalizarValidacionDatos" ${attributes}
                        onclick="if (event.isTrusted) parent.postMessage('aplazar', '*')">${label}</button>`
                    + '<button onclick="document.body.dataset.envio = true">Enviar códigos de verificación</button>',
                [appUrl + 'ficha']: ficha,
                [loginUrl]: '<p>El usuario o la contraseña son incorrectos.</p>',
            });
            await page.goto(menuUrl);
            const contact = page.frames().find(frame => frame.url() === contactUrl);
            if (restriction) {
                assert.equal(await portalAccessRestriction([page], true), restriction);
                assert.equal(await page.evaluate(() => deferrals), 0);
                assert.equal(await page.evaluate(() => fichaClicks), 0);
            } else {
                const check = async () => assert.equal(await portalAccessRestriction([page], true), null);
                const signal = new AbortController().signal;
                const [session] = await Promise.all([waitForPilotMenu(page, marker, check, signal, { report: () => {} }), check()]);
                assert.equal(await readOfficialRuc(await session.verifyCompany()), marker);
                assert.equal(await page.evaluate(() => deferrals), 1);
                assert.equal(await page.evaluate(() => fichaClicks), 1);
            }
            assert.equal(await contact.evaluate(() => document.body.dataset.envio), undefined);
            await page.close();
        }
    });
});

test('SOL cierra Informativo antes de aplazar la validación superpuesta y abrir Ficha RUC', async () => {
    await withBrowser(true, async (_browser, context) => {
        const contactUrl = appUrl + 'validacion-contacto';
        for (const delayedContact of [false, true]) {
            const page = await context.newPage();
            await mockPages(page, {
                [menuUrl]: menu(`pasos.push('ficha'); document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>')`)
                    + `<iframe id="ifrVCE" ${delayedContact ? 'hidden' : ''} src="${contactUrl}" width="420"></iframe>
                      <div id="aviso" role="dialog" style="position:fixed;inset:0;background:#fff">
                        <h2>Informativo</h2><button onclick="cerrarAviso(event)">Finalizar</button>
                      </div>
                      <script>
                        globalThis.pasos = [];
                        function cerrarAviso(event) {
                            if (!event.isTrusted) return;
                            pasos.push('finalizar informativo');
                            setTimeout(() => {
                                document.querySelector('#aviso').hidden = true;
                                pasos.push('informativo cerrado');
                                setTimeout(() => { document.querySelector('#ifrVCE').hidden = false; }, 200);
                            }, 150);
                        }
                        addEventListener('message', event => {
                            pasos.push(event.data);
                            if (event.data === 'continuar sin confirmar') setTimeout(() => {
                                document.querySelector('#ifrVCE').hidden = true;
                                pasos.push('validación cerrada');
                            }, 150);
                        });
                      </script>`,
                [contactUrl]: `<h2>Valida tus datos de contacto</h2>
                    <button id="btnFinalizarValidacionDatos" onclick="parent.postMessage('finalizar datos', '*')">Finalizar</button>
                    <button onclick="if (event.isTrusted) parent.postMessage('continuar sin confirmar', '*')">Continuar sin confirmar</button>
                    <button onclick="parent.postMessage('enviar códigos', '*')">Enviar códigos</button>`,
                [appUrl + 'ficha']: ficha,
            });
            await page.goto(menuUrl);
            const check = async () => assert.equal(await portalAccessRestriction([page], true), null);
            const signal = new AbortController().signal;
            const [session] = await Promise.all([waitForPilotMenu(page, marker, check, signal, { report: () => {} }), check()]);
            assert.equal(await readOfficialRuc(await session.verifyCompany({ check })), marker);
            assert.deepEqual(await page.evaluate(() => pasos), [
                'finalizar informativo', 'informativo cerrado', 'continuar sin confirmar', 'validación cerrada', 'ficha',
            ]);
            await page.close();
        }
    });
});

test('Ficha RUC asistida espera los clics del operador y bloquea la validación pendiente', async () => {
    await withBrowser(true, async (_browser, context) => {
        const contactUrl = appUrl + 'contacto-asistido';
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: menu(`document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>')`)
                + `<div id="aviso" role="dialog"><h2>Informativo</h2><button id="finalizar"
                    onclick="pasos.push('aviso'); document.querySelector('#aviso').hidden = true;
                    setTimeout(() => { document.querySelector('#ifrVCE').hidden = false; }, 200)">Finalizar</button></div>
                   <iframe id="ifrVCE" hidden src="${contactUrl}"></iframe>
                   <script>
                     globalThis.pasos = [];
                     document.querySelector('#divOpcionServicio2').hidden = true;
                     addEventListener('message', event => {
                         pasos.push(event.data);
                         document.querySelector('#ifrVCE').hidden = true;
                         setTimeout(() => { document.querySelector('#divOpcionServicio2').hidden = false; }, 200);
                     });
                   </script>`,
            [contactUrl]: `<h2>Valida tus datos de contacto</h2><button id="btnFinalizarValidacionDatos"
                onclick="parent.postMessage('contacto', '*')">Continuar sin confirmar</button>`,
            [appUrl + 'ficha']: ficha,
        });
        await page.goto(menuUrl);
        let notices = 0;
        const assisted = createAssistedAccessCheck(async () => [page], { timeout: 5000, onPause: () => { notices++; } });
        const check = async () => assert.equal(await assisted(), null);
        const signal = new AbortController().signal;
        const waiting = waitForPilotMenu(page, marker, check, signal, { timeout: 100, report: () => {} });
        const concurrent = check();
        assert.equal(await page.$eval('#aviso', el => el.hidden), false);
        assert.deepEqual(await page.evaluate(() => pasos), []);
        await page.click('#finalizar');
        await (await page.waitForSelector('#ifrVCE', { visible: true })).dispose();
        assert.deepEqual(await page.evaluate(() => pasos), ['aviso']);
        assert.equal(await page.evaluate(() => fichaClicks), 0);
        const frame = page.frames().find(candidate => candidate.url() === contactUrl);
        await frame.click('#btnFinalizarValidacionDatos');
        const [session] = await Promise.all([waiting, concurrent]);
        assert.equal(session.page, page);
        assert.equal(notices, 1);
        assert.equal(await readOfficialRuc(await session.verifyCompany()), marker);
        assert.deepEqual(await page.evaluate(() => pasos), ['aviso', 'contacto']);

        await page.$eval('#ifrVCE', el => { el.hidden = false; });
        await frame.$eval('#btnFinalizarValidacionDatos', el => { el.disabled = true; });
        const mandatory = createAssistedAccessCheck(async () => [page], { timeout: 250, onPause: () => {} });
        assert.match(await mandatory(), /intervención manual vencida/);
        assert.equal(page.isClosed(), false);
        assert.deepEqual(await page.evaluate(() => pasos), ['aviso', 'contacto']);

        const blocked = createAssistedAccessCheck(async () => [page], {
            timeout: 5000, onPause: () => page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input id="captcha">')),
        });
        assert.equal(await blocked(), 'CAPTCHA');
    });
});

test('el formulario conserva un RUC precargado, verifica los campos y hace un solo clic', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fields = '<input id="txtRuc" value="' + marker + '"><input id="txtUsuario"><input id="txtContrasena" type="password">'
            + '<button id="btnAceptar" onclick="globalThis.clicks=(globalThis.clicks||0)+1">Aceptar</button>';
        await mockPages(page, { [loginUrl]: fields });
        await page.goto(loginUrl);
        let attempts = 0;
        const send = () => { attempts++; };
        await page.evaluate(() => { document.querySelector('#txtContrasena').oninput = () => { document.querySelector('#txtUsuario').value = ''; }; });
        await assert.rejects(submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'], async () => {}, send), /no conservó/);
        assert.equal(attempts, 0);
        await page.goto(loginUrl);
        await submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'], async () => {}, send);
        assert.equal(attempts, 1);
        assert.equal(await page.evaluate(() => globalThis.clicks), 1);
        assert.equal(await page.$eval('#txtRuc', field => field.value), marker);
    });
});

test('la traza del acceso distingue el clic, el submit y el POST del mismo marco tras una navegación', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fields = ['#txtRuc', '#txtUsuario', '#txtContrasena'];
        await mockPages(page, {
            [loginUrl]: `<form method="post" action="${menuUrl}"><input id="txtRuc" name="doc">`
                + '<input id="txtUsuario" name="user"><input id="txtContrasena" type="password" name="pass">'
                + '<button id="btnAceptar">Aceptar</button></form>',
            [menuUrl]: '<main>Menú ficticio</main>',
        });
        await page.goto(loginUrl);
        const trace = await observeAccessForm(page, page.mainFrame(), fields);
        const navigation = page.waitForNavigation();
        await submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'], async () => {}, undefined, undefined, trace.arm);
        await navigation;
        const result = trace.finish();
        const change = result.eventos.findIndex(item => item.evento === 'cambio');
        const pointer = result.eventos.findIndex(item => item.evento === 'pointer_control');
        assert.ok(change >= 0 && pointer > change);
        assert.ok(result.eventos.some(item => item.evento === 'clic_control' && item.confiable));
        assert.ok(result.eventos.some(item => item.evento === 'submit'));
        assert.ok(result.solicitudes.some(item => item.metodo === 'POST' && item.http === 200));
        assert.doesNotMatch(JSON.stringify(result), /FICTICIA|USUARIO|https:|20000000000/);
    });
});

test('la traza registra un POST oficial desde otro marco y excluye solicitudes ajenas', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const childUrl = loginUrl + 'marco';
        await mockPages(page, {
            [loginUrl]: '<iframe src="/marco"></iframe>',
            [childUrl]: '<p>Marco simulado</p>',
            [loginUrl + 'envio']: 'Respuesta simulada',
            ['https://ajeno.invalid/envio']: 'Respuesta ajena',
        });
        await page.goto(loginUrl);
        const trace = await observeAccessForm(page, page.mainFrame(), []);
        trace.arm();
        const child = page.frames().find(frame => frame.url() === childUrl);
        await child.evaluate(async () => {
            await fetch('/envio?token=ficticio', { method: 'POST' }).catch(() => {});
            await fetch('/envio', { method: 'POST' });
            await fetch('https://ajeno.invalid/envio', { mode: 'no-cors' });
        });
        const result = trace.finish();
        assert.equal(result.solicitudes.length, 2);
        assert.ok(result.solicitudes.some(request => request.metodo === 'POST' && request.http === 200
            && request.contexto === 'otro_marco' && request.destino === 'acceso'));
        assert.ok(result.solicitudes.some(request => request.interrumpida));
        assert.equal(result.solicitudesOmitidasPorLimite, 0);
        assert.doesNotMatch(JSON.stringify(result), /https:|token|ficticio|ajeno/);
    });
});

test('la traza detecta la validación nativa de otro control asociado al formulario', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fields = ['#txtRuc', '#txtUsuario', '#txtContrasena'];
        await mockPages(page, {
            [loginUrl]: '<form id="acceso" method="post"><button id="btnAceptar">Aceptar</button></form>'
                + '<input form="acceso" id="txtRuc"><input form="acceso" id="txtUsuario">'
                + '<input form="acceso" id="txtContrasena" type="password"><input form="acceso" required>',
        });
        await page.goto(loginUrl);
        const trace = await observeAccessForm(page, page.mainFrame(), fields);
        await submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'], async () => {}, trace.arm);
        assert.equal((await accessFormState(page.mainFrame(), fields)).otrosControlesInvalidos, 1);
        const result = trace.finish();
        assert.ok(result.eventos.some(event => event.evento === 'invalid'));
        assert.ok(!result.eventos.some(event => event.evento === 'submit'));
        assert.deepEqual(result.solicitudes, []);
    });
});

test('el acceso automático espera el script asíncrono que instala el envío', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fields = ['#txtRuc', '#txtUsuario', '#txtContrasena'];
        let release;
        const dependency = new Promise(resolve => { release = resolve; });
        let posts = 0;
        await page.setRequestInterception(true);
        page.on('request', async request => {
            if (request.url() === loginUrl) return request.respond(html('<input id="txtRuc"><input id="txtUsuario">'
                + '<input id="txtContrasena" type="password"><button id="btnAceptar" type="button">Aceptar</button>'
                + '<script>globalThis.estadosInput=[];document.addEventListener("input",()=>estadosInput.push(document.readyState));</script>'
                + '<script async src="/dependencia.js"></script>'));
            if (request.url() === loginUrl + 'dependencia.js') {
                await dependency;
                return request.respond({ contentType: 'application/javascript', body: 'document.querySelector("#btnAceptar")'
                    + '.onclick=()=>fetch("/envio",{method:"POST"});' });
            }
            if (request.url() === loginUrl + 'envio') { posts++; return request.respond({ status: 200 }); }
            return request.abort();
        });
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
        assert.equal((await accessFormState(page.mainFrame(), fields)).documento, 'interactive');
        const trace = await observeAccessForm(page, page.mainFrame(), fields);
        const timer = setTimeout(release, 700);
        try {
            const response = page.waitForResponse(item => item.url() === loginUrl + 'envio', { timeout: 5000 });
            await Promise.all([response, submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'],
                async () => {}, trace.arm)]);
            assert.deepEqual(new Set(await page.evaluate(() => globalThis.estadosInput)), new Set(['complete']));
            const result = trace.finish();
            assert.equal(result.eventos.filter(event => event.evento === 'clic_control').length, 1);
            assert.equal(posts, 1);
        } finally {
            clearTimeout(timer);
            release();
        }
    });
});

test('la traza distingue un recurso fallido y una excepción del clic sin guardar datos del portal', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const bootstrap = observeAccessBootstrap();
        bootstrap.observe(page);
        await mockPages(page, {
            [loginUrl]: '<script src="/fallo.js"></script>'
                + '<button id="btnAceptar" onclick="dependenciaFicticia()">Aceptar</button>',
        });
        await page.goto(loginUrl);
        bootstrap.markActivation();
        const exception = new Promise(resolve => page.once('pageerror', resolve));
        await page.click('#btnAceptar');
        await exception;
        const result = bootstrap.finish();
        assert.deepEqual(result.incidencias, [
            { fase: 'antes_activacion', clase: 'recurso', tipo: 'script', destino: 'acceso', resultado: 'interrumpido', total: 1 },
            { fase: 'desde_activacion', clase: 'javascript', tipo: 'ReferenceError', total: 1 },
        ]);
        assert.doesNotMatch(JSON.stringify(result), /fallo\.js|dependenciaFicticia|https:/);
        assert.equal(bootstrap.finish(), undefined);
    });
});

test('el envío automático se detiene si al perder el foco cambia un dato verificado', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [loginUrl]: '<input id="txtRuc"><input id="txtUsuario"><input id="txtContrasena" type="password" '
                + 'onchange="document.querySelector(\'#txtUsuario\').value=\'\'">'
                + '<button id="btnAceptar" onclick="globalThis.clicked=true">Aceptar</button>',
        });
        await page.goto(loginUrl);
        await assert.rejects(submitVerifiedForm(page.mainFrame(), [marker, 'USUARIO', 'FICTICIA'], async () => {},
            () => assert.fail('El envío no debe empezar')), /cambió al perder el foco/);
        assert.equal(await page.evaluate(() => Boolean(globalThis.clicked)), false);
    });
});

test('Ficha RUC no escribe en el buscador si la ruta oficial falta', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: '<a href="#" onclick="globalThis.viejo=true">Ficha RUC</a>'
                + '<input type="search" placeholder="Busque una opción del menú..." oninput="globalThis.seBusco=true">',
        });
        await page.goto(menuUrl);
        const events = [];
        await assert.rejects(openOfficialFichaRuc(page, { menuTimeout: 300, diagnostic: event => events.push(event) }),
            { state: 'control_no_detectado' });
        assert.ok(events.some(event => event.etapa === 'inspeccion_menu_sin_ficha'));
        assert.deepEqual(await page.evaluate(() => [document.querySelector('input').value, Boolean(globalThis.seBusco), Boolean(globalThis.viejo)]), ['', false, false]);
    });
});

test('Ficha RUC tampoco usa un buscador de SOL alojado en un marco', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: '<iframe src="/busqueda"></iframe>',
            [menuUrl + 'busqueda']: '<input type="search" placeholder="Busque una opción del menú...">'
                + '<button onclick="globalThis.sePulso=true">FICHA RUC</button>',
        });
        await page.goto(menuUrl);
        await assert.rejects(openOfficialFichaRuc(page, { menuTimeout: 300 }), { state: 'control_no_detectado' });
        const frame = page.frames().find(candidate => candidate.url() === menuUrl + 'busqueda');
        assert.deepEqual(await frame.evaluate(() => [document.querySelector('input').value, Boolean(globalThis.sePulso)]), ['', false]);
    });
});

test('Ficha RUC prioriza el catálogo y espera el hijo tardío sin volver a pulsar la rama abierta', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fixture = menu(`document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>')`)
            .replace('id="nivel3_10_1_1"', 'id="nivel3_10_1_1" aria-expanded="true" aria-busy="true"')
            .replace('id="nivel4_10_1_1_1_1"', 'id="nivel4_10_1_1_1_1" hidden')
            + '<input type="search" placeholder="Busque una opción del menú..." oninput="globalThis.seBusco=true">'
            + '<script>const branch=document.querySelector("#nivel3_10_1_1"); const leaf=document.querySelector("#nivel4_10_1_1_1_1");'
            + 'let toggled=false;branch.onclick=()=>{toggled=true};globalThis.loadLeaf=()=>setTimeout(()=>{'
            + 'branch.removeAttribute("aria-busy");if(!toggled)leaf.hidden=false},750);</script>';
        await mockPages(page, { [menuUrl]: fixture, [appUrl + 'ficha']: ficha });
        await page.goto(menuUrl);
        await page.evaluate(() => globalThis.loadLeaf());
        const events = [];
        const frame = await openOfficialFichaRuc(page, { menuTimeout: 2500, diagnostic: event => events.push(event) });
        assert.equal(await readOfficialRuc(frame), marker);
        assert.ok(events.some(event => event.accion === 'rama_cargando'));
        assert.ok(events.some(event => event.control === 'Ficha RUC' && event.accion === 'selector' && event.cargaTardia));
        assert.deepEqual(await page.evaluate(() => [globalThis.fichaClicks, Boolean(globalThis.seBusco)]), [1, false]);
    });
});

test('Ficha RUC recorre ramas con identificadores alternativos, rótulos acotados y un menú enmarcado', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: '<button id="divOpcionServicio2" aria-expanded="true">Empresas</button><iframe src="/empresas"></iframe>',
            [menuUrl + 'empresas']: '<ul><li id="nivel1_85" aria-expanded="true"><span>RUC y otros registros</span></li>'
                + '<li id="nivel2_85_7" aria-expanded="true"><span>Datos del RUC</span></li>'
                + '<li id="nivel3_85_7_4" aria-expanded="true"><span>Mi RUC</span></li>'
                + '</ul><div role="menu"><button role="menuitem" aria-label="Ficha del RUC">Ver reporte</button></div>'
                + `<script>document.querySelector('button').onclick=()=>document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}ficha"></iframe>');</script>`,
            [appUrl + 'ficha']: ficha,
        });
        await page.goto(menuUrl);
        const events = [];
        const result = await openOfficialFichaRuc(page, { menuTimeout: 3000, diagnostic: event => events.push(event) });
        assert.equal(await readOfficialRuc(result), marker);
        assert.equal(events.find(event => event.paso === 5).ubicacion, 'rotulo_en_rama');
        assert.equal(events.some(event => event.etapa === 'busqueda_menu'), false);
    });
});

test('Ficha RUC reutiliza el documento ya abierto en la sesión sin pulsar el menú', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, {
            [menuUrl]: menu('globalThis.seVolvioAAbrir=true') + `<iframe src="${appUrl}ficha"></iframe>`,
            [appUrl + 'ficha']: ficha,
        });
        await page.goto(menuUrl);
        assert.equal(await readOfficialRuc(await openOfficialFichaRuc(page, { menuTimeout: 300 })), marker);
        assert.equal(await page.evaluate(() => globalThis.fichaClicks), 0);
    });
});

test('Ficha RUC respeta un control deshabilitado y una restricción sin activar el buscador', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const fixture = menu('globalThis.fichaAbierta=true').replace('<span>Ficha RUC</span>', '<span aria-disabled="true">Ficha RUC</span>')
            + '<input type="search" placeholder="Busque una opción del menú..." oninput="globalThis.seBusco=true">';
        await mockPages(page, { [menuUrl]: fixture });
        await page.goto(menuUrl);
        await assert.rejects(openOfficialFichaRuc(page, { menuTimeout: 500 }), { state: 'control_restringido' });
        await page.evaluate(() => document.body.append('Acceso denegado'));
        await assert.rejects(openOfficialFichaRuc(page, { menuTimeout: 500 }), /restricción durante la navegación/);
        assert.deepEqual(await page.evaluate(() => [globalThis.fichaClicks, Boolean(globalThis.seBusco)]), [0, false]);
    });
});

const laborMenu = '<div id="divOpcionServicio2">Empresas</div><ul>'
    + '<li id="nivel1_10"><span>Mi RUC y otros registros</span></li>'
    + '<li id="nivel2_10_5"><span>T-Registro</span></li>'
    + '<li id="nivel3_10_5_3" aria-expanded="true"><span>Registro de Trabaj., Pension., Pers. en forma</span></li></ul>';
const socio = { C: '00000001', D: 'PERSONA DE PRUEBA', E: '1990-03-08' };
const laborApp = '<table id="gridConsulta"><tr><td>00000001</td><td>08/03/1990</td>'
    + '<td><a href="javascript:irModificar()">Modificar</a></td></tr></table><select id="tipo">'
    + '<option>Número de Documento</option></select><input id="txtBuscar"><button id="btnBuscar">Buscar</button>'
    + '<div hidden id="detalle"><div id="tdTipDocIde">DNI 00000001</div><div id="tdFecha">08/03/1990</div>'
    + '<div id="tdFullName">PERSONA DE PRUEBA</div><input id="txtTelefono" value="999000001">'
    + '<button id="btnRetornar" onclick="detalle.hidden=true">Retornar</button></div>'
    + '<script>function irModificar(){detalle.hidden=false}</script>';

test('la transición de Ficha RUC a T-Registro restaura el menú y descarta la lista anterior', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const labour = laborMenu + '<button id="nivel4_10_5_3_1_1">Registro individual</button>';
        const fixture = menu(`document.querySelector('ul').hidden=true;
            document.querySelector('#divOpcionServicio2').hidden=true;
            document.body.insertAdjacentHTML('beforeend','<button id="liBreadNivelHome">Inicio</button><iframe id="iframeApplication" src="${appUrl}ficha"></iframe>');
            document.querySelector('#liBreadNivelHome').onclick=()=>{
                globalThis.inicios=(globalThis.inicios||0)+1;
                document.querySelector('#divOpcionServicio2').remove();
                document.body.insertAdjacentHTML('beforeend',${JSON.stringify(labour)});
                document.querySelector('#nivel4_10_5_3_1_1').onclick=()=>{
                    globalThis.laborClicks=(globalThis.laborClicks||0)+1;
                    setTimeout(()=>{document.querySelector('#iframeApplication').src='${appUrl}labor'},650);
                };
            };`) + `<iframe src="${appUrl}anterior"></iframe>`;
        await mockPages(page, {
            [menuUrl]: fixture,
            [appUrl + 'ficha']: ficha,
            [appUrl + 'anterior']: laborApp.replace('999000001', '999000009'),
            [appUrl + 'labor']: laborApp,
        });
        await page.goto(menuUrl);
        assert.equal(await readOfficialRuc(await openOfficialFichaRuc(page)), marker);
        const consultations = [];
        const events = [];
        assert.equal(await consultTRegistro(page, [socio], async () => {}, item => consultations.push(item),
            { timeout: 3000, diagnostic: event => events.push(event) }), null);
        assert.deepEqual(consultations.map(item => item.campos.telefono), ['999000001']);
        assert.deepEqual(await page.evaluate(() => [fichaClicks, globalThis.inicios, globalThis.laborClicks]), [1, 1, 1]);
        assert.equal(events.find(event => event.etapa === 'consulta_t_registro_visible').marcosPrevios, 1);
    });
});

test('T-Registro detecta el nodo reubicado que carga tarde y espera su propio marco oficial', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const open = `(document.body.insertAdjacentHTML('beforeend','<iframe src="${appUrl}labor"></iframe>'))`;
        await mockPages(page, {
            [menuUrl]: laborMenu + '<div id="otro"><button onclick="globalThis.wrong=true">Registro individual</button></div>'
                + '<script>globalThis.clicks=0; document.querySelector("#nivel3_10_5_3 span").onclick=()=>{globalThis.wrong=true};'
                + 'globalThis.showLeaf=()=>setTimeout(()=>{const leaf=document.createElement("button"); leaf.id="nivel4_10_5_3_7_4";'
                + 'leaf.textContent="Registro individual"; document.body.append(leaf);'
                + `leaf.onclick=()=>{globalThis.clicks++;setTimeout(()=>${open},350)}},500);</script>`,
            [appUrl + 'labor']: laborApp,
        });
        await page.goto(menuUrl);
        await page.evaluate(() => globalThis.showLeaf());
        const events = [];
        const evidence = [];
        assert.equal(await consultTRegistro(page, [socio], async () => {}, query => evidence.push(query),
            { timeout: 3500, diagnostic: event => events.push(event) }), null);
        assert.deepEqual(await page.evaluate(() => [globalThis.clicks, Boolean(globalThis.wrong)]), [1, false]);
        const leaf = events.find(event => event.control === 'Registro individual');
        assert.equal(leaf.ubicacion, 'rotulo_en_rama');
        assert.equal(leaf.cargaTardia, true);
        assert.equal(evidence[0].campos.telefono, '999000001');
        assert.doesNotMatch(JSON.stringify(events), /00000001|https:/);
    });
});

test('T-Registro distingue un control ausente de un selector presente sin control utilizable', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        await mockPages(page, { [menuUrl]: laborMenu });
        await page.goto(menuUrl);
        const noQuery = () => assert.fail('No se debe incorporar evidencia');
        const options = { timeout: 250 };
        const check = async () => {};
        const missing = await consultTRegistro(page, [socio], check, noQuery, options);
        assert.equal(missing.estado, 'control_no_detectado');
        assert.match(missing.detalle, /Registro individual.*T-Registro/);
        await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
            '<button id="nivel4_10_5_3_1_1" disabled>Registro individual</button>'));
        assert.equal((await consultTRegistro(page, [socio], check, noQuery, options)).estado, 'control_no_utilizable');
        await page.$eval('#nivel4_10_5_3_1_1', button => { button.disabled = false; });
        assert.equal((await consultTRegistro(page, [socio], check, noQuery, options)).estado, 'consulta_no_visible');
        await assert.rejects(consultTRegistro(page, [socio], async () => { throw new LabError('CAPTCHA'); }, noQuery, options), /CAPTCHA/);
        await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type="password">'));
        await assert.rejects(consultTRegistro(page, [socio], check, noQuery, options), /sesión SOL se interrumpió/);
    });
});

test('T-Registro selecciona por número sólo empresas con autorización documentada en la configuración', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'tr5-config-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const config = join(folder, 'operacion-sol.json');
    const other = '20000000001';
    const blocked = '20000000002';
    await writeFile(config, '\uFEFF' + JSON.stringify({ empresas: [
        { ruc: blocked, autorizada: true, referencia: 'Alta ficticia' },
        { ruc: marker, autorizada: true, referencia: 'Autorización ficticia' },
        { ruc: other, autorizada: true, referencia: 'Autorización ficticia' },
        { ruc: blocked, autorizada: false },
    ] }));
    assert.equal(await selectTRegistroCompany({ config, empresa: '1' }), marker);
    assert.equal(await selectTRegistroCompany({ config, empresa: '2' }), other);
    await assert.rejects(selectTRegistroCompany({ config, ruc: blocked }), /no tiene autorización/);
    await assert.rejects(selectTRegistroCompany({ config, empresa: '3' }), /entre 1 y 2/);
    await assert.rejects(selectTRegistroCompany({ config, empresa: '1', ruc: marker }), /--empresa o --ruc/);
});

test('la entrada asistida conserva el abridor oficial y espera el clic del operador', async () => {
    await withBrowser(true, async (_browser, context) => {
        const entry = 'https://www.sunat.gob.pe/sol.html';
        context.on('targetcreated', async target => {
            if (target.type() !== 'page' || target.opener()) return;
            const page = await target.page();
            page?.on('popup', popup => { void mockPages(popup, { [loginUrl]:
                '<input id="txtRuc"><input id="txtUsuario"><input type="password" id="txtContrasena">' }); });
            if (page) await mockPages(page, { [entry]: '<a href="javascript:tramiteConsulta()">Ingresar</a>'
                + `<script>globalThis.clicks=0;function tramiteConsulta(){clicks++;const child=open('about:blank');`
                + `setTimeout(()=>{child.location='${loginUrl}'},500);}</script>` });
        });
        let operatorCalls = 0;
        const popup = await openOfficialAccess(context, undefined, { onManualEntry: async () => {
            operatorCalls++;
            const root = (await context.pages()).find(page => page.url() === entry);
            assert.equal(await root.evaluate(() => globalThis.clicks), 0);
            await root.click('a');
        } });
        assert.equal(popup.url(), loginUrl);
        assert.equal(operatorCalls, 1);
    });
});

test('la ventana de acceso distingue un HTTP 502 de un formulario oficial y no repite el clic', async () => {
    await withBrowser(true, async (_browser, context) => {
        const entry = 'https://www.sunat.gob.pe/sol.html';
        let root;
        context.on('targetcreated', async target => {
            if (target.type() !== 'page' || target.opener()) return;
            root = await target.page();
            if (!root) return;
            root.on('popup', async popup => {
                await popup.setRequestInterception(true);
                popup.on('request', request => request.url() === loginUrl
                    ? request.respond({ status: 502, contentType: 'text/plain', body: 'Fallo simulado' }) : request.abort());
            });
            await mockPages(root, { [entry]: '<a href="javascript:tramiteConsulta()">Ingresar</a>'
                + `<script>globalThis.clicks=0;function tramiteConsulta(){clicks++;const child=open('about:blank');`
                + `setTimeout(()=>{child.location='${loginUrl}'},500);}</script>` });
        });
        await assert.rejects(openOfficialAccess(context, undefined, { timeout: 4000 }), /HTTP 502/);
        assert.equal(await root.evaluate(() => globalThis.clicks), 1);
    });
});

test('T-Registro vincula el ZIP original al ticket TR5 y detiene la descarga ante otro RUC', async t => {
    const output = await mkdtemp(join(tmpdir(), 'tr5-sol-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const bytes = Buffer.from('UEsDBBQAAAAAAOh1h12AWRidDgAAAA4AAAAHAAAAVFI1LnR4dGRhdG8gZGUgcHJ1ZWJhUEsBAhQAFAAAAAAA6HWHXYBZGJ0OAAAADgAAAAcAAAAAAAAAAAAAAIABAAAAAFRSNS50eHRQSwUGAAAAAAEAAQA1AAAAMwAAAAAA', 'base64');
    const reportName = marker + '_TRA_07122026.zip';
    await withBrowser(true, async (browser, context) => {
        const page = await context.newPage();
        const fixture = menu(`document.querySelector('iframe').src='${appUrl}ficha'`)
            + laborMenu.slice(laborMenu.indexOf('<li id="nivel2_10_5"'))
            + '<li id="nivel4_10_5_3_1_3"><span>Consultas y reportes</span></li>'
            + '<iframe></iframe>'
            + `<script>document.querySelector('#nivel4_10_5_3_1_3 span').onclick=()=>document.querySelector('iframe').src='${appUrl}reportes';</script>`;
        let shownName = reportName;
        let downloads = 0;
        await page.setRequestInterception(true);
        page.on('request', request => {
            switch (request.url()) {
                case menuUrl: return request.respond(html(fixture));
                case appUrl + 'ficha': return request.respond(html(ficha));
                case appUrl + 'reportes':
                    return request.respond(html('<label><input type="radio" id="tra">TR5: Datos laborales del trabajador (TRA)</label>'
                        + '<button onclick="if(tra.checked) { rows.insertAdjacentHTML(\'beforeend\', '
                        + '&quot;<tr><td>21</td><td>Datos laborales del trabajador</td><td>Terminado</td><td><a href=\'original\'>'
                        + shownName + '</a></td></tr>&quot;); }">Registrar pedido</button>'
                        + '<table><thead><tr><th>Ticket</th><th>Tipo de descarga</th><th>Estado</th><th>Archivo</th></tr></thead>'
                        + '<tbody id="rows"><tr><td>18</td><td>Datos laborales del trabajador</td><td>Terminado</td>'
                        + '<td><a href="original">anterior.zip</a></td></tr></tbody></table>'));
                case appUrl + 'original':
                    downloads++;
                    return request.respond({ contentType: 'application/zip',
                        headers: { 'Content-Disposition': 'attachment; filename="' + reportName + '"' }, body: bytes });
                default: return request.abort();
            }
        });
        await page.goto(menuUrl);
        const session = new SolSession(context, page, marker);
        await session.waitForAccess();
        await session.verifyCompany();
        const sol = { browser, context, page };
        const tickets = [];
        const result = await downloadTRegistroReport(sol, marker, output, companyCheck(session), { onTicket: id => tickets.push(id) });
        assert.deepEqual(await readFile(result.path), bytes);
        assert.deepEqual(tickets, ['21']);
        assert.equal(downloads, 1);
        shownName = '20999999999_TRA_07122026.zip';
        await assert.rejects(downloadTRegistroReport(sol, marker, output, companyCheck(session)), /RUC distinto/);
        assert.equal(downloads, 1);
    });
});

test('T-Registro usa Búsqueda de Persona después de una lista sin coincidencia', async () => {
    await withBrowser(true, async (_browser, context) => {
        const page = await context.newPage();
        const frame = '<iframe id="aplicacion"></iframe>';
        const leaf = (url, label, id) => `<li id="${id}" onclick="document.getElementById('aplicacion').src='${appUrl + url}'"><span>${label}</span></li>`;
        await mockPages(page, {
            [menuUrl]: laborMenu + frame + leaf('lista', 'Registro individual', 'nivel4_10_5_3_1_1')
                + leaf('persona', 'Consultas y reportes', 'nivel4_10_5_3_1_3'),
            [appUrl + 'lista']: '<table id="gridConsulta"><tr><td>Sin coincidencias</td></tr></table>'
                + '<select id="filtro"><option>Número de Documento</option></select><input id="txtBuscar"><button id="btnBuscar">Buscar</button>',
            [appUrl + 'persona']: '<h2>Búsqueda de Persona</h2><select id="tipDocIden"><option>DNI</option></select>'
                + '<input id="numDocIden"><input id="fecNac"><button id="btnBuscar">Buscar</button>'
                + '<div id="resultado" hidden><div id="tdTipDocIde">DNI 00000001</div><div id="tdFecha">08/03/1990</div>'
                + '<div id="tdFullName">PERSONA DE PRUEBA</div><input id="txtTelefono" value="999000001"><div id="tdEstadoCivil">Soltero</div></div>'
                + '<script>btnBuscar.onclick=()=>{if(numDocIden.value==="00000001" && fecNac.value==="08/03/1990") resultado.hidden=false}</script>',
        });
        await page.goto(menuUrl);
        const queries = [];
        assert.equal(await consultTRegistro(page, [socio], async () => {}, query => queries.push(query),
            { searchPerson: true, timeout: 2500 }), null);
        assert.equal(queries.length, 1);
        assert.equal(queries[0].via, 'busqueda_persona');
        assert.equal(queries[0].campos.telefono, '999000001');
        await page.goto(menuUrl);
        const civilStatus = [];
        await consultTRegistro(page, [socio], async () => {}, query => civilStatus.push(query),
            { searchPerson: true, soloEstadoCivil: true, timeout: 2500 });
        assert.deepEqual(civilStatus.map(query => query.campos), [{ estadoCivil: 'Soltero' }]);
    });
});
