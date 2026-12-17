import json

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import ImportTemplate, StagedFile, User
from ..parsers import MAX_BYTES, SOURCES, ParseError, parse_file
from ..security import audit, current_user
from .settings import company_settings

router = APIRouter(prefix="/api/files", tags=["arquivos"])

# Áreas de importação da tela "Nova conciliação" -> origem usada pelo parser/motor
SLOTS = {
    "erp_receitas": ("erp", "Receitas (sistema financeiro)"),
    "erp_despesas": ("erp", "Despesas (sistema financeiro)"),
    "bank": ("bank", "Extrato bancário"),
    "acquirer_maquininha": ("acquirer", "Maquininha – pagamentos realizados"),
    "acquirer_link": ("acquirer", "Link de pagamento – pagamentos realizados"),
    "acquirer": ("acquirer", "Adquirente – vendas recebidas detalhadas"),
    "machine": ("machine", "Vendas da máquina de cartão"),
    "erp": ("erp", "Sistema financeiro/ERP"),  # compatibilidade: receitas e despesas no mesmo arquivo
}


def _slot_checks(slot: str, parsed: dict) -> list[str]:
    from decimal import Decimal
    recs = parsed.get("records") or []
    warns = []
    if slot in ("erp_receitas", "erp_despesas") and recs:
        neg = sum(1 for r in recs if Decimal(r["amount"]) < 0)
        pos = len(recs) - neg
        if slot == "erp_receitas" and neg:
            warns.append(f"{neg} lançamento(s) de DESPESA encontrados no arquivo de receitas. "
                         + ("Parece ser o arquivo de despesas: verifique a área." if neg > pos else "Eles serão conciliados normalmente."))
        if slot == "erp_despesas" and pos:
            warns.append(f"{pos} lançamento(s) de RECEITA encontrados no arquivo de despesas. "
                         + ("Parece ser o arquivo de receitas: verifique a área." if pos > neg else "Eles serão conciliados normalmente."))
        kinds = {}
        for r in recs:
            kinds[r.get("kind") or "outros"] = kinds.get(r.get("kind") or "outros", 0) + 1
        parsed["meta"]["composicao"] = kinds
        pend = sum(1 for r in recs if (r.get("extra") or {}).get("pago") is False)
        if pend:
            parsed["meta"]["a_receber_ou_pagar"] = pend
    return warns


def _summary(sf: StagedFile | None, parsed: dict, template: ImportTemplate | None) -> dict:
    recs = parsed["records"]
    return {
        "staged_id": sf.id if sf else None, "source": parsed["source"], "source_label": SOURCES[parsed["source"]],
        "filename": parsed["filename"], "size": parsed["size"], "format": parsed["format"],
        "sha256": parsed["sha256"], "needs_mapping": parsed["needs_mapping"], "missing": parsed.get("missing", []),
        "columns": parsed.get("columns", []), "mapping": parsed.get("mapping", {}),
        "header_row": parsed.get("header_row"), "fields": parsed.get("fields", []),
        "preview": parsed.get("preview", []), "raw_grid_head": parsed.get("raw_grid_head", []),
        "signature": parsed.get("signature"), "warnings": parsed.get("warnings", []), "meta": parsed.get("meta", {}),
        "template": {"id": template.id, "name": template.name} if template else None,
        "records_preview": [{k: v for k, v in r.items() if k != "raw"} for r in recs[:15]],
        "count": len(recs),
    }


