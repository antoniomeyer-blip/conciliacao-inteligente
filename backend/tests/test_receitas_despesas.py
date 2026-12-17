"""Importação separada de receitas e despesas, relatório de pagamentos realizados e conciliação de cartões."""
from datetime import date
from decimal import Decimal

from fastapi.testclient import TestClient

from app.engine import reconcile, summarize
from app.parsers import parse_file

HEAD = ('"Data";"Conta";"Categoria";"Descrição";"Fornecedor";"Parcela";"Competência";"Receita";"Despesa";"Desconto";'
        '"Multa";"Juros";"Vencimento";"Pagamento";"Valor pago";"Forma pagamento";"Documento";"Natureza";"Observação"\n')


def line(d, conta, desc, receita, despesa, pago, forma, doc="", forn="", parcela=""):
    return (f'"{d}";"{conta}";"Vendas";"{desc}";"{forn}";"{parcela}";"{d}";"{receita}";"{despesa}";"0,00";"0,00";"0,00";'
            f'"{d}";"{d if pago else ""}";"{pago}";"{forma}";"{doc}";"{"Receita" if receita else "Despesa"}";""\n')


RECEITAS = (HEAD
            + line("05/10/2026", "Sipag Master Card Crédito", "Baixa venda 1 - A", "100,00", "", "100,00", "Sipag Master Card Crédito", "1001")
            + line("05/10/2026", "Sipag Master Card Crédito", "Baixa venda 2 - B", "50,01", "", "50,01", "Sipag Master Card Crédito", "1002")
            + line("05/10/2026", "Sipag Visa Débito", "Baixa venda 3 - C", "80,00", "", "80,00", "Sipag Visa Débito", "1003")
            + line("06/10/2026", "Sipag Visa Crédito", "Baixa venda 4 - D", "219,85", "", "219,85", "Sipag Visa Crédito", "184000link")
            + line("06/10/2026", "Sicoob Cooperativa", "Baixa venda 5 - Maria Souza", "120,00", "", "120,00", "Depósito em conta")
            + line("06/10/2026", "Caixa - Loja", "Baixa venda 6 - E", "45,00", "", "45,00", "Dinheiro")
            + line("06/10/2026", "Sicoob Cooperativa", "Baixa venda 7 - F", "30,00", "", "30,00", "Troca de serviços")
            + line("20/12/2026", "Sipag Visa Crédito", "Baixa venda 8 - G", "70,00", "", "", "Sipag Visa Crédito", "1008", parcela="2 de 3"))
DESPESAS = (HEAD
            + line("06/10/2026", "Sicoob Cooperativa", "INSS", "", "-500,00", "500,00", "Boleto", forn="GPS")
            + line("06/10/2026", "Sicoob Cooperativa", "Fornecedor X", "", "-300,00", "300,00", "Boleto", forn="X LTDA")
            + line("07/10/2026", "Cartão Sicoob", "Material", "", "-90,00", "90,00", "Cartão Sicoob", forn="Y"))
PAGAMENTOS = ("Adquirente:;Bancoob;\nNúmero Merchant:;100000000001;\nData Início:;01/10/2026;\nData Final:;31/10/2026;\n\n"
              "Número Ordem Pagamento;Data Efetiva Pagamento;Valor Pagamento Líquido;Número Banco;Número Agência;"
              "Número Conta Corrente;Descrição Status Pagamento;Modo de Captura\n"
              "700001;05/10/2026;150,00;756;1;1;Pagamento Realizado;NENHUM\n"
              "700002;05/10/2026;80,00;756;1;1;Pagamento Realizado;NENHUM\n")
PAGAMENTOS_LINK = PAGAMENTOS.replace("700001;05/10/2026;150,00", "800001;06/10/2026;216,64").replace(
    "700002;05/10/2026;80,00;756;1;1;Pagamento Realizado;NENHUM\n", "")
EXTRATO = ("DATA;DOCUMENTO;HISTÓRICO;INFORMAÇÕES COMPLEMENTARES;VALOR\n"
           "05/10/2026;111;CR COMPRAS MASTERCARD;SIPAG_Cred._Mastercard;150,00\n"
           "05/10/2026;112;CR COMPRAS VISA ELECTRON;SIPAG_Deb._Visa Electron;80,00\n"
           "06/10/2026;113;CR COMPRAS VISA;SIPAG_Cred._Visa;216,64\n"
           "06/10/2026;Pix;PIX RECEBIDO - OUTRA IF;Recebimento Pix MARIA SOUZA;120,00\n"
           "06/10/2026;0;DÉB.CONV.TRIBUTOS FEDERAIS - RFB;;-500,00\n"
           "06/10/2026;9901;DÉB.TIT.COMPE EFETIVADO;;-300,00\n")


