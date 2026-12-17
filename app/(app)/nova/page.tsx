"use client";

import { AlertCircle, CheckCircle2, ChevronDown, Columns3, Eye, FileUp, Loader2, PlayCircle, Plus, RefreshCw, Trash2, Wand2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { DragEvent, useRef, useState } from "react";
import { PageHeader } from "@/components/AppShell";
import { Alert, Badge, Button, Field, Modal, inputCls } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import { brl, bytes, cx, dateBR, dateTimeBR } from "@/lib/format";

type Entry = { key: string; file: File; canal?: string; state: "uploading" | "ok" | "mapping" | "error"; result?: any; error?: string };
type SlotDef = { key: string; title: string; hint: string; examples: string; multi?: boolean; optional?: boolean; required?: boolean };

const SLOTS: SlotDef[] = [
  { key: "erp_receitas", title: "Receitas", hint: "Contas recebidas do sistema financeiro (pagas ou pagas e a receber).",
    examples: "Ex.: “receita paga 112026.csv” ou “Receitas pagas e a receber.csv/.pdf”" },
  { key: "erp_despesas", title: "Despesas", hint: "Contas pagas do sistema financeiro.",
    examples: "Ex.: “despesas 112026.csv” ou o PDF de lançamentos financeiros" },
  { key: "bank", title: "Extrato bancário", hint: "Extrato da conta corrente do mesmo período.", required: true,
    examples: "OFX (recomendado), XLSX ou PDF do Internet Banking" },
  { key: "acquirer_maquininha", title: "Maquininha (pagamentos realizados)",
    hint: "Relatório de Pagamentos Realizados da maquininha (POS) na SIPAG ou outra adquirente.",
    examples: "Ex.: “Relatório_Pagamentos_Realizados_sipag-maquininha.csv”" },
  { key: "acquirer_link", title: "Link de pagamento (pagamentos realizados)",
    hint: "Relatório de Pagamentos Realizados do link de pagamento (vendas online).",
    examples: "Ex.: “Relatório_Pagamentos_Realizados_sipag-linkpagamento.csv”" },
];
const OPTIONALS: SlotDef[] = [
  { key: "acquirer", title: "Vendas recebidas detalhadas (opcional)", optional: true, multi: true,
    hint: "Detalhe venda a venda (bruto, taxa, líquido, parcelas). Permite conferir a taxa de cada venda.",
    examples: "Ex.: “relatorio_vendas_recebidas_detalhadas.csv”" },
  { key: "machine", title: "Vendas da máquina (opcional)", optional: true,
    hint: "Relatório de todas as vendas passadas na maquininha, inclusive as ainda não pagas.", examples: "CSV/XLSX com NSU, autorização, bandeira e valor" },
];

const ACCEPT = ".xlsx,.xls,.xlsm,.csv,.ofx,.qfx,.txt,.pdf";
const STAGES = ["Lendo receitas, despesas, extrato e adquirente", "Verificando duplicidades", "Ordens de pagamento × extrato",
  "Recebimentos de cartão × créditos da adquirente", "Receitas e despesas × extrato (níveis 1 a 3)",
  "Agrupamentos e valor líquido (níveis 4 e 5)", "Calculando totais e gravando histórico"];
const KIND_LABELS: Record<string, string> = {
  cartao: "cartão", pix: "PIX", dinheiro: "dinheiro/caixa", troca: "troca de serviços", cartao_empresa: "cartão da empresa", outros: "boleto/depósito/outros",
};
let seq = 0;

export default function NovaConciliacao() {
  const router = useRouter();
  const [slots, setSlots] = useState<Record<string, Entry[]>>({});
  const [mapFor, setMapFor] = useState<{ slot: string; key: string } | null>(null);
  const [previewFor, setPreviewFor] = useState<any>(null);
  const [showOptional, setShowOptional] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [stage, setStage] = useState(0);
  const [error, setError] = useState("");
  const [dup, setDup] = useState<any>(null);

  const patch = (slot: string, key: string, p: Partial<Entry>) =>
    setSlots((s) => ({ ...s, [slot]: (s[slot] || []).map((e) => (e.key === key ? { ...e, ...p } : e)) }));

  async function upload(slot: string, entry: Entry, extra?: { mapping?: any; header_row?: number; save?: boolean; name?: string }) {
    patch(slot, entry.key, { state: "uploading", error: undefined });
    const fd = new FormData();
    fd.append("source", slot);
    fd.append("file", entry.file);
    if (entry.canal) fd.append("canal", entry.canal);
    if (extra?.mapping) fd.append("mapping", JSON.stringify(extra.mapping));
    if (extra?.header_row !== undefined) fd.append("header_row", String(extra.header_row));
    if (extra?.save) { fd.append("save_template", "true"); fd.append("template_name", extra.name || ""); }
    if (entry.result?.staged_id) fd.append("replace_staged_id", String(entry.result.staged_id));
    try {
      const res = await api("/api/files/parse", { method: "POST", body: fd });
      patch(slot, entry.key, { state: res.needs_mapping ? "mapping" : "ok", result: res, canal: res.meta?.canal || entry.canal });
      if (res.needs_mapping) setMapFor({ slot, key: entry.key });
    } catch (e: any) {
      patch(slot, entry.key, { state: "error", error: e.message, result: undefined });
    }
  }

  function addFiles(slot: SlotDef, files: File[]) {
    const current = slots[slot.key] || [];
    if (!slot.multi) current.forEach((e) => remove(slot.key, e, true));
    const entries: Entry[] = (slot.multi ? files : files.slice(0, 1)).map((f) => ({ key: `f${++seq}`, file: f, state: "uploading" }));
    setSlots((s) => ({ ...s, [slot.key]: slot.multi ? [...(s[slot.key] || []), ...entries] : entries }));
    entries.forEach((e) => upload(slot.key, e));
  }

  function remove(slot: string, entry: Entry, silent = false) {
    if (entry.result?.staged_id) api(`/api/files/staged/${entry.result.staged_id}`, { method: "DELETE" }).catch(() => {});
    if (!silent) setSlots((s) => ({ ...s, [slot]: (s[slot] || []).filter((e) => e.key !== entry.key) }));
  }

  const all = Object.entries(slots).flatMap(([slot, es]) => es.map((e) => ({ slot, e })));
  const ok = all.filter((x) => x.e.state === "ok");
  const bankOk = (slots.bank || []).some((e) => e.state === "ok");
  const busy = all.some((x) => x.e.state === "uploading");
  const canProcess = bankOk && ok.length >= 2 && !busy;
  const step = processing ? 4 : canProcess ? 3 : ok.length ? 2 : 1;

  async function process(force = false) {
    setError(""); setDup(null); setProcessing(true); setStage(0);
    const timer = setInterval(() => setStage((s) => Math.min(s + 1, STAGES.length - 1)), 500);
    try {
      const files: Record<string, number[]> = {};
      ok.forEach(({ slot, e }) => { (files[slot] = files[slot] || []).push(e.result.staged_id); });
      const res = await api("/api/reconciliations", { method: "POST", json: { files, force } });
      setStage(STAGES.length);
      router.push(`/historico/${res.id}`);
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 409) setDup(e.detail);
      else setError(e.message);
      setProcessing(false);
    } finally {
      clearInterval(timer);
    }
  }

  const mapEntry = mapFor ? (slots[mapFor.slot] || []).find((e) => e.key === mapFor.key) : null;
  const ignored = all.filter((x) => x.e.state === "mapping" || x.e.state === "error");

  return (
    <>
      <PageHeader title="Nova conciliação" subtitle="Envie receitas e despesas do sistema, o extrato e os relatórios de pagamentos da maquininha e do link. Confira a leitura e clique em Processar." />
      <Steps current={step} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {SLOTS.map((s, i) => (
          <SlotCard key={s.key} index={i + 1} def={s} entries={slots[s.key] || []} onFiles={(f) => addFiles(s, f)}
            onRemove={(e) => remove(s.key, e)} onMap={(e) => setMapFor({ slot: s.key, key: e.key })} onPreview={(e) => setPreviewFor(e.result)}
            onReplace={(e, f) => { const ne = { ...e, file: f, result: e.result }; patch(s.key, e.key, { file: f }); upload(s.key, ne); }}
            onCanal={(e, canal) => { const ne = { ...e, canal }; patch(s.key, e.key, { canal }); upload(s.key, ne); }} />
        ))}
      </div>
      <div className="mt-4">
        <button className="flex items-center gap-1 text-sm text-ink-500 hover:text-ink-900" onClick={() => setShowOptional(!showOptional)}>
          <ChevronDown className={cx("h-4 w-4 transition", showOptional && "rotate-180")} /> Arquivos opcionais: vendas recebidas detalhadas e vendas da máquina
        </button>
        {showOptional && (
          <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-2">
            {OPTIONALS.map((d, i) => (
              <SlotCard key={d.key} index={SLOTS.length + i + 1} def={d} entries={slots[d.key] || []} onFiles={(f) => addFiles(d, f)}
                onRemove={(e) => remove(d.key, e)} onMap={(e) => setMapFor({ slot: d.key, key: e.key })} onPreview={(e) => setPreviewFor(e.result)}
                onReplace={(e, f) => { patch(d.key, e.key, { file: f }); upload(d.key, { ...e, file: f }); }}
                onCanal={(e, canal) => { patch(d.key, e.key, { canal }); upload(d.key, { ...e, canal }); }} />
            ))}
          </div>
        )}
      </div>

      <div className="mt-6 flex flex-col items-start gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-card sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm text-ink-700">
          {canProcess ? <><b>{ok.length} arquivo(s)</b> validado(s). Pronto para processar.</> :
            <>Envie o <b>extrato bancário</b> e pelo menos mais um arquivo (receitas, despesas, maquininha ou link).</>}
          {ignored.length > 0 && <div className="mt-1 text-xs text-amber-700">{ignored.length} arquivo(s) com erro ou aguardando mapeamento não serão usados.</div>}
          <div className="mt-1 text-xs text-ink-500">Não tem arquivos agora? <Link className="text-brand-600 underline" href="/relatorios#demo">Baixe os arquivos de demonstração</Link>.</div>
        </div>
        <Button size="lg" onClick={() => process(false)} disabled={!canProcess} loading={processing}>
          <PlayCircle className="h-5 w-5" /> Processar conciliação
        </Button>
      </div>
      {error && <div className="mt-4"><Alert tone="error">{error}</Alert></div>}

      <Modal open={processing} onClose={() => {}} title="Processando conciliação">
        <ol className="space-y-2.5">
          {STAGES.map((s, i) => (
            <li key={s} className={cx("flex items-center gap-3 text-sm", i > stage ? "text-ink-400" : "text-ink-900")}>
              {i < stage ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : i === stage ? <Loader2 className="h-4 w-4 animate-spin text-brand-500" /> : <span className="h-4 w-4 rounded-full border border-slate-300" />}
              {s}
            </li>
          ))}
        </ol>
      </Modal>

      <Modal open={!!dup} onClose={() => setDup(null)} title="Arquivos já processados"
        footer={<><Button variant="secondary" onClick={() => router.push(`/historico/${dup?.existing?.id}`)}>Abrir processamento existente</Button>
          <Button onClick={() => process(true)}><RefreshCw className="h-4 w-4" /> Criar nova versão</Button></>}>
        <p className="text-sm text-ink-700">{dup?.message}</p>
        {dup?.existing && <p className="mt-3 text-sm text-ink-500">Processamento <b>{dup.existing.code}</b>, versão {dup.existing.version}, em {dateTimeBR(dup.existing.created_at)}.</p>}
      </Modal>

      {mapFor && mapEntry?.result && (
        <MappingModal result={mapEntry.result} title={[...SLOTS, ...OPTIONALS].find((s) => s.key === mapFor.slot)?.title || ""} onClose={() => setMapFor(null)}
          onApply={(mapping, header_row, save, name) => { const e = mapEntry; setMapFor(null); upload(mapFor.slot, e, { mapping, header_row, save, name }); }} />
      )}
      {previewFor && <PreviewModal result={previewFor} onClose={() => setPreviewFor(null)} />}
    </>
  );
}

