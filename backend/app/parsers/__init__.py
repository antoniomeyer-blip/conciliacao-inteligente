"""Ponto de entrada dos parsers: valida o arquivo e devolve registros normalizados."""
from __future__ import annotations

import hashlib
from decimal import Decimal

from .common import ParseError
from .common import norm
from .mapping import SOURCES, auto_map, find_header_row, parse_grid
from .ofx import parse_ofx
from .tabular import detect_format, read_grid, read_pdf_statement_text

ALLOWED_EXT = {".xlsx", ".xlsm", ".xls", ".csv", ".ofx", ".txt", ".pdf", ".qfx"}
MAX_BYTES = 10 * 1024 * 1024

__all__ = ["ParseError", "parse_file", "SOURCES", "ALLOWED_EXT", "MAX_BYTES"]


def _looks_like_payments(grid: list[list]) -> bool:
    """Relatório de pagamentos realizados (uma linha por ordem de pagamento/crédito em conta)."""
    hr = find_header_row(grid, "payments")
    if hr is None:
        return False
    mp = auto_map([str(c or "") for c in grid[hr]], "acquirer")
    return "payment_order" in mp and "gross" not in mp and "brand" not in mp


def _merchant(grid: list[list]) -> str | None:
    for row in grid[:10]:
        cells = [str(c or "").strip() for c in row]
        for i, c in enumerate(cells[:-1]):
            if "merchant" in norm(c) or "estabelecimento" in norm(c):
                if cells[i + 1]:
                    return cells[i + 1]
    return None


def parse_file(filename: str, data: bytes, source: str, settings: dict,
               mapping: dict | None = None, header_row: int | None = None, canal: str | None = None) -> dict:
    if source not in SOURCES:
        raise ParseError("Origem de arquivo inválida.")
    ext = ("." + filename.rsplit(".", 1)[-1].lower()) if "." in filename else ""
    if ext and ext not in ALLOWED_EXT:
        raise ParseError(f"Extensão '{ext}' não suportada. Use XLSX, XLS, CSV, OFX, TXT ou PDF.")
    if len(data) > MAX_BYTES:
        raise ParseError("Arquivo maior que o limite de 10 MB.")
    fmt = detect_format(filename, data)
    sha = hashlib.sha256(data).hexdigest()

    if fmt == "ofx":
        if source != "bank":
            raise ParseError("Arquivos OFX são extratos bancários. Envie-o na área 'Extrato bancário'.")
        parsed = parse_ofx(data)
        result = {"needs_mapping": False, "records": parsed["records"], "meta": parsed["meta"],
                  "warnings": [], "columns": [], "mapping": {}, "preview": [], "missing": []}
    else:
        grid = read_grid(fmt, data)
        if source in ("acquirer", "payments") and mapping is None:
            source = "payments" if _looks_like_payments(grid) else "acquirer"
        result = parse_grid(grid, source, settings, mapping, header_row)
        if fmt == "pdf" and source == "bank" and result["needs_mapping"] and mapping is None:
            result = parse_grid(read_pdf_statement_text(data), source, settings, None, 0)
        result["meta"] = {"formato": fmt.upper()}
        if source in ("acquirer", "payments"):
            merchant = _merchant(grid)
            canal = canal or ("link" if "link" in norm(filename) else "maquininha")
            result["meta"].update(estabelecimento=merchant, canal=canal,
                                  tipo="pagamentos_realizados" if source == "payments" else "vendas_recebidas")
            for r in result["records"]:
                r["extra"]["canal"] = canal
                if merchant:
                    r["extra"]["estabelecimento"] = merchant
        if result["records"]:
            dates = sorted(r["date"] for r in result["records"] if r.get("date"))
            if dates:
                result["meta"]["periodo_inicio"], result["meta"]["periodo_fim"] = dates[0], dates[-1]
    result.update(format=fmt, sha256=sha, size=len(data), filename=filename, source=source)
    recs = result["records"]
    result["meta"]["registros"] = len(recs)
    result["meta"]["valor_total"] = str(sum((Decimal(r["amount"]) for r in recs), Decimal(0)))
    return result
