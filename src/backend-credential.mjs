import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

process.once('message', async ({ backend, ruc, verificar, cobertura }) => {
    let sequelize;
    let result;
    try {
        const load = file => import(pathToFileURL(join(backend, 'apps', 'api', file)).href);
        ({ sequelize } = await load('config/database.js'));
        const { default: Credential } = await load('src/models/sunat_credentials.js');
        if (Array.isArray(cobertura)) {
            if (!cobertura.length || !cobertura.every(value => typeof value === 'string' && /^\d{11}$/.test(value))) {
                throw new Error();
            }
            result = await Credential.findAll({
                where: { ruc: cobertura },
                attributes: ['ruc', 'activo'],
                raw: true,
                logging: false,
            });
        } else if (!process.env.ENCRYPTION_KEY) {
            throw new Error();
        } else if (verificar && !ruc) {
            await sequelize.authenticate({ logging: false });
            const columns = await sequelize.getQueryInterface().describeTable(Credential.getTableName(), { logging: false });
            result = ['ruc', 'activo', 'usuario_principal', 'password_principal'].every(key => Object.hasOwn(columns, key));
        } else {
            const { assertSolTextoParaPuppeteer } = await load('src/utils/solPuppeteer.js');
            const rows = await Credential.findAll({
                where: { ruc, activo: true },
                attributes: ['usuario_principal', 'password_principal'],
                limit: 2,
                logging: false,
            });
            if (rows.length === 1) {
                const credential = assertSolTextoParaPuppeteer(rows[0], ruc);
                result = verificar ? true : credential;
            }
        }
    } catch {
        result = undefined;
    } finally {
        await sequelize?.close().catch(() => {});
    }
    process.send(result ?? null, () => process.disconnect());
});
