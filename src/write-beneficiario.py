"""Fill the original Excel package while retaining native validation extensions."""
import argparse
from copy import deepcopy
from datetime import date
from decimal import Decimal
import json
from pathlib import Path
import posixpath
import re
import sys
import unicodedata
from zipfile import ZipFile

from lxml import etree

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"
COLS = tuple("ABCDEFGHIJKLMNOPQRST") + ("V", "W", "X", "Y", "Z", "AA")
LABELS = (
    "correlativo", "tipo de documento", "dni", "nombres y apellidos", "fecha de nacimiento",
    "nacionalidad", "domicilio", "relacion con la empresa", "telefono", "correo electronico",
    "estado civil", "dni conyugue", "regimen patrimonial al conyugue", "tipo de valor",
    "numero de valores", "participacion %", "valor unitario nominal", "tipo de acciones",
    "fecha inscripcion rr pp", "numero de partida registral", "fecha de inicio de actividades",
    "correo electronico", "telefono movil", "dni representante legal",
    "apellidos y nombres del representante legal", "informacion de otras personas vinculadas",
)


class TemplateError(Exception):
    pass


def normalized(value):
    plain = unicodedata.normalize("NFKD", value or "").encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9%]+", " ", plain.lower()).strip()


def read_cell(shared, cell):
    if cell is None:
        return ""
    if cell.get("t") == "s":
        return "".join(shared[int(cell.findtext(NS + "v"))].itertext())
    return cell.findtext(NS + "v") or "".join(cell.xpath("./m:is//m:t/text()", namespaces={"m": NS[1:-1]}))


def worksheet_path(sheets, relationship):
    path = next(r.get("Target") for r in relationship if r.get("Id") == sheets.get(RID))
    return path.lstrip("/") if path.startswith("/") else posixpath.normpath(posixpath.join("xl", path))


def cell_value(cell, value):
    for child in list(cell):
        if etree.QName(child).localname in {"f", "v", "is"}:
            cell.remove(child)
    cell.attrib.pop("t", None)
    if value is None:
        return
    if isinstance(value, (Decimal, float, int)):
        etree.SubElement(cell, NS + "v").text = str(value)
        return
    cell.set("t", "inlineStr")
    text = etree.SubElement(etree.SubElement(cell, NS + "is"), NS + "t")
    text.set(XML_SPACE, "preserve")
    text.text = value


def date_number(iso, use_1904):
    epoch = date(1904, 1, 1) if use_1904 else date(1899, 12, 30)
    return (date.fromisoformat(iso) - epoch).days


