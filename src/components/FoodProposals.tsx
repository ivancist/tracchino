import { useState } from "react";
import type { FoodProposal } from "../../shared/api";
import { productTitle } from "../pantryText";
import { useFoodProposals, useMergeFoods, useRejectFoods } from "../queries";
import { ErrorText, Field } from "./ui";

/** One proposal: the name to keep, which foods go in (all by default), merge or "not the same". */
function Proposal({ proposal, onDone }: { proposal: FoodProposal; onDone: () => void }) {
  const merge = useMergeFoods();
  const reject = useRejectFoods();
  const [name, setName] = useState(proposal.name);
  const [included, setIncluded] = useState(() => new Set(proposal.foods.map((f) => f.id)));
  const chosen = proposal.foods.filter((f) => included.has(f.id));
  const busy = merge.isPending || reject.isPending;
  const toggle = (id: number) =>
    setIncluded((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <li className="card proposal" data-testid="food-proposal">
      <Field label="Nome dell'alimento">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
      </Field>
      <ul className="proposal-foods">
        {proposal.foods.map((f) => (
          <li key={f.id}>
            <label className="check">
              <input type="checkbox" checked={included.has(f.id)} onChange={() => toggle(f.id)} />
              <span>
                {f.name}
                {/* Its products, shortened to the brand when named like the food */}
                {(() => {
                  const labels = f.products.map((p) => (p.name === f.name ? p.brand : productTitle(p))).filter(Boolean);
                  return labels.length > 0 && <span className="muted small"> · {labels.join(", ")}</span>;
                })()}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="muted small">I prodotti con valori nutrizionali diversi li tengono come propri.</p>
      <ErrorText error={merge.error ?? reject.error} />
      <div className="actions">
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => reject.mutate({ foodIds: proposal.foods.map((f) => f.id) }, { onSuccess: onDone })}
        >
          Non sono lo stesso alimento
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy || chosen.length < 2 || !name.trim()}
          onClick={() =>
            merge.mutate(
              { foodIds: chosen.map((f) => f.id), name, excludedIds: proposal.foods.filter((f) => !included.has(f.id)).map((f) => f.id) },
              { onSuccess: onDone },
            )
          }
        >
          Unisci {chosen.length}
        </button>
      </div>
    </li>
  );
}

/** Foods that look like the same thing (another brand, size or language), proposed by the AI and confirmed one by one. */
export function FoodProposals() {
  const find = useFoodProposals();
  const [done, setDone] = useState<Set<string>>(new Set());
  const key = (p: FoodProposal) => p.foods.map((f) => f.id).join("-");
  const open = find.data?.filter((p) => !done.has(key(p)));

  return (
    <section className="card" data-testid="food-proposals">
      <h2>Prodotti uguali</h2>
      <p className="muted small">
        Lo stesso alimento con nomi o marche diverse (es. peanut butter e crema di arachidi) si conta e si confronta insieme.
      </p>
      <button type="button" className="button" disabled={find.isPending} onClick={() => find.mutate()}>
        {find.isPending ? "Ricerca…" : open ? "Cerca di nuovo" : "Cerca prodotti da unire"}
      </button>
      <ErrorText error={find.error} />
      {open?.length === 0 && <p className="muted">Nessuna proposta.</p>}
      {open && open.length > 0 && (
        <ul className="proposals">
          {open.map((p) => (
            <Proposal key={key(p)} proposal={p} onDone={() => setDone((d) => new Set(d).add(key(p)))} />
          ))}
        </ul>
      )}
    </section>
  );
}
