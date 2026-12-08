import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareSolImport } from './sol-import.mjs';

export async function insertNewCredentials(sequelize, Credential, candidates) {
    return sequelize.transaction({ logging: false }, async transaction => {
        const options = { transaction, logging: false };
        const indexes = await sequelize.getQueryInterface().showIndex(Credential.getTableName(), options);
        const unique = indexes.some(index => index.unique && !index.where && !/\bWHERE\b/i.test(index.definition ?? '')
            && index.fields.length === 1 && index.fields[0].attribute === 'ruc');
        if (!unique) throw new Error();
        const existing = await Credential.findAll({
            ...options, where: { ruc: candidates.map(item => item.ruc) }, attributes: ['ruc'], raw: true,
        });
        if (existing.length) throw new Error();
        for (const { ruc, user, password } of candidates) {
            const record = Credential.build({ ruc, usuario_principal: user, password_principal: password, activo: true });
            for (const [field, plaintext] of [['usuario_principal', user], ['password_principal', password]]) {
                const encrypted = record.getDataValue(field);
                if (typeof encrypted !== 'string' || !encrypted.startsWith('v2:') || encrypted === plaintext
                    || record.get(field) !== plaintext) throw new Error();
            }
            await record.save(options);
        }
        return candidates.length;
    });
}

if (process.send) process.once('message', async ({ backend, ...input }) => {
    let sequelize;
    let result;
    try {
        const load = path => import(pathToFileURL(join(backend, 'apps', 'api', path)).href);
        ({ sequelize } = await load('config/database.js'));
        const { default: Credential } = await load('src/models/sunat_credentials.js');
        if (!process.env.ENCRYPTION_KEY) throw new Error();
        const { report, candidates } = await prepareSolImport(input, rucs => Credential.findAll({
            where: { ruc: rucs }, attributes: ['ruc', 'activo'], raw: true, logging: false,
        }));
        result = !candidates.length || report.planId !== input.planId ? { stale: true }
            : { created: await insertNewCredentials(sequelize, Credential, candidates) };
    } catch {
        result = null;
    } finally {
        await sequelize?.close().catch(() => {});
    }
    process.send(result, () => process.disconnect());
});