def add_representatives(original, workbook, relationships, overrides, records, styles, use_1904):
    sheets = workbook.find(NS + "sheets")
    title = "Representantes Legales"
    if any(sheet.get("name", "").casefold() == title.casefold() for sheet in sheets):
        raise TemplateError("La plantilla original ya contiene una hoja de representantes legales.")
    sheet_id = max(int(sheet.get("sheetId")) for sheet in sheets) + 1
    part = f"xl/worksheets/sheet{sheet_id}.xml"
    while part in original.namelist():
        sheet_id += 1
        part = f"xl/worksheets/sheet{sheet_id}.xml"
    relationship_ids = {relationship.get("Id") for relationship in relationships}
    relationship_index = 1
    while f"rId{relationship_index}" in relationship_ids:
        relationship_index += 1
    relationship_id = f"rId{relationship_index}"
    etree.SubElement(sheets, NS + "sheet", {"name": title, "sheetId": str(sheet_id), RID: relationship_id})
    etree.SubElement(relationships, f"{{{etree.QName(relationships).namespace}}}Relationship", {
        "Id": relationship_id, "Target": part.removeprefix("xl/"),
        "Type": "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
    })
    content_types = etree.fromstring(original.read("[Content_Types].xml"))
    etree.SubElement(content_types, f"{{{etree.QName(content_types).namespace}}}Override", {
        "PartName": "/" + part,
        "ContentType": "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
    })

    worksheet = etree.Element(NS + "worksheet", nsmap={None: NS[1:-1]})
    etree.SubElement(worksheet, NS + "dimension", ref=f"A1:L{len(records) + 3}")
    columns = etree.SubElement(worksheet, NS + "cols")
    for i, width in enumerate((22, 24, 42, 30, 22, 18, 26, 34, 40, 20, 35, 52), 1):
        etree.SubElement(columns, NS + "col", min=str(i), max=str(i), width=str(width), customWidth="1")
    rows = etree.SubElement(worksheet, NS + "sheetData")
    fields = ("tipo", "documento", "nombre", "cargo", "nacimiento", "desde", "orden",
              "direccion", "ubigeo", "telefono", "correo", "fuente")
    headings = ("Tipo de documento", "Número de documento", "Apellidos y nombres", "Cargo",
                "Fecha de nacimiento", "Fecha desde", "Orden de representación",
                "Dirección", "Ubigeo", "Teléfono", "Correo", "Fuente")
    title_row = etree.SubElement(rows, NS + "row", r="2")
    cell_value(etree.SubElement(title_row, NS + "c", r="A2"), title)
    header = etree.SubElement(rows, NS + "row", r="3", ht="32", customHeight="1")
    for col, label in zip("ABCDEFGHIJKL", headings):
        cell_value(etree.SubElement(header, NS + "c", r=col + "3", s=styles[0]), label)
    for index, person in enumerate(records, 4):
        row = etree.SubElement(rows, NS + "row", r=str(index))
        for col, field in zip("ABCDEFGHIJKL", fields):
            value = person.get(field)
            if value is None:
                continue
            cell = etree.SubElement(row, NS + "c", r=col + str(index))
            if field in {"nacimiento", "desde"}:
                cell.set("s", styles[1])
                value = date_number(value, use_1904)
            cell_value(cell, value)
    for name, xml in ((part, worksheet), ("xl/workbook.xml", workbook),
                      ("xl/_rels/workbook.xml.rels", relationships), ("[Content_Types].xml", content_types)):
        overrides[name] = etree.tostring(xml, encoding="UTF-8", xml_declaration=True, standalone=True)


def update_refs(root, base_row, final_row):
    if final_row <= base_row:
        return
    dimension = root.find(NS + "dimension")
    if dimension is not None:
        ref = dimension.get("ref")
        if ref and ":" in ref:
            dimension.set("ref", re.sub(r"(?<=\D)\d+$", str(final_row), ref))
    for validation in root.xpath('.//*[local-name()="dataValidation"]'):
        ref_node = next((c for c in validation if etree.QName(c).localname == "sqref"), None)
        original_ref = ref_node.text if ref_node is not None else validation.get("sqref")
        if not original_ref:
            continue
        extended = []
        for ref in original_ref.split():
            match = re.fullmatch(r"(\$?[A-Z]+)\$?" + str(base_row), ref)
            extended.append(ref + ":" + match[1] + str(final_row) if match else ref)
        if ref_node is not None:
            ref_node.text = " ".join(extended)
        else:
            validation.set("sqref", " ".join(extended))


