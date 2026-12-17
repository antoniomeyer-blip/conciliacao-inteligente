"use client";

import { AlertCircle, CheckCircle2, FileUp, Loader2, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert, Badge, Button, Modal } from "@/components/ui";
import { api } from "@/lib/api";
import { brl, cx, dateBR } from "@/lib/format";

const AREAS: { key: string; title: string }[] = [
  { key: "erp_receitas", title: "Receitas" },
  { key: "erp_despesas", title: "Despesas" },
  { key: "bank", title: "Extrato bancário" },
  { key: "acquirer_maquininha", title: "Maquininha (pagamentos realizados)" },
  { key: "acquirer_link", title: "Link de pagamento (pagamentos realizados)" },
  { key: "acquirer", title: "Vendas recebidas detalhadas (opcional)" },
  { key: "machine", title: "Vendas da máquina (opcional)" },
  { key: "erp", title: "Sistema financeiro (receitas e despesas juntas)" },
];
const ACCEPT = ".xlsx,.xls,.xlsm,.csv,.ofx,.qfx,.txt,.pdf";

export function fileSlot(f: any): string {
  if (f.source === "acquirer" && f.meta?.tipo === "pagamentos_realizados") return f.meta?.canal === "link" ? "acquirer_link" : "acquirer_maquininha";
  return f.source;
}

type New = { file: File; state: "uploading" | "ok" | "error"; result?: any; error?: string };

export default function ReplaceFiles({ rec, open, onClose }: { rec: any; open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [news, setNews] = useState<Record<string, New>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const current: Record<string, any[]> = {};
  (rec.files || []).forEach((f: any) => (current[fileSlot(f)] = [...(current[fileSlot(f)] || []), f]));
  const areas = AREAS.filter((a) => a.key !== "erp" || current.erp);

  async function choose(slot: string, file: File) {
    const prev = news[slot]?.result?.staged_id;
    setNews((n) => ({ ...n, [slot]: { file, state: "uploading" } }));
    const fd = new FormData();
    fd.append("source", slot);
    fd.append("file", file);
    if (prev) fd.append("replace_staged_id", String(prev));
    try {
      const res = await api("/api/files/parse", { method: "POST", body: fd });
      if (res.needs_mapping) throw new Error(`Colunas não identificadas (${(res.missing || []).join("; ")}). Faça o mapeamento uma vez em Nova conciliação e salve o modelo; depois troque aqui.`);
      setNews((n) => ({ ...n, [slot]: { file, state: "ok", result: res } }));
    } catch (e: any) {
      setNews((n) => ({ ...n, [slot]: { file, state: "error", error: e.message } }));
    }
  }

  function undo(slot: string) {
    const id = news[slot]?.result?.staged_id;
    if (id) api(`/api/files/staged/${id}`, { method: "DELETE" }).catch(() => {});
    setNews((n) => { const c = { ...n }; delete c[slot]; return c; });
  }

  const ready = Object.entries(news).filter(([, v]) => v.state === "ok");
  const uploading = Object.values(news).some((v) => v.state === "uploading");

  async function submit() {
    setBusy(true); setErr("");
    try {
      const files = Object.fromEntries(ready.map(([k, v]) => [k, [v.result.staged_id]]));
      const r = await api(`/api/reconciliations/${rec.id}/replace`, { method: "POST", json: { files } });
      onClose();
      router.push(`/historico/${r.id}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} wide title={`Trocar arquivos · ${rec.code} (versão ${rec.version})`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={submit} loading={busy} disabled={!ready.length || uploading}>Gerar nova versão com {ready.length || "os"} arquivo(s) novo(s)</Button></>}>
      <p className="mb-4 text-sm text-ink-700">Escolha o novo arquivo apenas nas áreas que deseja trocar (ou acrescentar). As demais áreas continuam com os arquivos atuais. Será criada uma <b>nova versão</b>; a versão atual fica preservada no histórico. Aprovações e observações feitas na versão atual não são copiadas.</p>
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        {areas.map((a) => <Row key={a.key} area={a} current={current[a.key] || []} next={news[a.key]} onChoose={(f) => choose(a.key, f)} onUndo={() => undo(a.key)} />)}
      </div>
      {err && <div className="mt-3"><Alert tone="error">{err}</Alert></div>}
    </Modal>
  );
}

function Row({ area, current, next, onChoose, onUndo }: { area: { key: string; title: string }; current: any[]; next?: New; onChoose: (f: File) => void; onUndo: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const r = next?.result;
  return (
    <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 text-sm">
        <div className="font-medium text-ink-900">{area.title}</div>
        <div className={cx("truncate text-xs", next?.state === "ok" ? "text-ink-400 line-through" : "text-ink-500")}>
          Atual: {current.length ? current.map((f) => `${f.filename} (${f.registros})`).join(", ") : "— nenhum arquivo"}
        </div>
        {next && (
          <div className="mt-1 text-xs">
            {next.state === "uploading" && <span className="flex items-center gap-1.5 text-ink-500"><Loader2 className="h-3.5 w-3.5 animate-spin" />Validando {next.file.name}...</span>}
            {next.state === "error" && <span className="flex items-start gap-1.5 text-rose-700"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{next.file.name}: {next.error}</span>}
            {next.state === "ok" && r && (
              <span className="flex flex-wrap items-center gap-1.5 text-emerald-800">
                <CheckCircle2 className="h-3.5 w-3.5" /> Novo: <b className="truncate">{next.file.name}</b>
                <Badge tone="emerald">{r.count} registros</Badge>
                {r.meta?.periodo_inicio && <Badge>{dateBR(r.meta.periodo_inicio)} a {dateBR(r.meta.periodo_fim)}</Badge>}
                <Badge>Total {brl(r.meta?.valor_total)}</Badge>
                {r.warnings?.map((w: string) => <span key={w} className="w-full text-amber-700">{w}</span>)}
              </span>
            )}
          </div>
        )}
      </div>
      <input ref={input} type="file" accept={ACCEPT} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onChoose(f); e.target.value = ""; }} />
      <div className="flex shrink-0 gap-2">
        {next && <Button size="sm" variant="ghost" onClick={onUndo}><Undo2 className="h-4 w-4" /> Desfazer</Button>}
        <Button size="sm" variant="secondary" onClick={() => input.current?.click()}><FileUp className="h-4 w-4" /> {current.length ? "Trocar arquivo" : "Acrescentar"}</Button>
      </div>
    </div>
  );
}