def parse_all(settings):
    out = {}
    for name, content, source in (("receitas.csv", RECEITAS, "erp"), ("despesas.csv", DESPESAS, "erp"),
                                  ("pagamentos_maquininha.csv", PAGAMENTOS, "acquirer"),
                                  ("pagamentos_linkpagamento.csv", PAGAMENTOS_LINK, "acquirer"),
                                  ("extrato.csv", EXTRATO, "bank")):
        r = parse_file(name, content.encode("cp1252"), source, settings)
        out.setdefault(r["source"], []).extend(r["records"])
    return out


def test_classificacao_receitas_e_despesas(settings):
    r = parse_file("receitas.csv", RECEITAS.encode("cp1252"), "erp", settings)
    kinds = [(x.get("kind"), x.get("brand"), x.get("modality"), x["extra"].get("canal")) for x in r["records"]]
    assert kinds[0] == ("cartao", "mastercard", "credito", "maquininha")
    assert kinds[2] == ("cartao", "visa", "debito", "maquininha")
    assert kinds[3] == ("cartao", "visa", "credito", "link")
    assert kinds[4][0] is None and kinds[5][0] == "dinheiro" and kinds[6][0] == "troca"
    d = parse_file("despesas.csv", DESPESAS.encode("cp1252"), "erp", settings)
    assert [x.get("kind") for x in d["records"]] == [None, None, "cartao_empresa"]
    assert all(Decimal(x["amount"]) < 0 for x in d["records"])


def test_relatorio_pagamentos_realizados(settings):
    r = parse_file("Relatorio_Pagamentos_Realizados_sipag-linkpagamento.csv", PAGAMENTOS_LINK.encode("cp1252"),
                   "acquirer", settings)
    assert r["source"] == "payments" and r["meta"]["canal"] == "link"
    assert r["meta"]["estabelecimento"] == "100000000001"
    rec = r["records"][0]
    assert rec["ids"]["payment_order"] == "800001" and rec["amount"] == "216.64" and rec["date"] == "2026-10-06"


def test_conciliacao_receitas_despesas_cartoes(settings):
    res = reconcile(parse_all(settings), settings, (date(2026, 10, 1), date(2026, 10, 10)))
    def find(src, desc):
        return next(t for t in res["transactions"] if t["source"] == src and t["description"].startswith(desc))

    st = lambda src, desc: find(src, desc)["status"]  # noqa: E731
    # duas vendas Mastercard (100,00 + 50,01) = crédito de 150,00, com 1 centavo de arredondamento
    assert st("erp", "Baixa venda 1 - A") == st("erp", "Baixa venda 2 - B") == "conciliado"
    assert st("erp", "Baixa venda 3 - C") == "conciliado"
    # link: bruto 219,85 no sistema, crédito líquido 216,64 (taxa ≈ 1,46%)
    t = find("erp", "Baixa venda 4 - D")
    assert t["status"] == "conciliado" and t["level"] == 5 and "1.46" in t["justification"]
    assert st("erp", "Baixa venda 5 - Maria") == "conciliado"
    assert st("erp", "Baixa venda 6 - E") == st("erp", "Baixa venda 7 - F") == "sem_movimento_bancario"
    assert st("erp", "Baixa venda 8 - G") == "pendente_liquidacao"
    # boleto de tributo debitado como convênio no banco
    assert st("erp", "INSS") == "conciliado" and st("erp", "Fornecedor X") == "conciliado"
    assert st("erp", "Material") == "sem_movimento_bancario"
    # ordens de pagamento da adquirente batem com os créditos do extrato
    assert all(t["status"] == "conciliado" for t in res["transactions"] if t["source"] == "payments")
    assert all(t["status"] == "conciliado" for t in res["transactions"] if t["source"] == "bank")
    s = summarize(res["transactions"], res["matches"])
    assert s["percentual_conciliacao"] == 100.0 and s["sem_movimento_bancario"] == "165.00"


def test_credito_de_cartao_sem_receita_no_sistema(settings):
    recs = parse_all(settings)
    recs["erp"] = [r for r in recs["erp"] if "venda 3" not in r["description"]]
    res = reconcile(recs, settings, (date(2026, 10, 1), date(2026, 10, 10)))
    b = next(t for t in res["transactions"] if t["source"] == "bank" and t["amount"] == "80.00")
    assert b["status"] == "nao_localizado_sistema" and "ordem de pagamento" in b["justification"]


def test_divergencia_de_cartao_sugerida(settings):
    recs = parse_all(settings)
    for r in recs["erp"]:
        if "venda 3" in r["description"]:
            r["amount"] = "129.90"  # estorno de 49,90 não lançado no sistema
    res = reconcile(recs, settings, (date(2026, 10, 1), date(2026, 10, 10)))
    t = next(t for t in res["transactions"] if t["source"] == "erp" and "venda 3" in t["description"])
    assert t["status"] == "divergencia_valor" and t["difference"] == "-49.90"
    assert any(m["state"] == "sugerido" and m["rule"] == "erp_cartao_banco_divergencia" for m in res["matches"])


