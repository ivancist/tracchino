import { useState, type ChangeEvent } from "react";
import { Link, useNavigate } from "react-router";
import type { ReceiptSummary } from "../../shared/api";
import { formatIsoDate } from "../../shared/dates";
import { formatCents } from "../../shared/money";
import { ShoppingTabs } from "../components/ShoppingTabs";
import { ErrorText, PageHeader, QueryState } from "../components/ui";
import { compressReceiptPhoto } from "../image";
import { scanReceipt, setPendingScan, useReceipts } from "../queries";

function groupByDate(receipts: ReceiptSummary[]) {
  const groups = new Map<string, ReceiptSummary[]>();
  for (const r of receipts) groups.set(r.date, [...(groups.get(r.date) ?? []), r]);
  return [...groups.entries()];
}

/** Photo → compressed in the browser → AI scan → review screen (nothing is saved until confirmed there). */
function useScan() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // the same photo can be picked again after an error
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const photo = await compressReceiptPhoto(file);
      const result = await scanReceipt(photo);
      setPendingScan({ result, photo, photoUrl: URL.createObjectURL(photo) });
      navigate("/scontrini/scansione");
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }
  return { busy, error, onFile };
}

function CameraIcon() {
  return (
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.3l1.4-2h5.6l1.4 2h2.3A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  );
}

export function ReceiptsPage() {
  const receipts = useReceipts();
  const all = receipts.data?.pages.flat();
  const scan = useScan();

  return (
    <>
      <PageHeader title="Spesa" />
      <ShoppingTabs />
      {/* Floating, bottom right: scan above, new receipt below (closest to the thumb). */}
      <div className="fab-stack">
        <label className={scan.busy ? "fab disabled" : "fab"} title="Scansiona uno scontrino">
          <CameraIcon />
          <input
            type="file"
            accept="image/*"
            capture="environment"
            className="visually-hidden"
            disabled={scan.busy}
            aria-label="Foto dello scontrino"
            onChange={scan.onFile}
          />
        </label>
        <Link to="/scontrini/nuovo" className="fab primary" aria-label="Nuovo scontrino" title="Nuovo scontrino">
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </Link>
      </div>
      {scan.busy && <p className="muted" role="status">Sto leggendo lo scontrino, può richiedere una ventina di secondi…</p>}
      <ErrorText error={scan.error} />
      <QueryState isLoading={receipts.isLoading} error={receipts.error} />
      {all?.length === 0 && (
        <div className="empty">
          <p>Nessuno scontrino ancora.</p>
          <Link to="/scontrini/nuovo" className="button primary">
            Inserisci il primo
          </Link>
        </div>
      )}
      {all &&
        groupByDate(all).map(([date, items]) => (
          <section key={date} className="day">
            <h2 className="day-title">
              <span>{formatIsoDate(date)}</span>
              <span>{formatCents(items.reduce((s, r) => s + r.myShareCents, 0))}</span>
            </h2>
            <ul className="list">
              {items.map((r) => (
                <li key={r.id}>
                  <Link to={`/scontrini/${r.id}`} className="list-item" data-testid="receipt-row">
                    <span>
                      <strong>{r.chainName}</strong> <span className="muted">{r.storeName}</span>
                      <br />
                      <span className="muted small">
                        {r.itemCount} {r.itemCount === 1 ? "prodotto" : "prodotti"}
                        {r.totalPrintedCents != null && r.totalPrintedCents !== r.totalCents && " · ⚠ totale diverso dallo scontrino"}
                        {r.myShareCents !== r.totalCents && (
                          <span data-testid="receipt-row-full"> · scontrino intero {formatCents(r.totalCents)}</span>
                        )}
                      </span>
                    </span>
                    {/* My share (the whole receipt when not split): what the day cost me. */}
                    <strong data-testid="receipt-row-total">{formatCents(r.myShareCents)}</strong>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      {receipts.hasNextPage && (
        <button type="button" className="button wide" disabled={receipts.isFetchingNextPage} onClick={() => receipts.fetchNextPage()}>
          {receipts.isFetchingNextPage ? "Caricamento…" : "Mostra altri"}
        </button>
      )}
    </>
  );
}
