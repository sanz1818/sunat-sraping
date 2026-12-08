import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBusinessMobile, normalizeDate, normalizePercentage, normalizePhone, reconcileFicha } from '../src/beneficiario-data.mjs';
import { applyTRegistroConsultations, prepareBeneficiario, reconcileCertifiedFicha } from '../src/beneficiario-final.mjs';
import { extractCertifiedFicha } from '../src/beneficiario-pdf.mjs';

test('normaliza sin inferir fechas, números, prefijos ni porcentajes faltantes', () => {
    assert.equal(normalizeDate('29/02/2024'), '2024-02-29');
    assert.equal(normalizeDate('29/02/2023'), null);
    assert.equal(normalizePhone('+51 (999) 000-000'), '+51999000000');
    assert.equal(normalizePhone('-'), null);
    assert.deepEqual(normalizeBusinessMobile('01 - 999 000 000'), { numero: '999000000', codigoConsignado: '01' });
    assert.deepEqual(normalizeBusinessMobile('+51 999000000'), { numero: '+51999000000', codigoConsignado: null });
    assert.equal(normalizePercentage('9,15%'), 9.15);
    assert.equal(normalizePercentage('0'), 0);
    assert.equal(normalizePercentage('120'), null);
});

test('contrasta por documento, mantiene roles separados y deja datos personales sin evidencia en blanco', () => {
    const snapshot = {
        rucs: ['20000000000'],
        company: [
            ['Apellidos y Nombres o Razón Social', 'SOCIEDAD DE PRUEBAS'],
            ['Fecha de Inicio de Actividades', '02/01/2020'],
            ['Teléfono Móvil 1', '999 000-000'],
        ],
        representatives: [['DOC. NACIONAL DE IDENTIDAD -00000001', 'PERSONA REPRESENTANTE', '03/02/1980', 'GERENTE GENERAL', '02/01/2020']],
        linked: [
            ['DOC. NACIONAL DE IDENTIDAD - 00000002', 'PERSONA SOCIA', '08/03/1990', 'SOCIO', '02/01/2020', 'PERÚ', '40,00'],
            ['DOC. NACIONAL DE IDENTIDAD - 00000003', 'PERSONA VINCULADA', '05/02/1990', 'APODERADO', '02/01/2020', '-', '-'],
        ],
    };
    const pdf = [
        'Reporte de Ficha RUC   SOCIEDAD DE PRUEBAS  20000000000', 'Información General del Contribuyente',
        'Apellidos y nombres o razón social  SOCIEDAD DE PRUEBAS',
        'Fecha de Inicio de Actividades  02/01/2020', 'Teléfono móvil 999 000-000',
        'Representantes Legales', 'PERSONA REPRESENTANTE  GERENTE GENERAL    03/02/1980   02/01/2020',
        '00000001', 'Otras Personas Vinculadas',
        'PERSONA SOCIA         SOCIO          08/03/1990      02/01/2020          PERÚ    40.00',
        '00000002', '', '', '', '', '', '', '',
        'PERSONA VINCULADA   APODERADO          05/02/1990       02/01/2020          -       -',
        '00000003', 'Establecimientos Anexos',
    ].join('\n');
    const data = reconcileFicha(snapshot, pdf);
    assert.equal(data.vinculados[0].documento.contrastePdf, 'coincide');
    assert.equal(data.vinculados[0].participacion.contrastePdf, 'coincide');
    assert.throws(() => reconcileFicha({ ...snapshot, rucs: ['20000000001'] }, pdf), /RUC/);
    const result = prepareBeneficiario(data);
    assert.equal(result.filas.length, 1);
    assert.equal(result.filas[0].C, '00000002');
    assert.equal(result.filas[0].E, '1990-03-08');
    assert.equal(result.filas[0].Y, '00000001');
    assert.equal(result.filas[0].X, '999000000');
    for (const col of ['F', 'G', 'I', 'J', 'K', 'L', 'M', 'S', 'U']) assert.equal(result.filas[0][col], undefined);
    assert.equal(result.pendientes[0].condicionBeneficiarioFinal, 'pendiente_de_validacion');
    assert.equal(result.pendientes[0].filaExcel, 7);
    const query = {
        documento: '00000002', nombre: 'PERSONA SOCIA', fechaNacimiento: '1990-03-08',
        campos: { nacionalidad: 'PERÚ', domicilio: 'DOMICILIO DE PRUEBA', telefono: '', correo: 'No registra',
            estadoCivil: 'SOLTERO' },
    };
    const supplemented = prepareBeneficiario(applyTRegistroConsultations(data, [query]));
    assert.equal(supplemented.filas[0].F, 'PERÚ');
    assert.equal(supplemented.filas[0].G, 'DOMICILIO DE PRUEBA');
    assert.equal(supplemented.filas[0].K, 'SOLTERO');
    assert.equal(supplemented.filas[0].I, undefined);
    assert.equal(supplemented.filas[0].J, undefined);
    assert.equal(supplemented.pendientes[0].fuentes.F.selector, '#widget_selNacionalidad');
    assert.throws(() => applyTRegistroConsultations(data, [{ ...query, fechaNacimiento: '1990-08-03' }]), /único socio/);
    assert.throws(() => applyTRegistroConsultations(data, [query, query]), /más de una consulta/);

    const activeQuery = {
        ...query, via: 'registro_individual', segundaDireccion: { estado: 'sin_valor' },
        campos: { ...query.campos, telefono: '999000000', correo: 'contabilidad@example.test' },
    };
    const activePerson = applyTRegistroConsultations(data, [activeQuery]);
    const activeExcel = prepareBeneficiario(activePerson);
    assert.equal(activePerson.vinculados[0].datosTRegistro.correo.fuente.selector, '#txtCorreo');
    assert.equal(activeExcel.filas[0].I, '999000000');
    assert.equal(activeExcel.filas[0].J, undefined);
    assert.match(activeExcel.pendientes[0].campos.find(field => field.columna === 'J').motivo, /confirmar que sea personal/);
    assert.equal(activeExcel.pendientes[0].fuentes.F.selector, '#selNacionalidad');
    assert.equal(activeExcel.pendientes[0].verificacionTRegistro.segundaDireccion.estado, 'sin_valor');
    const confirmedQuery = { ...activeQuery, correoPersonalConfirmado: true,
        campos: { ...activeQuery.campos, correo: 'persona@example.test' } };
    assert.equal(prepareBeneficiario(applyTRegistroConsultations(data, [confirmedQuery])).filas[0].J, 'persona@example.test');
});

