import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { documentedAuthorizations, readAuthorizationManifests } from './credential-coverage.mjs';
import { LabError } from './session.mjs';

export function configuredTRegistroCompany(companies, { ruc, empresa } = {}) {
    if (!companies.length) throw new LabError('La configuración no contiene empresas autorizadas para SOL.');
    if (ruc !== undefined && empresa !== undefined) throw new LabError('Selecciona una empresa con --empresa o --ruc.');
    if (ruc !== undefined) {
        if (!companies.includes(ruc)) throw new LabError('El RUC indicado no tiene autorización documentada en la configuración.');
        return ruc;
    }
    if (empresa !== undefined) {
        const order = Number(empresa);
        if (!/^[1-9]\d*$/.test(String(empresa)) || !Number.isSafeInteger(order) || order > companies.length) {
            throw new LabError('La empresa debe ser un número entre 1 y ' + companies.length + '.');
        }
        return companies[order - 1];
    }
    return companies.length === 1 ? companies[0] : null;
}

export async function selectTRegistroCompany({ config, ruc, empresa } = {}) {
    const configPath = config ?? (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'SUNAT-Documentos', 'operacion-sol.json'));
    if (!configPath) throw new LabError('Indica el archivo de empresas autorizadas con --config.');
    const companies = [...documentedAuthorizations(await readAuthorizationManifests([configPath]))];
    const selected = configuredTRegistroCompany(companies, { ruc, empresa });
    if (selected) return selected;
    if (!process.stdin.isTTY) throw new LabError('Hay varias empresas autorizadas. Indica el número con --empresa.');
    const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
    try {
        companies.forEach((company, index) => console.log(`${index + 1}. RUC terminado en ${company.slice(-4)}`));
        const order = (await terminal.question('Número de empresa autorizada: ')).trim();
        return configuredTRegistroCompany(companies, { empresa: order });
    } finally {
        terminal.close();
    }
}
