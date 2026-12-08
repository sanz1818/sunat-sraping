import { isOfficialSunat, onOrigin } from './navigation.mjs';

const loginOrigin = 'https://api-seguridad.sunat.gob.pe';
export const rejectedCredentials = /(?:usuario|clave(?: sol)?|contrasena|credenciales)(?:\s+(?:o|y)\s+(?:(?:la|el)\s+)?(?:usuario|clave(?: sol)?|contrasena)){0,2}\s+(?:(?:es|son)\s+)?(?:incorrect[oa]s?|invalid[oa]s?|no valid[oa]s?)\b|credenciales (?:rechazadas|no reconocidas)/;

export async function portalRestriction(page) {
    const frames = page.frames();
    if (frames.some(frame => /(?:recaptcha|hcaptcha|challenges\.cloudflare)/i.test(frame.url()))) return 'CAPTCHA';
    for (const frame of frames.filter(frame => isOfficialSunat(frame.url()))) {
        const restriction = await frame.evaluate((isLogin, credentialPattern) => {
            const visible = element => element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
            const text = (document.body?.innerText ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
            if ([...document.querySelectorAll('input[id*="captcha" i], iframe[src*="captcha" i], [id*="captcha" i] img')]
                .some(visible) || /ingres[ea].{0,35}captcha|verific[ae].{0,25}(?:humano|captcha)/.test(text)) return 'CAPTCHA';
            if ([...document.querySelectorAll('#btnFinalizarValidacionDatos')].some(visible)) return 'validación del portal que requiere intervención';
            if (isLogin && new RegExp(credentialPattern).test(text)) return 'credenciales_rechazadas';
            if (/acceso denegado|no (?:esta|se encuentra) autorizado|no (?:tiene|cuenta con) (?:permiso|autorizacion)|(?:usuario|clave|contrasena|credenciales).{0,35}(?:incorrect[oa]s?|invalid[oa]s?|bloquead[oa]s?)|revisa tu clave sol/.test(text)) return 'autorización';
            if (/demasiadas solicitudes|access denied|too many requests|solicitud bloqueada|acceso restringido|servicio (?:no disponible|temporalmente suspendido)|intente mas tarde/.test(text)) return 'restricción';
            return null;
        }, onOrigin(frame.url(), loginOrigin), rejectedCredentials.source).catch(() => null);
        if (restriction) return restriction;
    }
    return null;
}