test('reconstruye un socio desde el PDF certificado sin una segunda descarga', () => {
    const layout = (...columns) => columns.reduce((line, [start, label]) => line.padEnd(start) + label, '');
    const header = layout([4, 'Tipo y Nro.Doc.'], [25, 'Apellidos y Nombres'], [57, 'Vínculo'], [86, 'Fecha Desde'], [119, 'Porcentaje']);
    const source = [
        'Reporte de Ficha RUC', 'SOCIEDAD DE PRUEBA', '20000000000', 'Información General del Contribuyente',
        'Fecha de Inicio de Actividades        02/01/2020', 'Teléfono Móvil 1        51 - 999000000',
        'Datos de la Persona Natural / Datos de la Empresa',
        'Fecha Inscripción RR.PP  02/04/2010', 'Número de Partida Registral  00000017',
        'Otras Personas Vinculadas', header,
        layout([22, 'PERSONA DE']),
        layout([57, 'SOCIO'], [77, '08/03/1990'], [91, '02/01/2020'], [119, '40.0000']),
        layout([32, 'PRUEBA']),
        '    DOC. NACIONAL', '    DE IDENTIDAD -', '        00000002', 'Establecimientos Anexos',
    ].join('\n');
    const data = extractCertifiedFicha(source);
    assert.equal(data.empresa.telefonoMovil.valor, '999000000');
    assert.equal(data.empresa.telefonoMovil.codigoConsignado, '51');
    assert.equal(data.vinculados[0].nombre.valor, 'PERSONA DE PRUEBA');
    assert.equal(data.vinculados[0].nombre.fuente.soporte, 'PDF');
    assert.equal(data.vinculados[0].participacion.valor, 40);
    assert.equal(data.vinculados[0].documento.valor.numero, '00000002');
    const mapped = prepareBeneficiario(data);
    assert.equal(mapped.filas[0].S, '2010-04-02');
    assert.equal(mapped.filas[0].T, '00000017');
    assert.equal(mapped.filas[0].AA, 'SOCIO desde el 02/01/2020');
    assert.throws(() => extractCertifiedFicha(source.replace('00000002', 'ERRÓNEO')), /certeza/);
});

