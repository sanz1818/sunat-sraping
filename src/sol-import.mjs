import { fork } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { documentedAuthorizations, indexCompanies, readAuthorizationManifests } from './credential-coverage.mjs';
import { readCredentialCoverage } from './pilot-sol.mjs';
import { buildImportPlan, readImportIndex, readWorkbook } from './sol-import-plan.mjs';
import { LabError } from './session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function prepareSolImport(input, readCoverage) {
    const index = await readImportIndex(input.indexPath);
    const manifests = await readAuthorizationManifests(input.authorizations);
    const authorized = documentedAuthorizations(manifests);
    const workbook = await readWorkbook(input.bookPath);
    const metadata = await readCoverage([...indexCompanies(index).keys()]);
    const plan = buildImportPlan(index, metadata, authorized, workbook);
    plan.report.archivosAutorizacionConsultados = manifests.length;
    return plan;
}

function applyInBackend(backend, input) {
    return new Promise((resolve, reject) => {
        const failure = new LabError('La importación no se confirmó. Consulta la cobertura antes de reintentar.');
        const child = fork(new URL('./backend-sol-import.mjs', import.meta.url), {
            cwd: backend, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        const timeout = setTimeout(() => child.kill(), 90_000);
        child.once('close', () => clearTimeout(timeout));
        child.once('error', () => reject(failure));
        child.once('exit', () => reject(failure));
        child.once('message', result => {
            if (Number.isInteger(result?.created)) resolve(result.created);
            else if (result?.stale) reject(new LabError('El plan cambió o no tiene empresas aptas. Vuelve a simular.'));
            else reject(failure);
        });
        child.send({ backend, ...input }, error => { if (error) reject(failure); });
    });
}

export async function runSolImport(args, apply) {
    const options = new Map();
    const authorizations = [];
    for (let i = 0; i < args.length; i += 2) {
        const [flag, value] = args.slice(i, i + 2);
        if (!value || value.startsWith('--')) throw new LabError('Falta el valor de una opción de importación.');
        if (flag === '--autorizaciones') authorizations.push(resolve(value));
        else if (['--archivo', '--backend', '--confirmar-plan'].includes(flag) && !options.has(flag)) options.set(flag, value);
        else throw new LabError('Opciones inválidas para la importación SOL.');
    }
    const planId = options.get('--confirmar-plan');
    if (!options.has('--archivo') || !options.has('--backend') || (!apply && planId)
        || (apply && (!/^[a-f0-9]{64}$/.test(planId ?? '') || !authorizations.length))) {
        throw new LabError('Indica el Excel y el backend. La importación exige un plan simulado y un archivo de autorizaciones explícito.');
    }
    const backend = resolve(options.get('--backend'));
    const input = {
        indexPath: join(root, 'indice_sol.json'),
        bookPath: resolve(options.get('--archivo')),
        authorizations,
    };
    if (apply) return applyInBackend(backend, { ...input, planId });
    const { report } = await prepareSolImport(input, rucs => readCredentialCoverage(backend, rucs));
    const consultadoEn = new Date().toISOString();
    const folder = join(root, 'outputs', 'simulacion-importacion-sol');
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'simulacion-' + consultadoEn.replace(/:/g, '-') + '.json');
    await writeFile(path, JSON.stringify({ consultadoEn, ...report }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    return path;
}
