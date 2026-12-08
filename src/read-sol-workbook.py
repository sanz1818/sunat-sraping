"""Send only in-memory XLSX cell values to the importer as binary frames."""

import io
import struct
import sys
from zipfile import ZipFile

from openpyxl import load_workbook


def main():
    data = sys.stdin.buffer.read(20 * 1024 * 1024 + 1)
    if len(data) > 20 * 1024 * 1024:
        return 1
    with ZipFile(io.BytesIO(data)) as archive:
        if sum(part.file_size for part in archive.infolist()) > 64 * 1024 * 1024:
            return 1
    book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    try:
        if len(book.worksheets) > 64:
            return 1
        out = sys.stdout.buffer
        for ordinal, sheet in enumerate(book.worksheets, 1):
            hidden = 8 if sheet.sheet_state != "visible" else 0
            if (sheet.max_row or 0) > 20000 or (sheet.max_column or 0) > 100:
                return 1
            for row_number, row in enumerate(sheet.iter_rows(), 1):
                if row_number > 20000 or len(row) > 100:
                    return 1
                for column, cell in enumerate(row, 1):
                    if cell.value is None:
                        continue
                    if cell.data_type in {"s", "inlineStr"} and isinstance(cell.value, str):
                        flag, value = 1, cell.value.encode("utf-8")
                    elif cell.data_type == "n" and type(cell.value) is int:
                        flag, value = 2, str(cell.value).encode("ascii")
                    else:
                        flag, value = 3, b""
                    if len(value) > 65535:
                        return 1
                    out.write(struct.pack(">HIHBI", ordinal, row_number, column, flag | hidden, len(value)))
                    out.write(value)
        return 0
    finally:
        book.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