test('la extracción parcial conserva el socio identificable y deja pendiente el documento dudoso', () => {
    const row = (...columns) => columns.reduce((line, [start, value]) => line.padEnd(start) + value, '');
    const header = row([4, 'Tipo y Nro.Doc.'], [25, 'Apellidos y Nombres'], [57, 'Vínculo'], [86, 'Fecha Desde'], [119, 'Porcentaje']);
    const person = dni => [header, row([23, 'PERSONA DE']), row([55, 'SOCIO'], [70, '-'], [83, '02/01/2020']),
        row([30, 'PRUEBA']), '    DOC. NACIONAL', '    DE IDENTIDAD -', '        ' + dni];
    const pdf = ['Reporte de Ficha RUC', 'SOCIEDAD DE PRUEBA', '20000000000', 'Información General del Contribuyente',
        'Otras Personas Vinculadas', ...person('00000002'), ...person('ILEGIBLE'), 'Establecimientos Anexos'].join('\n');
    const data = extractCertifiedFicha(pdf, { parcial: true });
    assert.equal(data.vinculados.length, 1);
    assert.equal(data.vinculados[0].nombre.valor, 'PERSONA DE PRUEBA');
    assert.equal(data.vinculados[0].fechaNacimiento, null);
    assert.equal(data.vinculados[0].fechaDesde.valor, '2020-01-02');
    assert.equal(data.vinculados[0].participacion, null);
    assert.deepEqual(data.incidencias.map(item => item.registro), [2]);
    assert.throws(() => extractCertifiedFicha(pdf), /certeza/);
});

test('la conciliación autenticada conserva socios certificados que no llegaron al HTML', () => {
    const row = (...columns) => columns.reduce((line, [start, value]) => line.padEnd(start) + value, '');
    const header = row([4, 'Tipo y Nro.Doc.'], [25, 'Apellidos y Nombres'], [57, 'Vínculo'], [86, 'Fecha Desde'], [119, 'Porcentaje']);
    const pdf = ['Reporte de Ficha RUC', 'SOCIEDAD DE PRUEBA', '20000000000', 'Información General del Contribuyente',
        'Otras Personas Vinculadas', header, row([23, 'PERSONA DE']), row([55, 'SOCIO'], [70, '03/02/1980'], [83, '02/01/2020']),
        row([30, 'PRUEBA']), '    DOC. NACIONAL', '    DE IDENTIDAD -', '        00000002', 'Establecimientos Anexos'].join('\n');
    const snapshot = { rucs: ['20000000000'], company: [['Apellidos y Nombres o Razón Social', 'SOCIEDAD DE PRUEBA']],
        representatives: [], linked: [] };
    const data = reconcileCertifiedFicha(snapshot, pdf);
    assert.equal(prepareBeneficiario(data).filas[0].C, '00000002');
    assert.equal(prepareBeneficiario(data).filas[0].E, '1980-02-03');
    assert.equal(prepareBeneficiario(data).filas[0].P, undefined);
    assert.equal(data.vinculados[0].documento.fuente.soporte, 'PDF');
    assert.match(data.incidencias[0].motivo, /sin una fila correspondiente/);
});
