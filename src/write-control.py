"""Build the local operational workbook without depending on Codex."""

import json
import sys

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter


FIELDS = (
    ("ruc", "RUC", 15),
    ("razonSocial", "Razón social", 39),
    ("estado", "Estado", 32),
    ("credencial", "Almacén SOL", 24),
    ("excel", "Beneficiario-final.xlsx", 22),
    ("fichaRuc", "Ficha RUC", 24),
    ("tRegistro", "T-Registro", 31),
    ("declaraciones", "Declaraciones", 32),
    ("pendientes", "Campos pendientes (número)", 18),
    ("campos", "Columnas o condiciones pendientes", 48),
    ("error", "Último error", 48),
    ("segundos", "Tiempo completado (s)", 18),
    ("segundosUltimoIntento", "Intento interrumpido (s)", 18),
    ("carpeta", "Carpeta de entrega", 40),
)


def text_cell(sheet, row, col, value):
    cell = sheet.cell(row=row, column=col, value=value)
    if isinstance(value, str):
        cell.data_type = "s"
    return cell


def main():
    rows = json.load(sys.stdin.buffer)
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Control general"
    sheet.sheet_view.showGridLines = False
    sheet.freeze_panes = "C5"
    sheet.column_dimensions["A"].width = 2.83
    sheet["B2"] = "Control general de documentación SOL"
    sheet["B2"].font = Font(name="Helvetica Neue", size=14, color="253E53", bold=True)
    sheet["B3"] = "El control distingue el expediente generado de los documentos pendientes de SUNAT."
    sheet["B3"].font = Font(name="Helvetica Neue", size=10, color="526171", italic=True)
    for column, (_, label, width) in enumerate(FIELDS, 2):
        sheet.column_dimensions[get_column_letter(column)].width = width
        sheet.cell(2, column).border = Border(bottom=Side(style="thin", color="BDC9D3"))
        cell = text_cell(sheet, 4, column, label)
        cell.fill = PatternFill("solid", fgColor="F2F2F2")
        cell.font = Font(name="Helvetica Neue", size=10, bold=True, color="273647")
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    sheet.row_dimensions[4].height = 28
    for row_number, row in enumerate(rows, 5):
        sheet.row_dimensions[row_number].height = 30
        for column, (key, _, _) in enumerate(FIELDS, 2):
            cell = text_cell(sheet, row_number, column, row.get(key))
            cell.font = Font(name="Helvetica Neue", size=10, color="273647")
            cell.alignment = Alignment(vertical="center", wrap_text=True)
            if key in {"segundos", "segundosUltimoIntento"}:
                cell.number_format = "0.0"
    sheet.auto_filter.ref = f"B4:O{max(4, len(rows) + 4)}"
    workbook.calculation.calcMode = "autoNoTable"
    workbook.calculation.iterate = True
    workbook.calculation.iterateCount = 100
    workbook.calculation.iterateDelta = 0.001
    workbook.save(sys.argv[1])


if __name__ == "__main__":
    main()