def test_api_importacao_separada(settings):
    from app.main import app
    c = TestClient(app)
    tok = c.post("/api/auth/register", json={"company": "Pet", "name": "A", "email": "rd@exemplo.com",
                                             "password": "senha-forte-1"}).json()["token"]
    h = {"Authorization": f"Bearer {tok}"}
    ids = {}
    for slot, name, content in (("erp_receitas", "receitas.csv", RECEITAS), ("erp_despesas", "despesas.csv", DESPESAS),
                                ("bank", "extrato.csv", EXTRATO), ("acquirer_maquininha", "pagamentos_m.csv", PAGAMENTOS),
                                ("acquirer_link", "pagamentos_l.csv", PAGAMENTOS_LINK)):
        r = c.post("/api/files/parse", headers=h, data={"source": slot}, files={"file": (name, content.encode("cp1252"))})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["slot"] == slot and not body["needs_mapping"]
        ids.setdefault(slot, []).append(body["staged_id"])
    assert body["detected_source"] == "payments" and body["meta"]["canal"] == "link"
    # arquivo de despesas enviado na área de receitas gera alerta
    w = c.post("/api/files/parse", headers=h, data={"source": "erp_receitas"},
               files={"file": ("despesas.csv", DESPESAS.encode("cp1252"))}).json()["warnings"]
    assert any("arquivo de despesas" in x for x in w)
    r = c.post("/api/reconciliations", headers=h, json={"files": ids})
    assert r.status_code == 200, r.text
    rec = r.json()
    assert rec["totals"]["percentual_conciliacao"] == 100.0
    assert {f["source"] for f in rec["files"]} == {"erp_receitas", "erp_despesas", "bank", "acquirer_maquininha",
                                                    "acquirer_link"}
    # o canal vem da área escolhida, mesmo sem "link" no nome do arquivo
    assert {f["meta"]["canal"] for f in rec["files"] if f["source"].startswith("acquirer")} == {"maquininha", "link"}
    w = c.post("/api/files/parse", headers=h, data={"source": "acquirer_maquininha"},
               files={"file": ("sipag-linkpagamento.csv", PAGAMENTOS_LINK.encode("cp1252"))}).json()["warnings"]
    assert any("Link de pagamento" in x for x in w)
    # trocar o arquivo do link de uma conciliação já processada: nova versão, demais arquivos reaproveitados
    novo_link = PAGAMENTOS_LINK.replace("216,64", "200,00")
    sid = c.post("/api/files/parse", headers=h, data={"source": "acquirer_link"},
                 files={"file": ("link_corrigido.csv", novo_link.encode("cp1252"))}).json()["staged_id"]
    r2 = c.post(f"/api/reconciliations/{rec['id']}/replace", headers=h, json={"files": {"acquirer_link": [sid]}})
    assert r2.status_code == 200, r2.text
    v2 = r2.json()
    assert v2["version"] == 2 and v2["parent_id"] == rec["id"]
    names = sorted(f["filename"] for f in v2["files"])
    assert "link_corrigido.csv" in names and "pagamentos_l.csv" not in names and len(names) == 5
    regs = v2["totals"]["registros_por_fonte"]
    assert regs["erp"]["registros"] == 11 and regs["bank"]["registros"] == 6 and regs["payments"]["registros"] == 3
    # a ordem de 200,00 não existe no extrato; o crédito de 216,64 segue conciliado com a receita do link
    assert v2["totals"]["por_status"]["nao_localizado_banco"]["registros"] == 1
    # acrescentar um arquivo numa área que estava vazia também é permitido; área inválida é recusada
    assert c.post(f"/api/reconciliations/{rec['id']}/replace", headers=h, json={"files": {}}).status_code == 422

    # mesmo arquivo duas vezes
    a = c.post("/api/files/parse", headers=h, data={"source": "acquirer"},
               files={"file": ("p.csv", PAGAMENTOS.encode("cp1252"))}).json()["staged_id"]
    b = c.post("/api/files/parse", headers=h, data={"source": "acquirer"},
               files={"file": ("p2.csv", PAGAMENTOS.encode("cp1252"))}).json()["staged_id"]
    bank = c.post("/api/files/parse", headers=h, data={"source": "bank"},
                  files={"file": ("e.csv", EXTRATO.encode("cp1252"))}).json()["staged_id"]
    r = c.post("/api/reconciliations", headers=h, json={"files": {"bank": [bank], "acquirer": [a, b]}})
    assert r.status_code == 422 and "mais de uma vez" in r.json()["detail"]