@router.post("/parse")
async def parse(source: str = Form(...), file: UploadFile = File(...), mapping: str | None = Form(None),
                canal: str | None = Form(None),
                header_row: int | None = Form(None), save_template: bool = Form(False),
                template_name: str | None = Form(None), replace_staged_id: int | None = Form(None),
                user: User = Depends(current_user), db: Session = Depends(get_db)):
    if source not in SLOTS:
        raise HTTPException(422, "Área de importação inválida.")
    slot, source = source, SLOTS[source][0]
    if canal not in (None, "", "maquininha", "link"):
        raise HTTPException(422, "Canal inválido.")
    fixed_canal = {"acquirer_maquininha": "maquininha", "acquirer_link": "link"}.get(slot)
    if fixed_canal:
        canal = fixed_canal
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "Arquivo maior que o limite de 10 MB.")
    settings = company_settings(db, user.company_id)
    name = (file.filename or "arquivo").replace("\\", "/").split("/")[-1][:250]
    mp = None
    if mapping:
        try:
            mp = {k: int(v) for k, v in json.loads(mapping).items() if v not in (None, "", -1)}
        except (ValueError, AttributeError):
            raise HTTPException(422, "Mapeamento de colunas inválido.")
    template = None
    try:
        parsed = parse_file(name, data, source, settings, mp, header_row, canal or None)
        if mp is None and parsed.get("signature"):
            template = db.scalar(select(ImportTemplate).where(
                ImportTemplate.company_id == user.company_id, ImportTemplate.source == parsed["source"],
                ImportTemplate.signature == parsed["signature"]))
            if template:
                parsed = parse_file(name, data, parsed["source"], settings, template.mapping, template.header_row,
                                    canal or None)
    except ParseError as exc:
        audit(db, user, "arquivo_rejeitado", "file", "", source=slot, arquivo=name, motivo=str(exc))
        db.commit()
        raise HTTPException(422, str(exc))
    parsed["warnings"] = parsed.get("warnings", []) + _slot_checks(slot, parsed)
    lname = name.lower()
    if slot == "acquirer_maquininha" and "link" in lname:
        parsed["warnings"].append("O nome do arquivo indica link de pagamento: confira se ele não deveria ir na área “Link de pagamento”.")
    if slot == "acquirer_link" and ("maquin" in lname or "pos" in lname.replace("posi", "")):
        parsed["warnings"].append("O nome do arquivo indica maquininha: confira se ele não deveria ir na área “Maquininha”.")
    source = parsed["source"]
    if save_template and mp and parsed.get("signature") and not parsed["needs_mapping"]:
        existing = db.scalar(select(ImportTemplate).where(
            ImportTemplate.company_id == user.company_id, ImportTemplate.source == source,
            ImportTemplate.signature == parsed["signature"]))
        if existing:
            existing.mapping, existing.header_row = mp, parsed["header_row"]
            existing.name = template_name or existing.name
            template = existing
        else:
            template = ImportTemplate(company_id=user.company_id, source=source, signature=parsed["signature"],
                                      name=(template_name or f"Modelo {SOURCES[source]}")[:200],
                                      header_row=parsed["header_row"], mapping=mp)
            db.add(template)
        audit(db, user, "salvar_modelo_importacao", "template", "", source=source, nome=template.name)
    sf = None
    if not parsed["needs_mapping"]:
        if replace_staged_id:
            old = db.get(StagedFile, replace_staged_id)
            if old and old.company_id == user.company_id:
                db.delete(old)
        meta = {**parsed["meta"], "slot": slot, "origem": source}
        sf = StagedFile(company_id=user.company_id, user_id=user.id, source=slot, filename=name, size=len(data),
                        sha256=parsed["sha256"], format=parsed["format"], meta=meta,
                        records=parsed["records"])
        db.add(sf)
        db.flush()
        audit(db, user, "arquivo_validado", "staged_file", sf.id, source=slot, arquivo=name,
              registros=len(parsed["records"]), sha256=parsed["sha256"])
    db.commit()
    out = _summary(sf, parsed, template)
    out.update(slot=slot, slot_label=SLOTS[slot][1], detected_source=source,
               detected_label=SOURCES.get(source, source))
    return out


@router.get("/staged/{sid}")
def staged(sid: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    sf = db.get(StagedFile, sid)
    if not sf or sf.company_id != user.company_id:
        raise HTTPException(404, "Arquivo não encontrado ou já processado.")
    return {"id": sf.id, "source": sf.source, "filename": sf.filename, "meta": sf.meta, "count": len(sf.records),
            "records": [{k: v for k, v in r.items() if k != "raw"} for r in sf.records[:500]]}


@router.delete("/staged/{sid}")
def remove(sid: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    sf = db.get(StagedFile, sid)
    if sf and sf.company_id == user.company_id:
        db.delete(sf)
        db.commit()
    return {"ok": True}
