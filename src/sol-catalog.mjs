export const menuOrigin = 'https://e-menu.sunat.gob.pe';
export const applicationOrigin = 'https://ww1.sunat.gob.pe';
export const applicationFrame = 'iframe#iframeApplication';

export const menuTiming = Object.freeze({ control: 15_000, poll: 250, branchSettle: 400 });
export const homeStep = Object.freeze(['#liBreadNivelHome', 'Inicio']);
const companies = Object.freeze(['#divOpcionServicio2', 'Empresas']);
const registrations = Object.freeze(['#nivel1_10 > span', 'Mi RUC y otros registros']);
const labour = Object.freeze(['#nivel2_10_5 > span', 'T-Registro']);
const workers = Object.freeze(['#nivel3_10_5_3 > span', 'Registro de Trabaj., Pension., Pers. en forma']);
const fichaStep = (selector, caption, aliases, alternatives) => Object.freeze([selector, caption, aliases, alternatives]);
const level = number => `[id^="nivel${number}_"] > :is(span,a,button),[id^="nivel${number}_"]:is(a,button,[role="menuitem"]),`
    + '[role="menu"] [role="menuitem"],#divSubMenuIzquierda :is(a,button)';

export const fichaMenu = Object.freeze({
    name: 'Ficha RUC',
    steps: Object.freeze([companies,
        fichaStep(registrations[0], registrations[1], ['RUC y otros registros'], level(1)),
        fichaStep('#nivel2_10_1 > span', 'Mis datos del RUC', ['Datos del RUC'], level(2)),
        fichaStep('#nivel3_10_1_1 > span', 'RUC', ['Mi RUC', 'Registro Único de Contribuyentes'], level(3)),
        fichaStep('#nivel4_10_1_1_1_1 > span', 'Ficha RUC',
            ['Ficha del RUC', 'Reporte certificado de Ficha RUC', 'Reporte certificado de la Ficha RUC'], level(4)),
    ]),
});

export const individualMenu = Object.freeze({
    name: 'T-Registro',
    steps: Object.freeze([companies, registrations, labour, workers, Object.freeze(['#nivel4_10_5_3_1_1', 'Registro individual'])]),
    leafFallback: '[id^="nivel4_10_5_"] > :is(span,a,button),[id^="nivel4_10_5_"]:is(a,button,[role="menuitem"]),'
        + '#nivel3_10_5_3 :is(a,button,[role="menuitem"])',
    restoreHome: true,
});

export const labourReportsMenu = Object.freeze({
    name: 'Consultas y reportes de T-Registro',
    steps: Object.freeze([companies, registrations, labour, workers, Object.freeze(['#nivel4_10_5_3_1_3 > span', 'Consultas y reportes'])]),
    restoreHome: true,
});

export const menuAuthenticated = [companies[0], '#aOpcionUsuario2', registrations[0]].join(',');
export const fichaControls = Object.freeze({
    openNotice: 'input[type="submit"],input[type="button"],button,a[role="button"]',
    openCaption: 'Descargar Ficha RUC',
    downloadButton: 'button#btnAceptar',
    rucHeading: 'strong',
});

export const individualControls = Object.freeze({
    grid: '#gridConsulta', input: '#txtBuscar', search: '#btnBuscar',
    rowLink: 'a[href^="javascript:irModificar("]', detail: '#tdTipDocIde', back: '#btnRetornar',
});