def adjust_dimensions(root, sheet_data, max_row, records):
    fixed = {1: 15, 2: 13, 3: 12, 5: 15, 9: 17, 11: 16, 19: 16, 20: 17, 22: 16, 24: 18, 25: 17}
    for index, col, minimum, cap in ((4, "D", 42, 58), (23, "W", 28, 54),
                                     (26, "Z", 30, 48), (27, "AA", 32, 42)):
        required = max((len(str(row.get(col, ""))) + 4 for row in records), default=0)
        fixed[index] = max(minimum, min(cap, required))
    for index, col, minimum, cap in ((7, "G", 42, 54), (10, "J", 26, 52)):
        required = max((len(str(row.get(col) or "")) for row in records), default=0)
        if required:
            fixed[index] = max(minimum, min(cap, required + 4))
    columns = root.find(NS + "cols")
    if columns is not None:
        for col in list(columns):
            start, end = int(col.get("min")), int(col.get("max"))
            boundaries = [index for index in sorted(fixed) if start <= index <= end]
            if not boundaries:
                continue
            position = columns.index(col)
            segments = []
            low = start
            for index in boundaries:
                if low < index:
                    segments.append((low, index - 1, None))
                segments.append((index, index, fixed[index]))
                low = index + 1
            if low <= end:
                segments.append((low, end, None))
            columns.remove(col)
            for offset, (low, high, width) in enumerate(segments):
                updated = deepcopy(col)
                updated.set("min", str(low))
                updated.set("max", str(high))
                if width is not None:
                    updated.set("width", str(max(width, float(col.get("width")))))
                    updated.set("customWidth", "1")
                columns.insert(position + offset, updated)
    for row in sheet_data:
        index = int(row.get("r"))
        height = 21 if index in {2, 3} else 78 if index == 6 else 51 if 7 <= index <= max_row else None
        if height is not None and float(row.get("ht", "0")) < height:
            row.set("ht", str(height))
            row.set("customHeight", "1")