function Steps({ current }: { current: number }) {
  const steps = ["Carregar arquivos", "Validar e visualizar", "Processar", "Acompanhar", "Dashboard e divergências"];
  return (
    <ol className="mb-6 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
      {steps.map((s, i) => (
        <li key={s} className={cx("flex items-center gap-2 rounded-lg px-3 py-2 ring-1",
          i + 1 < current ? "bg-brand-50 text-brand-700 ring-brand-100" : i + 1 === current ? "bg-brand-800 text-white ring-brand-800" : "bg-white text-ink-500 ring-slate-200")}>
          <span className="font-semibold">{i + 1}</span> {s}
        </li>
      ))}
    </ol>
  );
}

function SlotCard({ index, def, entries, onFiles, onRemove, onMap, onPreview, onReplace, onCanal }: {
  index: number; def: SlotDef; entries: Entry[]; onFiles: (f: File[]) => void; onRemove: (e: Entry) => void;
  onMap: (e: Entry) => void; onPreview: (e: Entry) => void; onReplace: (e: Entry, f: File) => void; onCanal: (e: Entry, c: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); const fs = Array.from(e.dataTransfer.files || []); if (fs.length) onFiles(fs); };
  const allOk = entries.length > 0 && entries.every((e) => e.state === "ok");
  const anyErr = entries.some((e) => e.state === "error");
  const showDrop = entries.length === 0 || def.multi;
  return (
    <div className={cx("rounded-xl border bg-white p-5 shadow-card transition", allOk ? "border-emerald-200" : anyErr ? "border-rose-200" : "border-slate-200")}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-ink-500">Arquivo {index}{def.required ? " · obrigatório" : def.multi ? " · aceita vários" : ""}</div>
          <h3 className="font-semibold text-ink-900">{def.title}</h3>
          <p className="mt-0.5 text-xs text-ink-500">{def.hint}</p>
          <p className="text-xs text-ink-400">{def.examples}</p>
        </div>
        {allOk && <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-600" />}
      </div>
      <input ref={input} type="file" accept={ACCEPT} multiple={def.multi} className="hidden"
        onChange={(e) => { const fs = Array.from(e.target.files || []); if (fs.length) onFiles(fs); e.target.value = ""; }} />
      <div className="mt-4 space-y-2" onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
        {entries.map((e) => <EntryRow key={e.key} entry={e} multi={!!def.multi} slot={def.key} onRemove={() => onRemove(e)} onMap={() => onMap(e)}
          onPreview={() => onPreview(e)} onReplace={(f) => onReplace(e, f)} onCanal={(c) => onCanal(e, c)} />)}
        {showDrop && (
          <button type="button" onClick={() => input.current?.click()}
            className={cx("flex w-full flex-col items-center justify-center rounded-lg border-2 border-dashed px-4 text-sm transition",
              entries.length ? "py-3" : "py-7", over ? "border-brand-400 bg-brand-50" : "border-slate-300 hover:border-brand-400 hover:bg-slate-50")}>
            {entries.length ? <span className="flex items-center gap-2 text-ink-700"><Plus className="h-4 w-4" /> Adicionar outro arquivo</span> : <>
              <FileUp className="mb-2 h-7 w-7 text-ink-400" />
              <span className="font-medium text-ink-700">Arraste {def.multi ? "os arquivos" : "o arquivo"} aqui ou clique para selecionar</span>
              <span className="mt-1 text-xs text-ink-500">XLSX, XLS, CSV, OFX, TXT ou PDF · até 10 MB</span></>}
          </button>
        )}
      </div>
    </div>
  );
}

function EntryRow({ entry, multi, slot, onRemove, onMap, onPreview, onReplace, onCanal }: {
  entry: Entry; multi: boolean; slot: string; onRemove: () => void; onMap: () => void; onPreview: () => void; onReplace: (f: File) => void; onCanal: (c: string) => void;
}) {
  const repl = useRef<HTMLInputElement>(null);
  const r = entry.result;
  const comp = r?.meta?.composicao as Record<string, number> | undefined;
  return (
    <div className={cx("rounded-lg p-3", entry.state === "error" ? "bg-rose-50" : entry.state === "mapping" ? "bg-amber-50" : "bg-slate-50")}>
      <input ref={repl} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onReplace(f); e.target.value = ""; }} />
      <div className="flex items-center justify-between gap-2 text-sm">
        <div className="min-w-0">
          <div className="truncate font-medium text-ink-900" title={entry.file.name}>{entry.file.name}</div>
          <div className="text-xs text-ink-500">{bytes(entry.file.size)}{r?.format && ` · ${r.format.toUpperCase()}`}{r?.detected_label && slot.startsWith("acquirer") && ` · ${r.detected_label}`}</div>
        </div>
        <div className="flex shrink-0 gap-1">
          <Button size="sm" variant="ghost" onClick={() => repl.current?.click()} title="Substituir"><RefreshCw className="h-4 w-4" /></Button>
          <Button size="sm" variant="ghost" onClick={onRemove} title="Remover"><Trash2 className="h-4 w-4" /></Button>
        </div>
      </div>
      {entry.state === "uploading" && <div className="mt-2 flex items-center gap-2 text-xs text-ink-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />Validando conteúdo e identificando colunas...</div>}
      {entry.state === "error" && <div className="mt-2 flex items-start gap-1.5 text-xs text-rose-700"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{entry.error}</div>}
      {entry.state === "mapping" && (
        <div className="mt-2 text-xs text-amber-800">
          Não identificamos automaticamente: {r?.missing?.join("; ") || "colunas obrigatórias"}.
          <Button size="sm" variant="secondary" className="ml-2" onClick={onMap}><Columns3 className="h-3.5 w-3.5" /> Mapear colunas</Button>
        </div>
      )}
      {entry.state === "ok" && r && (
        <div className="mt-2 space-y-1.5 text-xs text-ink-700">
          <div className="flex flex-wrap gap-1.5">
            <Badge tone="emerald">{r.count} registros</Badge>
            {r.meta?.periodo_inicio && <Badge>{dateBR(r.meta.periodo_inicio)} a {dateBR(r.meta.periodo_fim)}</Badge>}
            <Badge>Total {brl(r.meta?.valor_total)}</Badge>
            {r.meta?.banco && <Badge tone="brand">{r.meta.banco}{r.meta.conta ? ` · conta ${r.meta.conta}` : ""}</Badge>}
            {r.meta?.a_receber_ou_pagar > 0 && <Badge tone="amber">{r.meta.a_receber_ou_pagar} em aberto/futuros</Badge>}
            {r.template && <Badge tone="amber"><Wand2 className="mr-1 h-3 w-3" />Modelo: {r.template.name}</Badge>}
          </div>
          {comp && Object.keys(comp).length > 1 && (
            <div className="text-ink-500">Composição: {Object.entries(comp).map(([k, v]) => `${KIND_LABELS[k] || k} ${v}`).join(" · ")}</div>
          )}
          {(slot === "acquirer_maquininha" || slot === "acquirer_link") && r.meta?.estabelecimento && (
            <div className="text-ink-500">Estabelecimento {r.meta.estabelecimento}</div>
          )}
          {slot === "acquirer" && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ink-500">Canal:</span>
              <select className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs" value={entry.canal || r.meta?.canal || "maquininha"}
                onChange={(ev) => onCanal(ev.target.value)}>
                <option value="maquininha">Maquininha (POS)</option>
                <option value="link">Link de pagamento</option>
              </select>
              {r.meta?.estabelecimento && <span className="text-ink-500">Estabelecimento {r.meta.estabelecimento}</span>}
            </div>
          )}
          {r.warnings?.map((w: string) => <div key={w} className="text-amber-700">{w}</div>)}
          <div className="flex gap-2 pt-1">
            <Button size="sm" variant="secondary" onClick={onPreview}><Eye className="h-3.5 w-3.5" /> Visualizar dados</Button>
            {r.columns?.length > 0 && <Button size="sm" variant="ghost" onClick={onMap}><Columns3 className="h-3.5 w-3.5" /> Ajustar colunas</Button>}
          </div>
        </div>
      )}
    </div>
  );
}

