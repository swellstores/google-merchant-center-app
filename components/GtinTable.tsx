import type { ComponentProps } from '@swell/apps-sdk/components';
import { useEffect, useRef, useState } from 'preact/hooks';
import { APP_ID, callRoute } from './lib/api';
import { latestWins } from './lib/latest-wins';
import {
  gtinProblem,
  gtinTableModel,
  setCell,
  tableValidity,
  variantList,
  variantPage,
  variantsNote,
  type GtinRow,
  type Identifiers,
  type VariantList,
} from './lib/gtin-table';
import { Muted, Root, Stack } from './lib/ui';

export const config = { description: 'Barcodes and part numbers per variant', ui: true };

/** The kit has no table: the grid of rows and its scroll. Each field's label names its column. */
const CSS = `
.gmc-gtin-scroll { overflow: auto; max-height: 640px; }
.gmc-gtin { width: 100%; border-collapse: collapse; table-layout: fixed; }
.gmc-gtin td { padding: 8px 8px 8px 0; vertical-align: top; }
.gmc-gtin tbody tr + tr > td { border-top: var(--swell-border-width) solid var(--swell-color-border); }
/* On the line of the fields, under their labels */
.gmc-gtin .gmc-gtin-variant { padding-top: 34px; }
`;

function GtinInput(props: { row: GtinRow; label: string; readonly: boolean; onInput: (text: string) => void }) {
  const problem = gtinProblem(props.row);
  return (
    <swell-input
      label={props.label}
      inputmode="numeric"
      value={props.row.gtin}
      invalid={problem !== null}
      error={problem ?? undefined}
      disabled={props.readonly}
      oninput={(e) => props.onInput(e.target.value)}
    />
  );
}

export default function GtinTable(props: ComponentProps) {
  const record = (props.context?.record ?? {}) as { id?: string; variants?: unknown; $app?: Record<string, any> };
  const value = (props.value ?? null) as Identifiers | null;
  const page = variantPage(record);
  const [loaded, setLoaded] = useState<VariantList | null>(null);
  const [failed, setFailed] = useState(false);
  const loads = useRef(latestWins());
  const wantsAll = Boolean(record.id && page);

  useEffect(() => {
    if (!wantsAll) return;
    const ticket = loads.current.start();
    callRoute<unknown>(props.fetch, `product?id=${encodeURIComponent(record.id!)}&view=variants`)
      .then((answer) => {
        const list = variantList(answer);
        loads.current.accept(ticket, () => (list?.variants.length ? setLoaded(list) : setFailed(true)));
      })
      .catch(() => loads.current.accept(ticket, () => setFailed(true)));
    // An unmount counts as a newer start, so a late answer is dropped.
    return () => {
      loads.current.start();
    };
  }, [record.id, wantsAll]);

  const model = gtinTableModel(record, value, APP_ID, loaded?.variants);
  const shownNote = variantsNote(page, loaded, failed);
  const validity = tableValidity(model);
  const readonly = Boolean(props.readonly);

  useEffect(() => {
    props.setValidity(validity);
  }, [validity]);

  // The admin unmounts the table while "No barcode" hides it
  useEffect(() => () => props.setValidity(null), []);

  function change(row: GtinRow, cell: 'gtin' | 'mpn', text: string) {
    props.setValue(setCell(value, row.key, cell, text));
  }

  if (!model.perVariant) {
    const [row] = model.rows;
    return (
      <Root>
        <GtinInput row={row} label="GTIN" readonly={readonly} onInput={(text) => change(row, 'gtin', text)} />
      </Root>
    );
  }

  return (
    <Root>
      <style>{CSS}</style>
      <Stack gap={8}>
        {shownNote && <Muted>{shownNote}</Muted>}
        {model.rows.length === 0 ? (
          <Muted>This product has no active variants.</Muted>
        ) : (
          <div class={model.rows.length > 20 ? 'gmc-gtin-scroll' : undefined}>
            <table class="gmc-gtin">
              <colgroup>
                <col style={{ width: '22%' }} />
                <col />
                <col />
              </colgroup>
              <tbody>
                {model.rows.map((row) => (
                  <tr key={row.key}>
                    <td class="gmc-gtin-variant">{row.label}</td>
                    <td>
                      <GtinInput row={row} label={`GTIN of ${row.label}`} readonly={readonly} onInput={(text) => change(row, 'gtin', text)} />
                    </td>
                    <td>
                      <swell-input
                        label={`MPN of ${row.label}`}
                        value={row.mpn ?? ''}
                        placeholder={row.mpnPlaceholder}
                        disabled={readonly}
                        oninput={(e) => change(row, 'mpn', e.target.value)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Stack>
    </Root>
  );
}