def fill(template, output, payload):
    with ZipFile(template) as original:
        workbook = etree.fromstring(original.read("xl/workbook.xml"))
        rels = etree.fromstring(original.read("xl/_rels/workbook.xml.rels"))
        shared_path = "xl/sharedStrings.xml"
        shared = etree.fromstring(original.read(shared_path)) if shared_path in original.namelist() else []
        sheet_paths = [worksheet_path(sheet, rels) for sheet in workbook.find(NS + "sheets")]
        candidates = []
        for path in sheet_paths:
            root = etree.fromstring(original.read(path))
            cells = {cell.get("r"): cell for cell in root.iter(NS + "c")}
            row_headers = tuple(normalized(read_cell(shared, cells.get(col + "6"))) for col in COLS)
            if row_headers == LABELS and not read_cell(shared, cells.get("U6")).strip():
                candidates.append((path, root, cells))
        if len(candidates) != 1:
            raise TemplateError("La plantilla no coincide con la estructura de 26 campos verificada.")
        path, root, cells = candidates[0]
        sheet_data = root.find(NS + "sheetData")
        example = next((row for row in sheet_data if row.get("r") == "7"), None)
        if example is None or "A2" not in cells or "A3" not in cells:
            raise TemplateError("La plantilla no contiene las celdas de empresa y la fila de ejemplo.")
        row_styles = deepcopy(example)
        replaced_shared = set()

        def set_cell(cell, value):
            if cell.get("t") == "s" and cell.find(NS + "v") is not None:
                replaced_shared.add(int(cell.findtext(NS + "v")))
            cell_value(cell, value)

        set_cell(cells["A2"], payload["razonSocial"])
        if not isinstance(payload["ruc"], str) or not re.fullmatch(r"[0-9]{11}", payload["ruc"]):
            raise TemplateError("A3 requiere los once dígitos del RUC como texto.")
        set_cell(cells["A3"], payload["ruc"])
        style_sheet = etree.fromstring(original.read("xl/styles.xml"))
        xfs = style_sheet.find(NS + "cellXfs")
        text_styles = {}
        custom_formats = {int(x.get("numFmtId")): x.get("formatCode") for x in style_sheet.iter(NS + "numFmt")}
        p_style = int(cells["P7"].get("s", "0"))
        p_format = int(xfs[p_style].get("numFmtId", "0"))
        percentage_format = p_format in {9, 10} or "%" in custom_formats.get(p_format, "")
        properties = workbook.find(NS + "workbookPr")
        use_1904 = properties is not None and properties.get("date1904") in {"true", "1"}
        data_columns = set(COLS) | {"U"}
        for row in sheet_data:
            if int(row.get("r")) < 7:
                continue
            for cell in row:
                if re.match(r"[A-Z]+", cell.get("r"))[0] in data_columns:
                    set_cell(cell, None)

        final_row = 6 + len(payload["filas"])
        for index, record in enumerate(payload["filas"], 7):
            row = next((row for row in sheet_data if row.get("r") == str(index)), None)
            if row is None:
                row = deepcopy(row_styles)
                row.set("r", str(index))
                for cell in row:
                    cell.set("r", re.sub(r"\d+$", str(index), cell.get("r")))
                    cell_value(cell, None)
                sheet_data.append(row)
            target = {re.match(r"[A-Z]+", cell.get("r"))[0]: cell for cell in row}
            for col in COLS:
                value = record.get(col)
                if value is None:
                    continue
                if col in {"E", "S", "V"}:
                    value = date_number(value, use_1904)
                if col == "P" and percentage_format:
                    value = Decimal(str(value)) / 100
                cell = target.get(col)
                if cell is None:
                    raise TemplateError("Falta la celda formateada de una columna de la plantilla.")
                if col == "T":
                    source_id = int(cell.get("s", "0"))
                    if source_id not in text_styles:
                        copy = deepcopy(xfs[source_id])
                        copy.set("numFmtId", "49")
                        copy.set("applyNumberFormat", "1")
                        text_styles[source_id] = len(xfs)
                        xfs.append(copy)
                        xfs.set("count", str(len(xfs)))
                    cell.set("s", str(text_styles[source_id]))
                cell_value(cell, value)
        existing_end = max(int(row.get("r")) for row in sheet_data)
        update_refs(root, 7, max(existing_end, final_row))
        adjust_dimensions(root, sheet_data, final_row, payload["filas"])

        removed_links = set()
        hyperlinks = root.find(NS + "hyperlinks")
        if hyperlinks is not None:
            for link in list(hyperlinks):
                ref = link.get("ref", "").replace("$", "")
                coord = re.fullmatch(r"([A-Z]+)(\d+)", ref)
                if ref in {"A2", "A3"} or (coord and coord[1] in data_columns and int(coord[2]) >= 7):
                    removed_links.add(link.get(RID))
                    hyperlinks.remove(link)
            if not len(hyperlinks):
                root.remove(hyperlinks)
        overrides = {path: etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)}
        if text_styles:
            overrides["xl/styles.xml"] = etree.tostring(style_sheet, encoding="UTF-8", xml_declaration=True, standalone=True)
        if removed_links:
            rel_path = posixpath.join(posixpath.dirname(path), "_rels", posixpath.basename(path) + ".rels")
            if rel_path in original.namelist():
                links = etree.fromstring(original.read(rel_path))
                active_ids = {element.get(RID) for element in root.iter() if element.get(RID)}
                for link in list(links):
                    if link.get("Id") in removed_links - active_ids:
                        links.remove(link)
                overrides[rel_path] = etree.tostring(links, encoding="UTF-8", xml_declaration=True, standalone=True)
        if replaced_shared:
            references = []
            for sheet in sheet_paths:
                contents = root if sheet == path else etree.fromstring(original.read(sheet))
                references.extend(int(c.findtext(NS + "v")) for c in contents.iter(NS + "c") if c.get("t") == "s")
            for index in replaced_shared.difference(references):
                item = shared[index]
                item.clear()
                etree.SubElement(item, NS + "t").text = ""
            if "count" in shared.attrib:
                shared.set("count", str(len(references)))
            overrides[shared_path] = etree.tostring(shared, encoding="UTF-8", xml_declaration=True, standalone=True)
        if payload.get("representantes"):
            add_representatives(original, workbook, rels, overrides, payload["representantes"],
                                (cells["B6"].get("s", "0"), cells["E7"].get("s", "0")), use_1904)
        with ZipFile(output, "x") as generated:
            for member in original.infolist():
                data = overrides[member.filename] if member.filename in overrides else original.read(member.filename)
                generated.writestr(member, data)
            for name in overrides.keys() - set(original.namelist()):
                generated.writestr(name, overrides[name])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("template", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        fill(args.template, args.output, json.load(sys.stdin))
    except TemplateError as error:
        print(error, file=sys.stderr)
        return 2
    except Exception:
        print("No se pudo generar el Excel conservando la plantilla original.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
