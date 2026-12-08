"""Exercise the writer with synthetic values using an explicitly supplied template."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import warnings
from zipfile import ZipFile

from lxml import etree
from openpyxl import load_workbook


def verify(template):
    rows = [
        {"A": i, "B": "DNI", "C": f"{i:08}", "D": "PERSONA DE PRUEBA", "E": "1990-03-08",
         "H": "SOCIO", "P": 33.3, "S": "2010-04-02", "T": "00000017", "V": "2020-01-02",
         "X": "999000000", "Z": "NOMBRE COMPLETO DEL REPRESENTANTE DE PRUEBA", "AA": "SOCIO desde el 02/01/2020"}
        for i in range(1, 4)
    ]
    data = {"razonSocial": "SOCIEDAD DE PRUEBA", "ruc": "20000000000", "filas": rows}
    root = Path(__file__).resolve().parents[1]
    with TemporaryDirectory(dir=root) as temporary:
        output = Path(temporary) / "prueba.xlsx"
        subprocess.run(
            [sys.executable, str(root / "src" / "write-beneficiario.py"), str(template), str(output)],
            input=json.dumps(data), text=True, check=True,
        )
        with ZipFile(template) as original, ZipFile(output) as generated:
            assert generated.testzip() is None
            assert set(original.namelist()) == set(generated.namelist())
            changes = {name for name in original.namelist() if original.read(name) != generated.read(name)}
            assert changes <= {"xl/worksheets/sheet1.xml", "xl/sharedStrings.xml", "xl/worksheets/_rels/sheet1.xml.rels", "xl/styles.xml"}
            before = etree.fromstring(original.read("xl/worksheets/sheet1.xml"))
            after = etree.fromstring(generated.read("xl/worksheets/sheet1.xml"))
            xp = '//*[local-name()="dataValidation"]/*[local-name()="sqref"]/text()'
            assert before.xpath(xp) == ["M7"]
            assert after.xpath(xp) == ["M7:M9"]
            assert not after.xpath('//*[local-name()="hyperlink" and (@ref="J7" or @ref="W7")]')
        warnings.filterwarnings("ignore", message="Data Validation extension is not supported")
        actual = load_workbook(output)
        assert actual.sheetnames == load_workbook(template).sheetnames
        sheet = actual.worksheets[0]
        assert sheet["A2"].value == data["razonSocial"] and sheet["A3"].value == data["ruc"]
        assert sheet["C8"].value == "00000002"
        assert all(sheet[f"U{row}"].value is None for row in range(7, 10))
        assert all(sheet[f"{column}7"].value is None for column in ("F", "G", "I", "J", "K", "L", "M", "N"))
        assert sheet["P7"].value == 0.333
        assert sheet["E7"].value.strftime("%Y-%m-%d") == "1990-03-08"
        assert sheet["E7"].style_id == sheet["E9"].style_id
        assert sheet["A3"].data_type == "s"
        assert sheet["S7"].value.strftime("%Y-%m-%d") == "2010-04-02"
        assert sheet["T7"].value == "00000017" and sheet["T7"].data_type == "s" and sheet["T7"].number_format == "@"
        assert sheet["X7"].value == "999000000" and sheet["AA9"].value == rows[2]["AA"]
        assert sheet["Z7"].value == rows[0]["Z"]
        assert sheet.column_dimensions["B"].width >= 13
        assert sheet.column_dimensions["Z"].width >= 30
        assert sheet.row_dimensions[6].height >= 78 and sheet.row_dimensions[9].height >= 51
        assert sum(sheet.cell(6, col).value is not None for col in range(1, 28)) == 26
        extended = Path(temporary) / "representantes.xlsx"
        representative = {"tipo": "DNI", "documento": "00000008", "nombre": "REPRESENTANTE DE PRUEBA",
                          "cargo": "GERENTE", "nacimiento": "1990-03-08", "desde": "2010-04-02",
                          "direccion": "DOMICILIO FICTICIO", "correo": "prueba@example.test", "fuente": "PDF de prueba"}
        subprocess.run(
            [sys.executable, str(root / "src" / "write-beneficiario.py"), str(template), str(extended)],
            input=json.dumps({**data, "representantes": [representative]}), text=True, check=True,
        )
        with ZipFile(output) as baseline, ZipFile(extended) as revised:
            assert revised.testzip() is None
            for name in ("xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"):
                assert baseline.read(name) == revised.read(name)
        rep_sheet = load_workbook(extended)["Representantes Legales"]
        assert rep_sheet["B4"].value == "00000008" and rep_sheet["B4"].data_type == "s"
        assert rep_sheet["E4"].value.strftime("%Y-%m-%d") == representative["nacimiento"]
        assert rep_sheet["G4"].value is None and rep_sheet["K4"].value == representative["correo"]
    print("Plantilla verificada con datos sintéticos, hojas y validación nativa conservadas.")


if __name__ == "__main__":
    verify(Path(sys.argv[1]).resolve())