function PreviewModal({ result, onClose }: { result: any; onClose: () => void }) {
  const rows = result.records_preview || [];
  return (
    <Modal open onClose={onClose} wide title={`Pré-visualização · ${result.slot_label || result.source_label} · ${result.filename}`}>
      <p className="mb-3 text-xs text-ink-500">Primeiros {rows.length} de {result.count} registros, já normalizados (datas DD/MM/AAAA, valores em BRL; positivo = entrada, negativo = saída).</p>
      <div className="overflow-x-auto">
        <table className="min-w-full text-xs">
          <thead className="bg-slate-50 text-left text-ink-500">
            <tr><th className="px-2 py-2">Linha</th><th className="px-2 py-2">Data</th><th className="px-2 py-2">Descrição</th><th className="px-2 py-2">Favorecido/Cartão</th><th className="px-2 py-2">Tipo</th><th className="px-2 py-2">Identificadores</th><th className="px-2 py-2 text-right">Valor</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r: any, i: number) => (
              <tr key={i}>
                <td className="px-2 py-1.5 text-ink-500">{r.row}</td>
                <td className="px-2 py-1.5">{dateBR(r.date)}</td>
                <td className="max-w-xs truncate px-2 py-1.5">{r.description}</td>
                <td className="max-w-[12rem] truncate px-2 py-1.5">{r.counterparty}</td>
                <td className="px-2 py-1.5 text-ink-500">{[KIND_LABELS[r.kind] || r.kind, r.brand, r.modality, r.extra?.canal].filter(Boolean).join(" · ")}</td>
                <td className="px-2 py-1.5 font-mono text-[11px] text-ink-500">{Object.entries(r.ids || {}).map(([k, v]) => `${k}:${v}`).join(" ")}</td>
                <td className={cx("px-2 py-1.5 text-right tabular-nums", Number(r.amount) < 0 && "text-rose-700")}>{brl(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

function MappingModal({ result, title, onClose, onApply }: {
  result: any; title: string; onClose: () => void; onApply: (m: any, hr: number, save: boolean, name: string) => void;
}) {
  const grid: string[][] = result.raw_grid_head || [];
  const [hr, setHr] = useState<number>(result.header_row ?? 0);
  const [mapping, setMapping] = useState<Record<string, number | "">>({ ...result.mapping });
  const [save, setSave] = useState(true);
  const [name, setName] = useState(`Modelo ${title} · ${result.filename}`.slice(0, 120));
  const cols = (grid[hr] || []).map((c, i) => c || `Coluna ${i + 1}`);
  const fields: any[] = result.fields || [];
  return (
    <Modal open onClose={onClose} wide title={`Mapeamento de colunas · ${title}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={() => onApply(Object.fromEntries(Object.entries(mapping).filter(([, v]) => v !== "")), hr, save, name)}>Aplicar mapeamento</Button></>}>
      <p className="text-sm text-ink-700">1. Clique na linha que contém os <b>cabeçalhos</b>. 2. Indique qual coluna corresponde a cada campo. Campos com * são obrigatórios (basta um de cada grupo).</p>
      <div className="mt-3 max-h-56 overflow-auto rounded-lg border border-slate-200">
        <table className="min-w-full text-xs">
          <tbody>
            {grid.map((row, i) => (
              <tr key={i} onClick={() => setHr(i)} className={cx("cursor-pointer", i === hr ? "bg-brand-50 font-semibold text-brand-800" : i < hr ? "text-ink-400" : "hover:bg-slate-50")}>
                <td className="sticky left-0 bg-inherit px-2 py-1 text-ink-400">{i + 1}</td>
                {row.map((c, j) => <td key={j} className="max-w-[10rem] truncate whitespace-nowrap px-2 py-1">{c}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map((f) => (
          <Field key={f.key} label={`${f.label}${f.required ? " *" : ""}`}>
            <select className={inputCls} value={mapping[f.key] ?? ""} onChange={(e) => setMapping({ ...mapping, [f.key]: e.target.value === "" ? "" : Number(e.target.value) })}>
              <option value="">— não usar —</option>
              {cols.map((c, i) => <option key={i} value={i}>{c}</option>)}
            </select>
          </Field>
        ))}
      </div>
      <div className="mt-4 rounded-lg bg-slate-50 p-3">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} /> Salvar como modelo para próximas importações deste layout</label>
        {save && <input className={cx(inputCls, "mt-2")} value={name} onChange={(e) => setName(e.target.value)} placeholder="Nome do modelo" />}
      </div>
    </Modal>
  );
}
