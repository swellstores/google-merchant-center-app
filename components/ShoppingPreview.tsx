import type { ComponentProps } from '@swell/apps-sdk/components';
import { useEffect, useRef, useState } from 'preact/hooks';
import { callRoute } from './lib/api';
import { imageState, pickedCard, previewModel, type PreviewCard, type PreviewContext } from './lib/preview';
import type { SwellProduct } from '../functions/lib/mapping/types';
import { click, Muted, Root, Stack } from './lib/ui';

export const config = { description: 'How the product looks in Google Shopping', ui: true };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The kit has no image box: a fixed square that keeps the whole picture, as Google shows it. */
const IMAGE_BOX = {
  width: 96,
  height: 96,
  flex: 'none',
  border: 'var(--swell-border-width) solid var(--swell-color-border)',
  borderRadius: 'var(--swell-border-radius)',
};

function Offer({ card, failed, onImageError }: { card: PreviewCard; failed: boolean; onImageError: (url: string) => void }) {
  const state = failed ? 'failed' : card.image ? 'image' : 'missing';
  return (
    <div class="gmc-media">
      {state === 'image' ? (
        <img src={card.image!} alt="" width={96} height={96} onError={() => onImageError(card.image!)} style={{ ...IMAGE_BOX, objectFit: 'contain', background: 'var(--swell-color-background)' }} />
      ) : (
        <div style={{ ...IMAGE_BOX, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--swell-color-secondary-background)' }}>
          <Muted>No image</Muted>
        </div>
      )}
      <Stack gap={8}>
        <swell-text type="strong">{card.title}</swell-text>
        <div class="gmc-row">
          <swell-text type="strong">{card.salePrice ?? card.price}</swell-text>
          {card.salePrice && (
            <Muted>
              <s>{card.price}</s>
            </Muted>
          )}
        </div>
        <div>
          <swell-badge type={card.availability === 'In stock' ? 'success' : 'danger'}>{card.availability}</swell-badge>
        </div>
        <Muted>{card.host}</Muted>
      </Stack>
    </div>
  );
}

function MarketCard({ cards }: { cards: PreviewCard[] }) {
  const [picked, setPicked] = useState<string | undefined>();
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(new Set());
  const card = pickedCard(cards, picked);
  const failed = imageState(card.image, failedUrls) === 'failed';
  // No outer card: it sits beside the status in a row; only the product itself is boxed, as in Google
  return (
    <Stack gap={12}>
      <div class="gmc-row">
        <swell-text type="strong">{card.heading}</swell-text>
        {cards.length > 1 && (
          <swell-select size="small" aria-label={`Variant for ${card.heading}`} value={card.offerId} onchange={(e) => setPicked(e.target.value)}>
            {cards.map((c) => (
              <swell-select-option key={c.offerId} value={c.offerId}>
                {c.variant ?? c.title}
              </swell-select-option>
            ))}
          </swell-select>
        )}
      </div>
      <swell-card>
        <Offer card={card} failed={failed} onImageError={(url) => setFailedUrls((previous) => new Set(previous).add(url))} />
      </swell-card>
      {failed && <swell-status type="danger">This image did not load. Google cannot use it either: upload it again or choose another image.</swell-status>}
    </Stack>
  );
}

export default function ShoppingPreview(props: ComponentProps) {
  const [context, setContext] = useState<PreviewContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetchRef = useRef(props.fetch);
  fetchRef.current = props.fetch;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    callRoute<PreviewContext>(fetchRef.current, 'product?view=preview')
      .then((next) => !cancelled && setContext(next))
      .catch((e) => !cancelled && setError(messageOf(e)));
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  if (!context) {
    return (
      <Root>
        {error ? (
          <>
            <swell-status type="danger">{error}</swell-status>
            <div>
              <swell-link {...click(() => setAttempt((n) => n + 1))}>Try again</swell-link>
            </div>
          </>
        ) : (
          <Muted role="status">Loading the preview…</Muted>
        )}
      </Root>
    );
  }

  const record = props.context?.record as SwellProduct | undefined;
  if (!record) {
    return (
      <Root>
        <Muted>The preview appears once the product has a name and a price.</Muted>
      </Root>
    );
  }

  const model = previewModel(record, context);

  if ('skipped' in model) {
    return (
      <Root>
        <swell-status appearance="quiet">{model.skipped}</swell-status>
      </Root>
    );
  }

  if (!model.cards.length) {
    return (
      <Root>
        <swell-status>Add a market on the Google settings page to see the preview.</swell-status>
      </Root>
    );
  }

  const markets = [...new Set(model.cards.map((c) => c.market))];
  return (
    <Root>
      {markets.map((market) => (
        <MarketCard key={market} cards={model.cards.filter((c) => c.market === market)} />
      ))}
    </Root>
  );
}
